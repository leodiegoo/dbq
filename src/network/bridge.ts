import net from 'node:net';
import type { Duplex } from 'node:stream';
import { DbqError, toDbqError } from '../errors.ts';
import { parseTarget } from './connect.ts';
import { resolveProxy } from './proxy.ts';
import { openProxyTunnel } from './tunnel.ts';

export type RedisBridge = {
  /** Loopback URL the Redis client dials instead of the database host. */
  url: string;
  tls: boolean;
  /** Real host for TLS verification; undefined when the target is an IP. */
  servername: string | undefined;
  /** The proxy failure behind a refused loopback connection, when there was one. */
  error: () => DbqError | undefined;
  close: () => Promise<void>;
};

/**
 * node-redis creates its own socket, so it cannot take a tunnel directly. A
 * loopback bridge gives the client a local address; the bridge pipes those
 * bytes through CONNECT untouched. TLS still runs between the client and the
 * database, with the database host as servername.
 */
export const startRedisBridge = async (options: {
  uri: string;
  proxy: string | undefined;
  timeoutMs: number;
}): Promise<RedisBridge | undefined> => {
  const target = parseTarget(options.uri, 6379);
  if (target === undefined) return undefined;

  const proxy = resolveProxy({ explicit: options.proxy, ...target });
  if (proxy === undefined) return undefined;

  const server = net.createServer();
  const tunnels = new Set<Duplex>();
  const clients = new Set<net.Socket>();
  let failure: DbqError | undefined;

  server.on('connection', (incoming) => {
    clients.add(incoming);
    incoming.on('close', () => clients.delete(incoming));
    void (async () => {
      let tunnel: Duplex;
      try {
        tunnel = await openProxyTunnel(proxy, target, options.timeoutMs);
      } catch (err) {
        failure = toDbqError(err);
        incoming.destroy();
        return;
      }

      tunnels.add(tunnel);
      const teardown = (): void => {
        tunnels.delete(tunnel);
        tunnel.destroy();
        incoming.destroy();
      };
      incoming.on('error', teardown);
      tunnel.on('error', teardown);
      incoming.on('close', () => tunnel.destroy());
      tunnel.on('close', () => incoming.destroy());
      incoming.pipe(tunnel).pipe(incoming);
    })();
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => reject(error);
    server.once('error', onError);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', onError);
      server.on('error', () => undefined);
      resolve();
    });
  });

  const address = server.address();
  if (address === null || typeof address === 'string') {
    server.close();
    throw new DbqError('UNEXPECTED', 'could not start the Redis proxy bridge');
  }

  const url = new URL(options.uri);
  const tls = url.protocol === 'rediss:';
  const servername = net.isIP(target.host) === 0 ? target.host : undefined;
  url.hostname = '127.0.0.1';
  url.port = String(address.port);

  return {
    url: url.toString(),
    tls,
    servername,
    error: () => failure,
    close: async () => {
      for (const tunnel of tunnels) tunnel.destroy();
      tunnels.clear();
      for (const client of clients) client.destroy();
      clients.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
};
