// MOCKED tests: /api/hotels validation and outcome→HTTP mapping with a stubbed search (no Temporal, no Redis).
import { ActivityFailure, ApplicationFailure, ServiceError, TimeoutFailure, WorkflowFailedError } from '@temporalio/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/api/app';
import type { HotelSearch } from '../src/api/hotels';
import type { HotelOffer, HotelSearchInput, HotelSearchResult } from '../src/types';
import { listen, silentLog, type Running } from './helpers';

const offers: HotelOffer[] = [
  { name: 'Holtin', price: 5340, supplier: 'Supplier B', commissionPct: 20 },
  { name: 'Radison', price: 5900, supplier: 'Supplier A', commissionPct: 13 },
];

let calls: { input: HotelSearchInput; requestId: string }[] = [];
let behaviour: () => Promise<HotelSearchResult> = async () => ({ offers, failedSuppliers: [] });
const search: HotelSearch = async (input, requestId) => {
  calls.push({ input, requestId });
  return behaviour();
};

let api: Running;
beforeAll(async () => {
  api = await listen(
    createApp({ log: silentLog, search, supplierUrls: { 'Supplier A': '', 'Supplier B': '' }, checks: { redis: async () => 1, temporal: async () => 1 } }),
  );
});
afterAll(() => api.close());
beforeEach(() => {
  calls = [];
  behaviour = async () => ({ offers, failedSuppliers: [] });
});

const get = async (query: string, headers: Record<string, string> = {}) => {
  const res = await fetch(`${api.url}/api/hotels${query}`, { headers });
  const text = await res.text();
  return { status: res.status, headers: res.headers, text, body: JSON.parse(text) as unknown };
};
const workflowFailed = (cause: Error) => new WorkflowFailedError('Workflow execution failed', cause, 'NON_RETRYABLE_FAILURE' as never);

describe('GET /api/hotels — successful responses', () => {
  it('returns 200 with exactly the search offers and no partial header', async () => {
    const res = await get('?city=delhi&minPrice=5000&maxPrice=6000');
    expect(res.status).toBe(200);
    expect(res.body).toEqual(offers);
    expect(res.headers.get('x-partial-results')).toBeNull();
    for (const offer of res.body as object[]) expect(Object.keys(offer).sort()).toEqual(['commissionPct', 'name', 'price', 'supplier']);
  });

  it('passes the validated, normalised input and the request id to the search', async () => {
    await get('?city=%20%20New%20%20DELHI%20&minPrice=0&maxPrice=6000.5&simulateFailure=both', { 'x-request-id': 'req-7' });
    expect(calls).toEqual([{ input: { city: 'new delhi', minPrice: 0, maxPrice: 6000.5, simulateFailure: 'both' }, requestId: 'req-7' }]);
  });

  it('accepts minPrice equal to maxPrice and each bound alone', async () => {
    expect((await get('?city=delhi&minPrice=5340&maxPrice=5340')).status).toBe(200);
    expect((await get('?city=delhi&minPrice=5000')).status).toBe(200);
    expect((await get('?city=delhi&maxPrice=6000')).status).toBe(200);
    expect(calls.map((c) => c.input)).toEqual([
      { city: 'delhi', minPrice: 5340, maxPrice: 5340 },
      { city: 'delhi', minPrice: 5000 },
      { city: 'delhi', maxPrice: 6000 },
    ]);
  });

  it('returns 200 [] when the search finds nothing', async () => {
    behaviour = async () => ({ offers: [], failedSuppliers: [] });
    const res = await get('?city=atlantis');
    expect(res.status).toBe(200);
    expect(res.body).toEqual([]);
  });

  it('marks a partial result with X-Partial-Results', async () => {
    behaviour = async () => ({ offers: [offers[0]!], failedSuppliers: ['Supplier A'] });
    const res = await get('?city=delhi&simulateFailure=A');
    expect(res.status).toBe(200);
    expect(res.headers.get('x-partial-results')).toBe('Supplier A failed');
    expect(res.body).toEqual([offers[0]]);
  });

  it('echoes the correlation id', async () => {
    const res = await get('?city=delhi', { 'x-request-id': 'corr-1' });
    expect(res.headers.get('x-request-id')).toBe('corr-1');
  });
});

describe('GET /api/hotels — input validation (400, search not started)', () => {
  it.each([
    ['missing city', ''],
    ['empty city', '?city='],
    ['invalid city', '?city=del%3Bhi'],
    ['duplicate city', '?city=delhi&city=mumbai'],
    ['negative minPrice', '?city=delhi&minPrice=-1'],
    ['non-numeric minPrice', '?city=delhi&minPrice=abc'],
    ['empty minPrice', '?city=delhi&minPrice='],
    ['empty maxPrice', '?city=delhi&maxPrice='],
    ['NaN', '?city=delhi&minPrice=NaN'],
    ['Infinity', '?city=delhi&maxPrice=Infinity'],
    ['exponent notation', '?city=delhi&maxPrice=1e4'],
    ['padded number', '?city=delhi&minPrice=%205000'],
    ['duplicate minPrice', '?city=delhi&minPrice=1&minPrice=2'],
    ['bracketed (ambiguous) parameter', '?city=delhi&minPrice[gt]=1'],
    ['unknown parameter', '?city=delhi&sort=price'],
    ['minPrice greater than maxPrice', '?city=delhi&minPrice=6000&maxPrice=5000'],
    ['invalid simulateFailure', '?city=delhi&simulateFailure=C'],
    ['lower-case simulateFailure', '?city=delhi&simulateFailure=a'],
    ['empty simulateFailure', '?city=delhi&simulateFailure='],
    ['price above the maximum', '?city=delhi&maxPrice=100000001'],
  ])('%s', async (_label, query) => {
    const res = await get(query);
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ error: 'Invalid query parameters', details: expect.any(Array) });
    expect(calls).toHaveLength(0);
  });
});

describe('GET /api/hotels — failure mapping', () => {
  it('both suppliers failed (AllSuppliersFailed) → 502', async () => {
    behaviour = async () => {
      throw workflowFailed(ApplicationFailure.nonRetryable('All suppliers failed', 'AllSuppliersFailed'));
    };
    const res = await get('?city=delhi&simulateFailure=both');
    expect(res.status).toBe(502);
    expect(res.body).toEqual({ error: 'All suppliers failed' });
  });

  it('workflow execution timeout → 503', async () => {
    behaviour = async () => {
      throw workflowFailed(new TimeoutFailure('Workflow timed out', undefined, 'START_TO_CLOSE' as never));
    };
    const res = await get('?city=delhi');
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: 'Hotel search timed out' });
  });

  it('Redis activity failure inside the workflow → 503, not 502', async () => {
    const redisFailure = ApplicationFailure.retryable('Redis unavailable: connect ECONNREFUSED', 'RedisUnavailable');
    behaviour = async () => {
      throw workflowFailed(new ActivityFailure('Activity task failed', 'storeAndQuery', '3', 'MAXIMUM_ATTEMPTS_REACHED' as never, '', redisFailure));
    };
    const res = await get('?city=delhi');
    expect(res.status).toBe(503);
    expect(res.text).not.toContain('ECONNREFUSED');
  });

  it('Temporal unavailable (client error before the workflow starts) → 503 without internals', async () => {
    behaviour = async () => {
      throw new ServiceError('Failed to start Workflow: 14 UNAVAILABLE: connect ECONNREFUSED 10.0.0.5:7233');
    };
    const res = await get('?city=delhi');
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: 'Hotel search is temporarily unavailable' });
    expect(res.text).not.toMatch(/ECONNREFUSED|7233|at \w/);
  });
});
