import { describe, expect, it } from 'vitest';
import { isProxyExcluded, parseProxy, resolveProxy } from '../../src/network/proxy.ts';

const target = { host: 'db.internal', port: 5432 };

describe('parseProxy', () => {
  it('should be parsing an HTTP proxy with credentials into a Basic authorization header', () => {
    expect(parseProxy('http://user:secret@proxy.internal:3128')).toEqual({
      protocol: 'http:',
      host: 'proxy.internal',
      port: 3128,
      authorization: `Basic ${Buffer.from('user:secret').toString('base64')}`,
    });
  });

  it('should be using the scheme default port when the URL omits one', () => {
    expect(parseProxy('http://proxy.internal')?.port).toBe(80);
    expect(parseProxy('https://proxy.internal')?.port).toBe(443);
  });

  it('should be leaving authorization undefined when the URL has no credentials', () => {
    expect(parseProxy('http://proxy.internal:8080')?.authorization).toBeUndefined();
  });

  it('should be ignoring a SOCKS proxy instead of treating it as HTTP', () => {
    expect(parseProxy('socks5://127.0.0.1:1080')).toBeUndefined();
    expect(parseProxy('socks5h://127.0.0.1:1080')).toBeUndefined();
  });

  it('should be ignoring a value that is not a URL', () => {
    expect(parseProxy('proxy.internal:8080')).toBeUndefined();
    expect(parseProxy('')).toBeUndefined();
  });
});

describe('isProxyExcluded', () => {
  it('should be matching an exact host with and without a port', () => {
    expect(isProxyExcluded(target, 'db.internal')).toBe(true);
    expect(isProxyExcluded(target, 'db.internal:5432')).toBe(true);
    expect(isProxyExcluded(target, 'db.internal:5433')).toBe(false);
  });

  it('should be matching subdomains of a listed domain', () => {
    expect(isProxyExcluded(target, '.internal')).toBe(true);
    expect(isProxyExcluded(target, 'internal')).toBe(true);
    expect(isProxyExcluded(target, '*.internal')).toBe(true);
  });

  it('should be matching a different host when the list is a wildcard', () => {
    expect(isProxyExcluded(target, '*')).toBe(true);
  });

  it('should be not matching a lookalike domain that only shares the suffix', () => {
    expect(isProxyExcluded(target, 'notdb.internal.example')).toBe(false);
    expect(isProxyExcluded(target, 'db.internal.example')).toBe(false);
  });

  it('should be accepting a comma-separated list and ignoring spacing', () => {
    expect(isProxyExcluded(target, 'other.example, db.internal')).toBe(true);
  });

  it('should be handling an IPv6 entry with its port', () => {
    expect(isProxyExcluded({ host: '::1', port: 6379 }, '[::1]:6379')).toBe(true);
    expect(isProxyExcluded({ host: '::1', port: 6379 }, '[::1]:6380')).toBe(false);
  });
});

describe('resolveProxy', () => {
  it('should be preferring the explicit field over every variable and NO_PROXY', () => {
    const env = {
      ALL_PROXY: 'http://all.example:1',
      HTTPS_PROXY: 'http://https.example:2',
      NO_PROXY: 'db.internal',
    };
    expect(resolveProxy({ explicit: 'http://field.example:3', ...target, env })).toMatchObject({
      host: 'field.example',
      port: 3,
    });
  });

  it('should be preferring ALL_PROXY over HTTPS_PROXY and HTTP_PROXY', () => {
    const env = {
      ALL_PROXY: 'http://all.example:1',
      HTTPS_PROXY: 'http://https.example:2',
      HTTP_PROXY: 'http://http.example:3',
    };
    expect(resolveProxy({ explicit: undefined, ...target, env })?.host).toBe('all.example');
    expect(
      resolveProxy({ explicit: undefined, ...target, env: { ...env, ALL_PROXY: '' } })?.host,
    ).toBe('https.example');
    expect(
      resolveProxy({
        explicit: undefined,
        ...target,
        env: { ...env, ALL_PROXY: undefined, HTTPS_PROXY: undefined },
      })?.host,
    ).toBe('http.example');
  });

  it('should be reading the lowercase spelling of the variables too', () => {
    expect(
      resolveProxy({
        explicit: undefined,
        ...target,
        env: { https_proxy: 'http://lower.example:4' },
      })?.host,
    ).toBe('lower.example');
  });

  it('should be honouring NO_PROXY for a proxy that came from the environment', () => {
    const env = { ALL_PROXY: 'http://all.example:1', NO_PROXY: '.internal' };
    expect(resolveProxy({ explicit: undefined, ...target, env })).toBeUndefined();
  });

  it('should be ignoring a SOCKS value at the highest precedence without falling through', () => {
    const env = {
      ALL_PROXY: 'socks5://127.0.0.1:1080',
      HTTPS_PROXY: 'http://https.example:2',
    };
    expect(resolveProxy({ explicit: undefined, ...target, env })).toBeUndefined();
  });

  it('should be returning undefined when no proxy is configured at all', () => {
    expect(resolveProxy({ explicit: undefined, ...target, env: {} })).toBeUndefined();
  });
});
