// DIRECT ACTIVITY tests (no Redis server): storeAndQuery against a recording stub client and a closed port.
// Real-Redis behaviour (scores, TTL, native filtering) is covered in test/integration/redis-store.int.test.ts.
import { ApplicationFailure } from '@temporalio/activity';
import { MockActivityEnvironment } from '@temporalio/testing';
import { DefaultLogger } from '@temporalio/worker';
import { Redis } from 'ioredis';
import { describe, expect, it } from 'vitest';
import { createRedisActivities, serializeOffer, type StoreAndQueryInput } from '../src/activities/redis';
import {
  REDIS_ACTIVITY_OPTIONS,
  RedisErrorType,
  SUPPLIER_ACTIVITY_OPTIONS,
  WORKFLOW_EXECUTION_TIMEOUT_MS,
} from '../src/activity-options';
import type { HotelOffer } from '../src/types';
import { closedPortUrl, silentLog } from './helpers';

const mockEnv = () => new MockActivityEnvironment(undefined, { logger: new DefaultLogger('ERROR') });

const holtin: HotelOffer = { name: 'Holtin', price: 5340, supplier: 'Supplier B', commissionPct: 20 };
const radison: HotelOffer = { name: 'Radison', price: 5900, supplier: 'Supplier A', commissionPct: 13 };

/** Records queued commands; exec() returns the scripted reply. */
function stubRedis(exec: (commands: unknown[][]) => Promise<unknown>) {
  const commands: unknown[][] = [];
  const tx = {
    del: (...a: unknown[]) => (commands.push(['del', ...a]), tx),
    zadd: (...a: unknown[]) => (commands.push(['zadd', ...a]), tx),
    expire: (...a: unknown[]) => (commands.push(['expire', ...a]), tx),
    zrange: (...a: unknown[]) => (commands.push(['zrange', ...a]), tx),
    exec: () => exec(commands),
  };
  return { redis: { multi: () => tx } as unknown as Pick<Redis, 'multi'>, commands };
}

const ok = (members: string[]) => async (commands: unknown[][]) => [...commands.slice(0, -1).map(() => [null, 1]), [null, members]];

const run = (redis: Pick<Redis, 'multi'>, input: Partial<StoreAndQueryInput> = {}) =>
  mockEnv().run(createRedisActivities({ redis, log: silentLog }).storeAndQuery, { key: 'hotels:delhi:wf-1', offers: [holtin, radison], ...input });

