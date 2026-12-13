export const DEFAULT_LIMIT = 500;
export const DEFAULT_MAX_BYTES = 1_000_000;
export const DEFAULT_TIMEOUT_MS = 30_000;

export type MysqlConnection = { engine: 'mysql'; uri: string; proxy?: string };
export type PostgresConnection = {
  engine: 'postgres';
  uri: string;
  database?: string;
  proxy?: string;
};
export type MongoConnection = { engine: 'mongodb'; uri: string; database?: string };
export type RedisConnection = { engine: 'redis'; uri: string; proxy?: string };
export type Connection = MysqlConnection | PostgresConnection | MongoConnection | RedisConnection;

export type EnvConfig = {
  connections: Record<string, Connection>;
  defaults?: { limit?: number; maxBytes?: number; timeoutMs?: number; proxy?: string };
};

export type ResolvedConnection = {
  name: string;
  connection: Connection;
  /** Flag > env file field > undefined (MySQL falls back to the URI path; Mongo fails and lists). */
  database: string | undefined;
  limit: number;
  maxBytes: number;
  timeoutMs: number;
  /** Explicit field or file default; environment fallback resolves per target. */
  proxy: string | undefined;
};
