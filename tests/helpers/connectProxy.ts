import net from 'node:net';

export type ConnectProxy = {
  url: string;
  port: number;
  /** The CONNECT request head for each tunnel, in arrival order. */
  requests: string[];
  close: () => Promise<void>;
};

const splitAuthority = (authority: string): { host: string; port: number } | undefined => {
  const match = /^\[([^\]]+)\]:(\d+)$/.exec(authority) ?? /^([^:]+):(\d+)$/.exec(authority);
  if (match === null) return undefined;
  return { host: match[1] as string, port: Number(match[2]) };
};

/**
 * A real HTTP CONNECT proxy for tests: it parses the request, opens the
 * upstream socket and pipes both directions. Nothing is mocked, so a driver
 * using the tunnel exercises the actual proxy path.
 */
export const startConnectProxy = async (): Promise<ConnectProxy> => {
  const requests: string[] = [];
  const sockets = new Set<net.Socket>();

  const server = net.createServer((client) => {
    sockets.add(client);
    client.on('close', () => sockets.delete(client));
    let buffered = Buffer.alloc(0);

    const onData = (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      const end = buffered.indexOf('\r\n\r\n');
      if (end === -1) return;
      client.off('data', onData);

      const head = buffered.subarray(0, end).toString('latin1');
      const rest = buffered.subarray(end + 4);
      requests.push(head);

      const first = head.split('\r\n')[0] ?? '';
      const match = /^CONNECT ([^\s]+) HTTP\/1\.1$/.exec(first);
      const target = match === null ? undefined : splitAuthority(match[1] as string);
      if (target === undefined) {
        client.end('HTTP/1.1 400 Bad Request\r\n\r\n');
        return;
      }

      const upstream = net.connect(target, () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (rest.length > 0) upstream.write(rest);
        client.pipe(upstream).pipe(client);
      });
      sockets.add(upstream);
      upstream.on('close', () => sockets.delete(upstream));
      upstream.on('error', () => client.destroy());
      client.on('error', () => upstream.destroy());
    };

    client.on('data', onData);
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('proxy has no port');

  return {
    url: `http://127.0.0.1:${address.port}`,
    port: address.port,
    requests,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
};
