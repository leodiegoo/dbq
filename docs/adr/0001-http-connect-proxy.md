# 0001 — HTTP CONNECT proxy for database connections

- Status: accepted
- Date: 2026-12-13
- Related: [#20](https://github.com/leodiegoo/dbq/issues/20)

## Context

`dbq` is mostly run from an agent sandbox, and such sandboxes commonly allow
egress only through an HTTP proxy. Without proxy support the tool cannot reach
the database at all, even though the read-only guard would work unchanged.
Proxy credentials also must not land in `argv`, where every process on the
machine can read them.

The four drivers differ in what they expose:

- `pg` accepts a custom `stream` and wraps it in TLS with the database host as
  `servername`.
- `mysql2` accepts a custom `stream` and uses `config.host` for TLS
  `servername`.
- `mongodb` accepts only SOCKS5 proxy options (`proxyHost`/`proxyPort`) and has
  no socket hook.
- `redis` creates its own socket with `net.createConnection`/`tls.connect` and
  accepts no stream.

## Decision

Add one HTTP `CONNECT` tunnel used by MySQL, PostgreSQL and Redis.

- **Configuration:** a per-connection `proxy` field, with `defaults.proxy` as
  the file-wide fallback. When neither is set, read `ALL_PROXY`, `HTTPS_PROXY`
  and `HTTP_PROXY` (either case) in that order, and honour `NO_PROXY`. The
  explicit field wins over `NO_PROXY`. There is no CLI flag.
- **Tunnel:** a small module opens the TCP or TLS connection to the proxy,
  performs the `CONNECT` handshake with optional Basic `Proxy-Authorization`,
  and returns a `Duplex` carrying the database bytes. Refusal, timeout or an
  unreachable proxy raises `CONNECTION_ERROR` (exit 4). There is no direct
  fallback.
- **SQL:** the returned stream is handed to `pg` (through its stream factory)
  and `mysql2` (through its `stream` option). TLS is negotiated by the driver
  over the tunnel, with the database host as `servername`.
- **Redis:** a loopback bridge listens on `127.0.0.1`, opens a tunnel per
  client connection and pipes bytes. The client URL is rewritten to the bridge,
  while `servername` stays the database host, so `rediss://` verification is
  unchanged.
- **MongoDB:** unsupported. An explicit proxy on a MongoDB connection fails as
  `USAGE` instead of silently connecting direct.

## Consequences

- A proxy becomes configurable without touching the guard, the query plans or
  the exit-code contract.
- The proxy sits below the engine, so a write is still refused before any
  proxy connection is opened.
- Proxy credentials never appear in an error message: `scrubUri` covers URLs,
  and tunnel errors name only the proxy host and port.
- The Redis bridge adds one local listener per command that uses a proxy. It is
  closed when the command ends, and it is not used when no proxy applies.
- MongoDB connections still need network-level proxying.

## Alternatives considered

- **SOCKS5 for MongoDB through a local shim.** It would cover the fourth
  engine, but adds another protocol implementation and another failure surface
  for one driver.
- **Environment variables only.** Simpler, but leaves no per-connection
  control, and a multi-connection env file would send every connection through
  the same egress.
- **A `--proxy` flag.** Rejected: proxy credentials in `argv` are visible to
  every process on the machine, and to shell history.
- **Terminating TLS at the proxy.** Rejected: the proxy would see database
  credentials, and the issue requires end-to-end TLS.
- **Falling back to a direct connection when the proxy fails.** Rejected: the
  sandbox may have no other egress, and a fallback hides the real failure.
