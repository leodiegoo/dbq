import type { Duplex } from 'node:stream';
import { resolveProxy } from './proxy.ts';
import { openProxyTunnel, type TunnelTarget } from './tunnel.ts';

/**
 * Reads the host and port a driver would dial. An unparseable URI returns
 * undefined so the driver reports it, instead of dbq masking the real error.
 */
export const parseTarget = (uri: string, defaultPort: number): TunnelTarget | undefined => {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return undefined;
  }
  const host = url.hostname.replace(/^\[(.*)\]$/, '$1');
  const port = url.port === '' ? defaultPort : Number(url.port);
  if (host === '' || !Number.isInteger(port) || port <= 0 || port > 65535) return undefined;
  return { host, port };
};

/**
 * Returns the tunnel a driver should speak over, or undefined when no proxy
 * applies. The caller then leaves the driver on its normal socket path, so a
 * machine without proxy configuration behaves exactly as before.
 */
export const openProxyStream = async (options: {
  uri: string;
  defaultPort: number;
  proxy: string | undefined;
  timeoutMs: number;
}): Promise<Duplex | undefined> => {
  const target = parseTarget(options.uri, options.defaultPort);
  if (target === undefined) return undefined;

  const proxy = resolveProxy({ explicit: options.proxy, ...target });
  if (proxy === undefined) return undefined;
  return openProxyTunnel(proxy, target, options.timeoutMs);
};
