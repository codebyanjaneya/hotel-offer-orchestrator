// INFRASTRUCTURE INTEGRATION: storeAndQuery against the REAL Redis from docker compose
// (127.0.0.1:6379 by default; override with REDIS_URL). Run: npm run test:integration
import { randomUUID } from 'node:crypto';
import { MockActivityEnvironment } from '@temporalio/testing';
import { DefaultLogger } from '@temporalio/worker';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRedisActivities, serializeOffer } from '../../src/activities/redis';
import { supplierAHotels, supplierBHotels } from '../../src/fixtures';
import { mergeOffers } from '../../src/merge';
import type { HotelOffer } from '../../src/types';
import { silentLog } from '../helpers';

const redis = new Redis(process.env.REDIS_URL ?? 'redis://127.0.0.1:6379', { connectTimeout: 2_000, commandTimeout: 2_000, maxRetriesPerRequest: 1 });
const keys: string[] = [];
const newKey = (city = 'delhi') => {
  const key = `hotels:${city}:itest-${randomUUID()}`;
  keys.push(key);
  return key;
};
const storeAndQuery = (key: string, offers: HotelOffer[], minPrice?: number, maxPrice?: number) =>
  new MockActivityEnvironment(undefined, { logger: new DefaultLogger('ERROR') }).run(
    createRedisActivities({ redis, log: silentLog }).storeAndQuery,
    { key, offers, minPrice, maxPrice },
  );

const forCity = (city: string, supplierB = true) =>
  mergeOffers([
    { supplier: 'Supplier A', hotels: supplierAHotels.filter((h) => h.city === city) },
    ...(supplierB ? [{ supplier: 'Supplier B' as const, hotels: supplierBHotels.filter((h) => h.city === city) }] : []),
  ]);
const DELHI = forCity('delhi');
const names = (offers: HotelOffer[]) => offers.map((o) => o.name);

beforeAll(async () => {
  expect(await redis.ping()).toBe('PONG');
});
afterAll(async () => {
  if (keys.length) await redis.del(...keys);
  await redis.quit();
});

describe('storeAndQuery on real Redis', () => {
  it('stores the complete deduplicated list with price scores and a 3600 s TTL', async () => {
    const key = newKey();
    await storeAndQuery(key, DELHI, 5000, 6000);
    expect(await redis.type(key)).toBe('zset');
    expect(await redis.zcard(key)).toBe(7); // full list, not the 2 filtered results
    const withScores = await redis.zrange(key, 0, -1, 'WITHSCORES');
    const pairs = [];
    for (let i = 0; i < withScores.length; i += 2) pairs.push([JSON.parse(withScores[i]!).name, Number(withScores[i + 1])]);
    expect(pairs).toEqual(DELHI.map((o) => [o.name, o.price]));
    expect(await redis.zscore(key, serializeOffer(DELHI.find((o) => o.name === 'Holtin')!))).toBe('5340');
    const ttl = await redis.ttl(key);
    expect(ttl).toBeGreaterThan(3590);
    expect(ttl).toBeLessThanOrEqual(3600);
  });

  it('reproduces the assignment example (inclusive 5000–6000)', async () => {
    expect(await storeAndQuery(newKey(), DELHI, 5000, 6000)).toEqual([
      { name: 'Holtin', price: 5340, supplier: 'Supplier B', commissionPct: 20 },
      { name: 'Radison', price: 5900, supplier: 'Supplier A', commissionPct: 13 },
    ]);
  });

  it.each([
    ['inclusive boundaries (exact prices)', 5340, 5900, ['Holtin', 'Radison']],
    ['boundaries just inside exclude both', 5341, 5899, []],
    ['minimum only', 9500, undefined, ['The Oberoi', 'ITC Maurya']],
    ['maximum only (inclusive)', undefined, 3500, ['Ibis']],
    ['no bounds → all, price ascending', undefined, undefined, names(DELHI)],
    ['zero minimum → all', 0, undefined, names(DELHI)],
    ['zero maximum → none', undefined, 0, []],
    ['no matching prices', 20_000, 30_000, []],
  ] as const)('%s', async (_label, min, max, expected) => {
    const key = newKey();
    expect(names(await storeAndQuery(key, DELHI, min, max))).toEqual(expected);
    expect(await redis.zcard(key)).toBe(7); // filtering never trims the stored list
  });

  it('empty list → no key is created and [] is returned', async () => {
    const key = newKey('atlantis');
    expect(await storeAndQuery(key, [])).toEqual([]);
    expect(await redis.exists(key)).toBe(0);
  });

  it('retries are idempotent and replace pre-existing content atomically', async () => {
    const key = newKey();
    await redis.zadd(key, 1, 'stale-member');
    const first = await storeAndQuery(key, DELHI, 5000, 6000);
    const second = await storeAndQuery(key, DELHI, 5000, 6000); // simulated retry of the same activity
    expect(second).toEqual(first);
    expect(await redis.zcard(key)).toBe(7); // not 14, and the stale member is gone
    expect(await redis.zscore(key, 'stale-member')).toBeNull();
  });

  it('concurrent same-city requests with different ranges use isolated keys and do not interfere', async () => {
    const [k1, k2, k3] = [newKey(), newKey(), newKey()];
    const [r1, r2, r3] = await Promise.all([
      storeAndQuery(k1, DELHI, 5000, 6000),
      storeAndQuery(k2, DELHI, undefined, 4500),
      storeAndQuery(k3, DELHI, 9000),
    ]);
    expect(names(r1)).toEqual(['Holtin', 'Radison']);
    expect(names(r2)).toEqual(['Ibis', 'Lemon Tree']);
    expect(names(r3)).toEqual(['The Oberoi', 'ITC Maurya']);
    expect(await Promise.all([k1, k2, k3].map((k) => redis.zcard(k)))).toEqual([7, 7, 7]);
  });

  it('a partial result stored concurrently does not contaminate a complete result', async () => {
    const partial = forCity('delhi', false); // Supplier A only
    const [kFull, kPartial] = [newKey(), newKey()];
    const [full, part] = await Promise.all([storeAndQuery(kFull, DELHI), storeAndQuery(kPartial, partial)]);
    expect(full).toEqual(DELHI);
    expect(part).toEqual(partial);
    expect(part.every((o) => o.supplier === 'Supplier A')).toBe(true);
    expect(await redis.zcard(kFull)).toBe(7);
    expect(await redis.zcard(kPartial)).toBe(5);
  });

  it('returns equal-price offers by name even when Redis byte order differs (prefix names)', async () => {
    const offers: HotelOffer[] = [
      { name: 'Taj', price: 5000, supplier: 'Supplier A', commissionPct: 10 },
      { name: 'Taj Palace', price: 5000, supplier: 'Supplier B', commissionPct: 12 },
    ];
    const key = newKey();
    expect(names(await storeAndQuery(key, offers))).toEqual(['Taj', 'Taj Palace']);
    // Raw Redis order is the opposite ('"' sorts after ' '), which is why the activity re-sorts.
    expect((await redis.zrange(key, 0, -1)).map((m) => JSON.parse(m).name)).toEqual(['Taj Palace', 'Taj']);
  });
});
