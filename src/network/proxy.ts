export type ProxyConfig = {
  protocol: 'http:' | 'https:';
  host: string;
  port: number;
  /** Value for the Proxy-Authorization header, when the URL carries credentials. */
  authorization: string | undefined;
};

export type ProxyEnv = Record<string, string | undefined>;

const stripBrackets = (host: string): string => host.replace(/^\[(.*)\]$/, '$1');

/**
 * Only HTTP CONNECT proxies are supported. A SOCKS URL returns undefined: the
 * drivers cannot use one without a local shim, and a misconfigured proxy must
 * never turn into a silent direct connection.
 */
export const parseProxy = (value: string): ProxyConfig | undefined => {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
  const host = stripBrackets(url.hostname);
  if (host === '') return undefined;
  const port = url.port === '' ? (url.protocol === 'https:' ? 443 : 80) : Number(url.port);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return undefined;

  let username: string;
  let password: string;
  try {
    username = decodeURIComponent(url.username);
    password = decodeURIComponent(url.password);
  } catch {
    return undefined;
  }
  const authorization =
    username === '' && password === ''
      ? undefined
      : `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;

  return { protocol: url.protocol, host, port, authorization };
};

const splitEntry = (entry: string): { host: string; port: number | undefined } => {
  if (entry.startsWith('[')) {
    const end = entry.indexOf(']');
    if (end !== -1) {
      const rest = entry.slice(end + 1);
      const port = rest.startsWith(':') ? Number(rest.slice(1)) : undefined;
      return { host: entry.slice(1, end), port: Number.isInteger(port) ? port : undefined };
    }
  }

  const colon = entry.lastIndexOf(':');
  if (colon !== -1 && entry.indexOf(':') === colon) {
    const port = Number(entry.slice(colon + 1));
    if (Number.isInteger(port)) return { host: entry.slice(0, colon), port };
  }
  return { host: entry, port: undefined };
};

const matchesNoProxyEntry = (entry: string, host: string, port: number): boolean => {
  const normalized = entry.trim().toLowerCase();
  if (normalized === '') return false;
  if (normalized === '*') return true;

  const stripped = normalized.startsWith('*.') ? normalized.slice(1) : normalized;
  const parsed = splitEntry(stripped);
  const base = parsed.host.replace(/^\*?\./, '');
  if (base === '') return false;

  const target = host.toLowerCase();
  const hostMatches = target === base || target.endsWith(`.${base}`);
  if (!hostMatches) return false;
  return parsed.port === undefined || parsed.port === port;
};

export const isProxyExcluded = (
  target: { host: string; port: number },
  noProxy: string | undefined,
): boolean => {
  if (noProxy === undefined || noProxy.trim() === '') return false;
  return noProxy.split(',').some((entry) => matchesNoProxyEntry(entry, target.host, target.port));
};

const firstDefined = (env: ProxyEnv, names: string[]): string | undefined => {
  for (const name of names) {
    const value = env[name];
    if (value !== undefined && value.trim() !== '') return value;
  }
  return undefined;
};

/**
 * The per-connection field wins outright, including over NO_PROXY: the person
 * asked for that tunnel. Environment variables are a fallback for sandboxes
 * where the config file is not editable. When the winning variable is not an
 * HTTP proxy (SOCKS, malformed), no proxy is used at all — falling through to
 * a lower-precedence variable would silently pick a different egress.
 */
export const resolveProxy = (options: {
  explicit: string | undefined;
  host: string;
  port: number;
  env?: ProxyEnv;
}): ProxyConfig | undefined => {
  if (options.explicit !== undefined) return parseProxy(options.explicit);

  const env = options.env ?? process.env;
  const raw = firstDefined(env, [
    'ALL_PROXY',
    'all_proxy',
    'HTTPS_PROXY',
    'https_proxy',
    'HTTP_PROXY',
    'http_proxy',
  ]);
  if (raw === undefined) return undefined;

  const proxy = parseProxy(raw);
  if (proxy === undefined) return undefined;

  const noProxy = firstDefined(env, ['NO_PROXY', 'no_proxy']);
  if (isProxyExcluded({ host: options.host, port: options.port }, noProxy)) return undefined;
  return proxy;
};
