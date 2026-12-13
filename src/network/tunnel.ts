import { Duplex } from 'node:stream';
import net from 'node:net';
import tls from 'node:tls';
import { DbqError, scrubUri } from '../errors.ts';
import type { ProxyConfig } from './proxy.ts';

export type TunnelTarget = { host: string; port: number };

const MAX_HEADER_BYTES = 16 * 1024;

const proxyLabel = (proxy: ProxyConfig): string => `${proxy.host}:${proxy.port}`;

const authorityOf = (target: TunnelTarget): string =>
  net.isIP(target.host) === 6 ? `[${target.host}]:${target.port}` : `${target.host}:${target.port}`;

const connectionError = (message: string, hint: string): DbqError =>
  new DbqError('CONNECTION_ERROR', scrubUri(message), hint);

const statusOf = (head: string): { code: number; reason: string } | undefined => {
  const line = head.split('\r\n')[0] ?? '';
  const match = /^HTTP\/\d(?:\.\d)?\s+(\d{3})(?:\s+(.*))?$/i.exec(line);
  if (match === null) return undefined;
  return { code: Number(match[1]), reason: (match[2] ?? '').trim() };
};

/**
 * pg and mysql2 expect a net.Socket-shaped stream. The CONNECT tunnel is a
 * plain byte pipe, so this adds the methods those drivers call and nothing
 * else; TLS is layered on top by the driver with the database host as
 * servername, which keeps certificate verification on the real host.
 */
class TunnelStream extends Duplex {
  private readonly socket: net.Socket | tls.TLSSocket;

  constructor(socket: net.Socket | tls.TLSSocket) {
    super();
    this.socket = socket;
  }

  attach(): void {
    this.socket.on('data', (chunk: Buffer) => {
      if (!this.push(chunk)) this.socket.pause();
    });
    this.socket.once('end', () => this.push(null));
    this.socket.once('error', (error: Error) => this.destroy(error));
    this.socket.once('close', () => {
      if (!this.destroyed) this.destroy();
    });
  }

  /** pg calls this after building its client; the tunnel is already connected. */
  connect(_port: number, _host: string): void {
    queueMicrotask(() => {
      if (!this.destroyed) this.emit('connect');
    });
  }

  setNoDelay(noDelay = true): this {
    this.socket.setNoDelay(noDelay);
    return this;
  }

  setKeepAlive(enable = false, initialDelay = 0): this {
    this.socket.setKeepAlive(enable, initialDelay);
    return this;
  }

  ref(): this {
    this.socket.ref();
    return this;
  }

  unref(): this {
    this.socket.unref();
    return this;
  }

  setTimeout(timeout: number, callback?: () => void): this {
    this.socket.setTimeout(timeout, callback);
    return this;
  }

  override _read(): void {
    this.socket.resume();
  }

  override _write(
    chunk: Buffer,
    encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    this.socket.write(chunk, encoding, (error) => callback(error));
  }

  override _final(callback: (error?: Error | null) => void): void {
    this.socket.end(() => callback());
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    this.socket.destroy();
    callback(error);
  }
}

const connectToProxy = (
  proxy: ProxyConfig,
  timeoutMs: number,
): Promise<net.Socket | tls.TLSSocket> =>
  new Promise((resolve, reject) => {
    const socket =
      proxy.protocol === 'https:'
        ? tls.connect({
            host: proxy.host,
            port: proxy.port,
            ...(net.isIP(proxy.host) === 0 ? { servername: proxy.host } : {}),
          })
        : net.connect({ host: proxy.host, port: proxy.port });

    const event = proxy.protocol === 'https:' ? 'secureConnect' : 'connect';
    const timer = setTimeout(() => {
      socket.destroy();
      reject(
        connectionError(
          `the proxy at ${proxyLabel(proxy)} did not answer within ${timeoutMs}ms`,
          'check the proxy URL and network access',
        ),
      );
    }, timeoutMs);

    socket.once(event, () => {
      clearTimeout(timer);
      socket.off('error', onError);
      // Keep a listener across the handoff to the tunnel: an error must never
      // become an uncaught exception, and the tunnel adds its own handler.
      socket.on('error', () => undefined);
      resolve(socket);
    });
    const onError = (error: Error) => {
      clearTimeout(timer);
      socket.destroy();
      reject(
        connectionError(
          `could not reach the proxy at ${proxyLabel(proxy)}: ${error.message}`,
          'check the proxy URL and network access',
        ),
      );
    };
    socket.once('error', onError);
  });

