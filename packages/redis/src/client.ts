import { createClient } from '@redis/client';

export interface RedisOptions {
  url: string;
  /** Connection errors; the client reconnects by itself, so these are only logged. */
  onError: (error: unknown) => void;
}

/**
 * Commands fail at once while disconnected instead of queueing (disableOfflineQueue), so ingest
 * falls back to its in-process limiter rather than waiting on Redis (LLD 3 §2.2).
 */
export async function connectRedis({ url, onError }: RedisOptions) {
  const client = createClient({
    url,
    disableOfflineQueue: true,
    socket: {
      connectTimeout: 2000,
      reconnectStrategy: (retries: number) => Math.min(100 * 2 ** retries, 2000),
    },
  });
  client.on('error', onError);
  await client.connect();
  return client;
}

/** The connected client, typed by the options above. */
export type Redis = Awaited<ReturnType<typeof connectRedis>>;
