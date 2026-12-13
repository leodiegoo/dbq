import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { connect as tlsConnect, createServer as createTlsServer } from 'node:tls';
import type { Duplex } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { parseProxy } from '../../src/network/proxy.ts';
import { openProxyTunnel } from '../../src/network/tunnel.ts';
import type { DbqError } from '../../src/errors.ts';
import { startConnectProxy } from '../helpers/connectProxy.ts';

const cert = readFileSync(new URL('../fixtures/tls/cert.pem', import.meta.url));
const key = readFileSync(new URL('../fixtures/tls/key.pem', import.meta.url));

type RunningServer = { port: number; close: () => Promise<void> };

const serve = async (server: Server): Promise<RunningServer> => {
  const sockets = new Set<Socket>();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('server has no port');
  return {
    port: address.port,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
};

const readOnce = (stream: Duplex): Promise<string> =>
  new Promise((resolve) => stream.once('data', (chunk: Buffer) => resolve(chunk.toString())));

const proxyOf = (url: string) => {
  const proxy = parseProxy(url);
  if (proxy === undefined) throw new Error('test proxy URL did not parse');
  return proxy;
};

describe('openProxyTunnel', () => {
  it('should be carrying bytes to the target through a real CONNECT proxy', async () => {
    const target = await serve(createServer((socket) => socket.pipe(socket)));
    const proxy = await startConnectProxy();
    const tunnel = await openProxyTunnel(
      proxyOf(proxy.url),
      { host: '127.0.0.1', port: target.port },
      2000,
    );

    try {
      tunnel.write('ping');
      expect(await readOnce(tunnel)).toBe('ping');
      expect(proxy.requests[0]).toContain(`CONNECT 127.0.0.1:${target.port} HTTP/1.1`);
    } finally {
      tunnel.destroy();
      await proxy.close();
      await target.close();
    }
  });

  it('should be sending Proxy-Authorization when the proxy URL carries credentials', async () => {
    const target = await serve(createServer((socket) => socket.pipe(socket)));
    const proxy = await startConnectProxy();
    const tunnel = await openProxyTunnel(
      proxyOf(`http://user:secret@127.0.0.1:${proxy.port}`),
      { host: '127.0.0.1', port: target.port },
      2000,
    );

    try {
      expect(proxy.requests[0]).toContain(
        `Proxy-Authorization: Basic ${Buffer.from('user:secret').toString('base64')}`,
      );
    } finally {
      tunnel.destroy();
      await proxy.close();
      await target.close();
    }
  });

  it('should be keeping bytes the proxy pasted right after the response headers', async () => {
    const server = createServer((socket) => {
      socket.once('data', () =>
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\nearly-bytes'),
      );
    });
    const proxy = await serve(server);

    const tunnel = await openProxyTunnel(
      proxyOf(`http://127.0.0.1:${proxy.port}`),
      { host: '127.0.0.1', port: 1 },
      2000,
    );

    try {
      expect(await readOnce(tunnel)).toBe('early-bytes');
    } finally {
      tunnel.destroy();
      await proxy.close();
    }
  });

  it('should be refusing with CONNECTION_ERROR when the proxy rejects CONNECT, without credentials', async () => {
    const server = createServer((socket) => {
      socket.once('data', () => socket.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n'));
    });
    const proxy = await serve(server);

    const error = (await openProxyTunnel(
      proxyOf(`http://user:secret@127.0.0.1:${proxy.port}`),
      { host: 'db.test', port: 5432 },
      2000,
    ).catch((err: Error) => err)) as DbqError;

    try {
      expect(error).toMatchObject({ code: 'CONNECTION_ERROR' });
      expect(error.message).toContain('407');
      expect(error.message).toContain('db.test:5432');
      expect(error.message).not.toContain('secret');
      expect(error.hint).toContain('credentials');
    } finally {
      await proxy.close();
    }
  });

  it('should be refusing with CONNECTION_ERROR when the proxy never answers CONNECT', async () => {
    const server = createServer(() => undefined);
    const proxy = await serve(server);

    const error = (await openProxyTunnel(
      proxyOf(`http://127.0.0.1:${proxy.port}`),
      { host: 'db.test', port: 5432 },
      150,
    ).catch((err: Error) => err)) as DbqError;

    try {
      expect(error).toMatchObject({ code: 'CONNECTION_ERROR' });
      expect(error.message).toContain('did not answer CONNECT to db.test:5432');
    } finally {
      await proxy.close();
    }
  });

  it('should be emitting connect for drivers that call stream.connect', async () => {
    const target = await serve(createServer((socket) => socket.pipe(socket)));
    const proxy = await startConnectProxy();
    const tunnel = await openProxyTunnel(
      proxyOf(proxy.url),
      { host: '127.0.0.1', port: target.port },
      2000,
    );

    try {
      (tunnel as Duplex & { connect: (port: number, host: string) => void }).connect(0, '');
      await once(tunnel, 'connect');
    } finally {
      tunnel.destroy();
      await proxy.close();
      await target.close();
    }
  });

  it('should be verifying TLS against the database hostname through the tunnel', async () => {
    const target = await serve(createTlsServer({ key, cert }, (socket) => socket.end('secure')));
    const proxy = await startConnectProxy();
    const tunnel = await openProxyTunnel(
      proxyOf(proxy.url),
      { host: '127.0.0.1', port: target.port },
      2000,
    );
    const secure = tlsConnect({ socket: tunnel, servername: 'db.test', ca: cert });
    const message = readOnce(secure);

    try {
      await once(secure, 'secureConnect');
      expect(secure.authorized).toBe(true);
      expect(await message).toBe('secure');
    } finally {
      secure.destroy();
      await proxy.close();
      await target.close();
    }
  });

  it('should be failing TLS when the certificate does not match the database hostname', async () => {
    const target = await serve(createTlsServer({ key, cert }, (socket) => socket.end('secure')));
    const proxy = await startConnectProxy();
    const tunnel = await openProxyTunnel(
      proxyOf(proxy.url),
      { host: '127.0.0.1', port: target.port },
      2000,
    );
    const secure = tlsConnect({ socket: tunnel, servername: 'wrong.test', ca: cert });

    try {
      await expect(once(secure, 'secureConnect')).rejects.toMatchObject({
        code: 'ERR_TLS_CERT_ALTNAME_INVALID',
      });
    } finally {
      secure.destroy();
      await proxy.close();
      await target.close();
    }
  });
});