const readConnectResponse = (
  socket: net.Socket | tls.TLSSocket,
  proxy: ProxyConfig,
  target: TunnelTarget,
  timeoutMs: number,
): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    const authority = authorityOf(target);
    let buffered = Buffer.alloc(0);

    const finish = (): void => {
      clearTimeout(timer);
      socket.off('data', onData);
      socket.off('error', onError);
      socket.pause();
    };

    const fail = (error: DbqError): void => {
      finish();
      socket.destroy();
      reject(error);
    };

    const timer = setTimeout(() => {
      fail(
        connectionError(
          `the proxy at ${proxyLabel(proxy)} did not answer CONNECT to ${authority} within ${timeoutMs}ms`,
          'check the proxy URL and network access',
        ),
      );
    }, timeoutMs);

    const onError = (error: Error) => {
      fail(
        connectionError(
          `the proxy at ${proxyLabel(proxy)} closed the CONNECT to ${authority}: ${error.message}`,
          'check the proxy URL and network access',
        ),
      );
    };

    const onData = (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      const end = buffered.indexOf('\r\n\r\n');
      if (end === -1) {
        if (buffered.length > MAX_HEADER_BYTES) {
          fail(
            connectionError(
              `the proxy at ${proxyLabel(proxy)} sent a CONNECT response larger than ${MAX_HEADER_BYTES} bytes`,
              'check the proxy URL',
            ),
          );
        }
        return;
      }

      const head = buffered.subarray(0, end).toString('latin1');
      const rest = buffered.subarray(end + 4);
      const status = statusOf(head);
      if (status === undefined) {
        fail(
          connectionError(
            `the proxy at ${proxyLabel(proxy)} sent an invalid CONNECT response for ${authority}`,
            'check the proxy URL; dbq needs an HTTP CONNECT proxy',
          ),
        );
        return;
      }
      if (status.code < 200 || status.code > 299) {
        const suffix = status.reason === '' ? '' : ` ${status.reason}`;
        fail(
          connectionError(
            `the proxy at ${proxyLabel(proxy)} refused CONNECT to ${authority} (HTTP ${status.code}${suffix})`,
            status.code === 407
              ? 'the proxy needs credentials; put user:password in the proxy URL'
              : 'check the proxy URL and whether it allows CONNECT to this host and port',
          ),
        );
        return;
      }

      finish();
      resolve(rest);
    };

    socket.on('error', onError);
    socket.on('data', onData);
  });

/**
 * Opens a CONNECT tunnel and returns a stream carrying the database protocol.
 * It never falls back to a direct connection: a refused or unreachable proxy
 * is a connection error with exit code 4.
 */
export const openProxyTunnel = async (
  proxy: ProxyConfig,
  target: TunnelTarget,
  timeoutMs: number,
): Promise<Duplex> => {
  const authority = authorityOf(target);
  const socket = await connectToProxy(proxy, timeoutMs);
  socket.setNoDelay(true);

  const lines = [`CONNECT ${authority} HTTP/1.1`, `Host: ${authority}`];
  if (proxy.authorization !== undefined) {
    lines.push(`Proxy-Authorization: ${proxy.authorization}`);
  }
  socket.write(`${lines.join('\r\n')}\r\n\r\n`);

  const rest = await readConnectResponse(socket, proxy, target, timeoutMs);
  const stream = new TunnelStream(socket);
  if (rest.length > 0) stream.push(rest);
  stream.attach();
  return stream;
};