const failureOf = async (promise: Promise<unknown>) => {
  const err = await promise.then(
    () => {
      throw new Error('expected failure');
    },
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(ApplicationFailure);
  return err as ApplicationFailure;
};

describe('storeAndQuery — command construction', () => {
  it('returns equal-price members in name order even when Redis returns them in byte order', async () => {
    const taj: HotelOffer = { name: 'Taj', price: 5000, supplier: 'Supplier A', commissionPct: 10 };
    const tajPalace: HotelOffer = { name: 'Taj Palace', price: 5000, supplier: 'Supplier B', commissionPct: 12 };
    const { redis } = stubRedis(ok([serializeOffer(tajPalace), serializeOffer(taj)])); // Redis byte order
    expect(await run(redis, { offers: [taj, tajPalace] })).toEqual([taj, tajPalace]);
  });

  it('issues DEL → ZADD(full list, price scores) → EXPIRE 3600 → ZRANGE BYSCORE in one transaction', async () => {
    const { redis, commands } = stubRedis(ok([serializeOffer(holtin)]));
    const result = await run(redis, { minPrice: 5000, maxPrice: 5400 });
    expect(commands).toEqual([
      ['del', 'hotels:delhi:wf-1'],
      ['zadd', 'hotels:delhi:wf-1', 5340, serializeOffer(holtin), 5900, serializeOffer(radison)],
      ['expire', 'hotels:delhi:wf-1', 3600],
      ['zrange', 'hotels:delhi:wf-1', 5000, 5400, 'BYSCORE'],
    ]);
    expect(result).toEqual([holtin]);
  });

  it('maps missing bounds to -inf/+inf and keeps a zero bound as 0', async () => {
    const a = stubRedis(ok([]));
    await run(a.redis, {});
    expect(a.commands.at(-1)).toEqual(['zrange', 'hotels:delhi:wf-1', '-inf', '+inf', 'BYSCORE']);
    const b = stubRedis(ok([]));
    await run(b.redis, { minPrice: 0, maxPrice: 0 });
    expect(b.commands.at(-1)).toEqual(['zrange', 'hotels:delhi:wf-1', 0, 0, 'BYSCORE']);
  });

  it('never issues an empty ZADD for an empty list', async () => {
    const { redis, commands } = stubRedis(ok([]));
    expect(await run(redis, { offers: [] })).toEqual([]);
    expect(commands.map((c) => c[0])).toEqual(['del', 'expire', 'zrange']);
  });

  it('serialises members with exactly the response fields in a fixed order', () => {
    expect(serializeOffer({ commissionPct: 20, supplier: 'Supplier B', price: 5340, name: 'Holtin', extra: 1 } as HotelOffer)).toBe(
      '{"name":"Holtin","price":5340,"supplier":"Supplier B","commissionPct":20}',
    );
  });
});

describe('storeAndQuery — failure handling', () => {
  it('inspects per-command results: a failed command → non-retryable RedisCommandError', async () => {
    const { redis } = stubRedis(async () => [[null, 1], [new Error('WRONGTYPE Operation against a key'), null], [null, 1], [null, []]]);
    const failure = await failureOf(run(redis));
    expect(failure.type).toBe(RedisErrorType.CommandFailed);
    expect(failure.nonRetryable).toBe(true);
    expect(failure.message).toContain('#1');
  });

  it('connection failure during EXEC → retryable RedisUnavailable', async () => {
    const { redis } = stubRedis(async () => {
      throw new Error("Stream isn't writeable and enableOfflineQueue options is false");
    });
    const failure = await failureOf(run(redis));
    expect(failure.type).toBe(RedisErrorType.Unavailable);
    expect(failure.nonRetryable).toBe(false);
  });

  it('EXECABORT (command rejected while queueing) → non-retryable RedisCommandError', async () => {
    const { redis } = stubRedis(async () => {
      throw new Error('EXECABORT Transaction discarded because of previous errors.');
    });
    expect((await failureOf(run(redis))).type).toBe(RedisErrorType.CommandFailed);
  });

  it('aborted transaction (null EXEC reply) → retryable RedisUnavailable', async () => {
    const { redis } = stubRedis(async () => null);
    const failure = await failureOf(run(redis));
    expect(failure.type).toBe(RedisErrorType.Unavailable);
    expect(failure.nonRetryable).toBe(false);
  });

  it('corrupt stored member → non-retryable RedisInvalidData', async () => {
    const { redis } = stubRedis(ok(['{"name":"Holtin"}']));
    const failure = await failureOf(run(redis));
    expect(failure.type).toBe(RedisErrorType.InvalidData);
    expect(failure.nonRetryable).toBe(true);
  });

  it('real ioredis client with Redis unreachable fails fast with retryable RedisUnavailable (bounded, no offline queue)', async () => {
    const url = (await closedPortUrl()).replace('http://', 'redis://');
    const redis = new Redis(url, { connectTimeout: 500, commandTimeout: 500, maxRetriesPerRequest: 1, enableOfflineQueue: false, lazyConnect: false });
    redis.on('error', () => undefined);
    try {
      const startedAt = Date.now();
      const failure = await failureOf(run(redis));
      expect(failure.type).toBe(RedisErrorType.Unavailable);
      expect(failure.nonRetryable).toBe(false);
      expect(Date.now() - startedAt).toBeLessThan(1_000);
    } finally {
      redis.disconnect();
    }
  });
});

describe('activity time budget', () => {
  const worstCase = (o: typeof REDIS_ACTIVITY_OPTIONS | typeof SUPPLIER_ACTIVITY_OPTIONS) => {
    const { retry } = o;
    let backoff = 0;
    for (let i = 0, interval = retry.initialInterval; i < retry.maximumAttempts - 1; i++, interval *= retry.backoffCoefficient) {
      backoff += Math.min(interval, retry.maximumInterval);
    }
    return Math.min(retry.maximumAttempts * o.startToCloseTimeout + backoff, o.scheduleToCloseTimeout);
  };

  it('Redis activity: at most 3 attempts within 10 s', () => {
    expect(REDIS_ACTIVITY_OPTIONS.retry.maximumAttempts).toBe(3);
    expect(worstCase(REDIS_ACTIVITY_OPTIONS)).toBeLessThanOrEqual(10_000);
  });

  it('suppliers (parallel) + Redis fit inside the 30 s workflow deadline', () => {
    expect(worstCase(SUPPLIER_ACTIVITY_OPTIONS) + worstCase(REDIS_ACTIVITY_OPTIONS)).toBeLessThan(WORKFLOW_EXECUTION_TIMEOUT_MS);
  });
});
