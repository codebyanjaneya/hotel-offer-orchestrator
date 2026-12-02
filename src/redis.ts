import { Redis, type RedisOptions } from 'ioredis';
import type { Logger } from 'pino';

/**
 * Bounded Redis client shared by the API and the worker.
 * Reconnect backoff starts at 1 s (ioredis default: 50 ms): when the `redis` host does not resolve,
 * each failed DNS lookup holds a libuv threadpool thread for ~4 s, and fast retries piled up enough
 * lookups to starve unrelated DNS (supplier HTTP calls) during a Redis outage.
 */
export function createRedisClient(url: string, log: Logger, options: RedisOptions = {}): Redis {
  const redis = new Redis(url, {
    connectTimeout: 2_000,
    commandTimeout: 2_000,
    maxRetriesPerRequest: 1,
    retryStrategy: (times) => Math.min(times * 1_000, 5_000),
    ...options,
  });
  redis.on('error', (err) => log.warn({ err: err.message }, 'redis connection error'));
  return redis;
}
