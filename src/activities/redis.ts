import { ApplicationFailure, Context } from '@temporalio/activity';
import type { Redis } from 'ioredis';
import type { Logger } from 'pino';
import { z } from 'zod';
import { OFFER_TTL_SECONDS, RedisErrorType } from '../activity-options';
import { compareOffers } from '../merge';
import type { HotelOffer } from '../types';

export interface StoreAndQueryInput {
  key: string; // hotels:{city}:{workflowId}
  offers: HotelOffer[]; // complete deduplicated list
  minPrice?: number;
  maxPrice?: number;
}

const OfferSchema = z.object({
  name: z.string(),
  price: z.number(),
  supplier: z.enum(['Supplier A', 'Supplier B']),
  commissionPct: z.number(),
});

/** Canonical member encoding: fixed key order, exactly the response fields. */
export const serializeOffer = (o: HotelOffer): string =>
  JSON.stringify({ name: o.name, price: o.price, supplier: o.supplier, commissionPct: o.commissionPct });

const parseOffer = (member: string): HotelOffer => {
  try {
    return OfferSchema.parse(JSON.parse(member));
  } catch {
    throw ApplicationFailure.nonRetryable('Stored offer is not valid JSON offer data', RedisErrorType.InvalidData);
  }
};

export function createRedisActivities({ redis, log, ttlSeconds = OFFER_TTL_SECONDS }: { redis: Pick<Redis, 'multi'>; log: Logger; ttlSeconds?: number }) {
  return {
    /**
     * Atomically (MULTI/EXEC) replaces the request-scoped sorted set with the full list, sets its TTL and
     * returns the members whose score (price) is within the inclusive bounds — filtering happens in Redis.
     * Idempotent: a retried attempt deletes and rewrites the same key with the same members.
     */
    async storeAndQuery(input: StoreAndQueryInput): Promise<HotelOffer[]> {
      const { attempt, workflowExecution, activityId } = Context.current().info;
      const min = input.minPrice ?? '-inf';
      const max = input.maxPrice ?? '+inf';
      const fields = { requestId: workflowExecution?.workflowId ?? activityId, attempt, key: input.key, min, max, stored: input.offers.length };
      const startedAt = performance.now();

      const tx = redis.multi().del(input.key);
      if (input.offers.length > 0) {
        tx.zadd(input.key, ...input.offers.flatMap((o) => [o.price, serializeOffer(o)]));
      }
      tx.expire(input.key, ttlSeconds).zrange(input.key, min, max, 'BYSCORE');

      let results: [Error | null, unknown][] | null;
      try {
        results = await tx.exec();
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log.warn({ ...fields, durationMs: Math.round(performance.now() - startedAt), classification: RedisErrorType.Unavailable, error: message }, 'redis storeAndQuery failed');
        // EXECABORT = a command was rejected while queueing; retrying cannot fix it.
        throw message.includes('EXECABORT')
          ? ApplicationFailure.nonRetryable(`Redis transaction rejected: ${message}`, RedisErrorType.CommandFailed)
          : ApplicationFailure.retryable(`Redis unavailable: ${message}`, RedisErrorType.Unavailable);
      }
      if (results === null) {
        throw ApplicationFailure.retryable('Redis transaction was aborted', RedisErrorType.Unavailable);
      }
      const failedIndex = results.findIndex(([err]) => err !== null);
      if (failedIndex >= 0) {
        const message = results[failedIndex]?.[0]?.message ?? 'unknown error';
        log.error({ ...fields, classification: RedisErrorType.CommandFailed, command: failedIndex, error: message }, 'redis command failed');
        throw ApplicationFailure.nonRetryable(`Redis command #${failedIndex} failed: ${message}`, RedisErrorType.CommandFailed);
      }

      const members = results.at(-1)?.[1];
      if (!Array.isArray(members)) {
        throw ApplicationFailure.nonRetryable('Unexpected ZRANGE reply', RedisErrorType.InvalidData);
      }
      // Redis orders equal scores by member bytes ('{"name":"Taj Palace"' before '{"name":"Taj"'); restore the response order.
      const offers = members.map((m) => parseOffer(String(m))).sort(compareOffers);
      log.info({ ...fields, returned: offers.length, durationMs: Math.round(performance.now() - startedAt) }, 'redis storeAndQuery succeeded');
      return offers;
    },
  };
}

export type RedisActivities = ReturnType<typeof createRedisActivities>;
