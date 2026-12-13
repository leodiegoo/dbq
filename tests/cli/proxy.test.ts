import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const temps: string[] = [];

type Proxy = {
  url: string;
  connections: () => number;
  requests: string[];
  close: () => Promise<void>;
};

const startProxy = async (): Promise<Proxy> => {
  const sockets = new Set<Socket>();
  const requests: string[] = [];
  let count = 0;

  const server = createServer((socket) => {
    count += 1;
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.once('data', (chunk) => {
      requests.push(chunk.toString('latin1'));
      socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('proxy has no port');

  return {
    url: `http://user:secret@127.0.0.1:${address.port}`,
    connections: () => count,
    requests,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
};

const writeConfig = (connection: Record<string, unknown>) => {
  const root = mkdtempSync(join(tmpdir(), 'dbq-proxy-cli-'));
  temps.push(root);
  mkdirSync(join(root, 'dbq', 'proj'), { recursive: true });
  const file = join(root, 'dbq', 'proj', 'dev.json');
  writeFileSync(file, JSON.stringify({ connections: { db: connection } }));
  chmodSync(file, 0o600);
  return root;
};

const mysql = (proxy: string | undefined, port = 3307) => ({
  engine: 'mysql',
  uri: `mysql://reader:pw@127.0.0.1:${port}/app`,
  ...(proxy === undefined ? {} : { proxy }),
});

const postgres = (proxy: string) => ({
  engine: 'postgres',
  uri: 'postgres://reader:pw@127.0.0.1:5432/app',
  proxy,
});

const redis = (proxy: string) => ({
  engine: 'redis',
  uri: 'redis://reader:pw@127.0.0.1:6380/0',
  proxy,
});

const runCli = (
  args: string[],
  xdgConfigHome: string,
  extraEnv: Record<string, string> = {},
): Promise<{ status: number | null; stdout: string; stderr: string }> =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, ['dist/cli.js', ...args], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        XDG_CONFIG_HOME: xdgConfigHome,
        ALL_PROXY: '',
        all_proxy: '',
        HTTPS_PROXY: '',
        https_proxy: '',
        HTTP_PROXY: '',
        http_proxy: '',
        NO_PROXY: '',
        no_proxy: '',
        ...extraEnv,
      },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });

afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('CLI with an HTTP CONNECT proxy', () => {
  it('should be refusing a write with exit 3 before opening any proxy connection', async () => {
    const proxy = await startProxy();
    const config = writeConfig(mysql(proxy.url));
    try {
      const result = await runCli(
        ['run', '--project', 'proj', '--env', 'dev', 'DROP TABLE users'],
        config,
      );
      expect(result.status).toBe(3);
      expect(result.stdout).toContain('READONLY_VIOLATION');
      expect(proxy.connections()).toBe(0);
    } finally {
      await proxy.close();
    }
  });

  it('should be connecting through the configured proxy and reporting its refusal as exit 4', async () => {
    const proxy = await startProxy();
    const config = writeConfig(mysql(proxy.url));
    try {
      const result = await runCli(['run', '--project', 'proj', '--env', 'dev', 'SELECT 1'], config);
      expect(result.status).toBe(4);
      expect(result.stdout).toContain('CONNECTION_ERROR');
      expect(result.stdout).toContain('502');
      expect(proxy.connections()).toBe(1);
      expect(proxy.requests[0]).toContain('CONNECT 127.0.0.1:3307 HTTP/1.1');
      expect(result.stdout).not.toContain('secret');
    } finally {
      await proxy.close();
    }
  });

  it('should be failing closed when the proxy refuses instead of dialing the database directly', async () => {
    const direct = { connections: 0 };
    const target = createServer((socket) => {
      direct.connections += 1;
      socket.destroy();
    });
    await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
    const address = target.address();
    if (address === null || typeof address === 'string') throw new Error('target has no port');

    const proxy = await startProxy();
    const config = writeConfig(mysql(proxy.url, address.port));
    try {
      const result = await runCli(['run', '--project', 'proj', '--env', 'dev', 'SELECT 1'], config);
      expect(result.status).toBe(4);
      expect(proxy.connections()).toBe(1);
      expect(direct.connections).toBe(0);
    } finally {
      await proxy.close();
      target.close();
    }
  });

  it('should be connecting PostgreSQL through the proxy and reporting its refusal as exit 4', async () => {
    const proxy = await startProxy();
    const config = writeConfig(postgres(proxy.url));
    try {
      const result = await runCli(['run', '--project', 'proj', '--env', 'dev', 'SELECT 1'], config);
      expect(result.status).toBe(4);
      expect(result.stdout).toContain('502');
      expect(proxy.connections()).toBe(1);
      expect(proxy.requests[0]).toContain('CONNECT 127.0.0.1:5432 HTTP/1.1');
    } finally {
      await proxy.close();
    }
  });

  it('should be bridging Redis through the proxy and reporting its refusal as exit 4', async () => {
    const proxy = await startProxy();
    const config = writeConfig(redis(proxy.url));
    try {
      const result = await runCli(
        ['run', '--project', 'proj', '--env', 'dev', '["GET","cache:key"]'],
        config,
      );
      expect(result.status).toBe(4);
      expect(result.stdout).toContain('502');
      expect(proxy.connections()).toBe(1);
      expect(proxy.requests[0]).toContain('CONNECT 127.0.0.1:6380 HTTP/1.1');
    } finally {
      await proxy.close();
    }
  });

  it('should be honouring NO_PROXY for a proxy taken from the environment', async () => {
    const proxy = await startProxy();
    const config = writeConfig(mysql(undefined));
    try {
      const result = await runCli(
        ['run', '--project', 'proj', '--env', 'dev', 'SELECT 1'],
        config,
        {
          ALL_PROXY: proxy.url,
          NO_PROXY: '127.0.0.1',
        },
      );
      expect(result.status).toBe(4);
      expect(proxy.connections()).toBe(0);
    } finally {
      await proxy.close();
    }
  });
});
