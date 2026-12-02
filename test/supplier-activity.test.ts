// Direct activity tests: activities run in MockActivityEnvironment (real activity Context, no Temporal server).
import type { IncomingMessage, RequestListener } from 'node:http';
import { ApplicationFailure, CancelledFailure } from '@temporalio/activity';
import { MockActivityEnvironment } from '@temporalio/testing';
import { DefaultLogger } from '@temporalio/worker';
import { afterEach, describe, expect, it } from 'vitest';
import { createSupplierActivities, type FetchSupplierHotelsInput } from '../src/activities/suppliers';
import { SUPPLIER_ACTIVITY_OPTIONS, SupplierErrorType, WORKFLOW_EXECUTION_TIMEOUT_MS } from '../src/activity-options';
import { createApp } from '../src/api/app';
import { closedPortUrl, listen, silentLog, type Running, noSearch } from './helpers';

// Silence the SDK's own activity logger; expected failures are asserted, not printed.
const mockEnv = () => new MockActivityEnvironment(undefined, { logger: new DefaultLogger('ERROR') });

const servers: Running[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

const serve = async (handler: RequestListener) => {
  const running = await listen(handler);
  servers.push(running);
  return running.url;
};
const json = (status: number, body: unknown): RequestListener => (_req, res) => {
  res.writeHead(status, { 'content-type': 'application/json' }).end(typeof body === 'string' ? body : JSON.stringify(body));
};

const run = (url: string, input: Partial<FetchSupplierHotelsInput> = {}, opts: { timeoutMs?: number; env?: MockActivityEnvironment } = {}) => {
  const { fetchSupplierHotels } = createSupplierActivities({
    urls: { 'Supplier A': `${url}/supplierA/hotels`, 'Supplier B': `${url}/supplierB/hotels` },
    log: silentLog,
    timeoutMs: opts.timeoutMs,
  });
  const env = opts.env ?? mockEnv();
  return env.run(fetchSupplierHotels, { supplier: 'Supplier A', city: 'delhi', simulateFailure: false, ...input });
};

const failureOf = async (promise: Promise<unknown>): Promise<ApplicationFailure> => {
  const err = await promise.then(
    () => {
      throw new Error('expected the activity to fail');
    },
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(ApplicationFailure);
  return err as ApplicationFailure;
};

const hotel = { hotelId: 'x1', name: 'Holtin', price: 6000, city: 'delhi', commissionPct: 10 };

describe('fetchSupplierHotels activity — success', () => {
  it('fetches over real HTTP from the mock supplier endpoints and preserves supplier identity', async () => {
    const app = createApp({
      log: silentLog,
      search: noSearch,
      supplierUrls: { 'Supplier A': 'http://127.0.0.1:1', 'Supplier B': 'http://127.0.0.1:1' },
      checks: { redis: async () => 'PONG', temporal: async () => ({}) },
    });
    const url = await serve(app);

    const a = await run(url, { supplier: 'Supplier A' });
    expect(a.supplier).toBe('Supplier A');
    expect(a.hotels.map((h) => h.hotelId)).toEqual(['a1', 'a2', 'a3', 'a4', 'a5']);

    const b = await run(url, { supplier: 'Supplier B', city: 'Mumbai' });
    expect(b).toEqual({
      supplier: 'Supplier B',
      hotels: [
        { hotelId: 'b7', name: 'Trident', price: 7800, city: 'mumbai', commissionPct: 12 },
        { hotelId: 'b8', name: 'Novotel', price: 6900, city: 'mumbai', commissionPct: 11 },
      ],
    });
  });

  it('sends the normalised city, the fail flag only when simulating, and a correlation id', async () => {
    const seen: IncomingMessage[] = [];
    const url = await serve((req, res) => {
      seen.push(req);
      json(200, [])(req, res);
    });
    await run(url, { city: '  New  DELHI ' });
    await run(url, { simulateFailure: true }).catch(() => undefined);
    expect(seen[0]?.url).toBe('/supplierA/hotels?city=new+delhi');
    expect(seen[1]?.url).toBe('/supplierA/hotels?city=delhi&fail=1');
    expect(seen[0]?.headers['x-request-id']).toEqual(expect.any(String));
  });

  it('accepts valid rows and strips unknown extra fields', async () => {
    const url = await serve(json(200, [hotel, { ...hotel, hotelId: 'x2', name: 'Radison', extra: 'stripped' }]));
    expect((await run(url)).hotels).toEqual([hotel, { ...hotel, hotelId: 'x2', name: 'Radison' }]);
  });

  it('returns an empty list for a genuinely empty valid response', async () => {
    const url = await serve(json(200, []));
    expect(await run(url)).toEqual({ supplier: 'Supplier A', hotels: [] });
  });
});

describe('fetchSupplierHotels activity — failure classification', () => {
  it.each([
    ['malformed JSON', json(200, '{"not json'), SupplierErrorType.InvalidResponse],
    ['non-array body', json(200, { hotels: [] }), SupplierErrorType.InvalidResponse],
    ['HTTP 400', json(400, { error: 'bad' }), SupplierErrorType.PermanentHttp],
    ['HTTP 404', json(404, { error: 'missing' }), SupplierErrorType.PermanentHttp],
    ['HTTP 501', json(501, {}), SupplierErrorType.PermanentHttp],
  ])('%s → non-retryable %s', async (_label, handler, type) => {
    const failure = await failureOf(run(await serve(handler)));
    expect(failure.type).toBe(type);
    expect(failure.nonRetryable).toBe(true);
  });

  it.each([
    ['negative price', { ...hotel, price: -1 }, 'price'],
    ['non-numeric price', { ...hotel, price: 'cheap' }, 'price'],
    ['commission above 100', { ...hotel, commissionPct: 150 }, 'commissionPct'],
    ['blank name', { ...hotel, name: '   ' }, 'name'],
    ['missing fields', { hotelId: 'm1' }, 'name'],
    ['null row', null, '(row)'],
  ])('rejects the whole response when one row has %s → non-retryable SupplierInvalidResponse', async (_label, bad, field) => {
    const failure = await failureOf(run(await serve(json(200, [hotel, bad]))));
    expect(failure.type).toBe(SupplierErrorType.InvalidResponse);
    expect(failure.nonRetryable).toBe(true);
    expect(failure.message).toContain('row 1');
    expect(failure.message).toContain(field);
    expect(failure.message).not.toContain('cheap'); // values never echoed
  });

  it('rejects the whole response when a row belongs to another city', async () => {
    const failure = await failureOf(run(await serve(json(200, [hotel, { ...hotel, hotelId: 'x9', city: 'mumbai' }]))));
    expect(failure.type).toBe(SupplierErrorType.InvalidResponse);
    expect(failure.nonRetryable).toBe(true);
    expect(failure.message).toBe('Supplier response row 1 belongs to a different city');
  });

  it.each([500, 502, 503, 504, 429, 408])('HTTP %i → retryable SupplierTransientHttpError', async (status) => {
    const failure = await failureOf(run(await serve(json(status, {}))));
    expect(failure.type).toBe(SupplierErrorType.TransientHttp);
    expect(failure.nonRetryable).toBe(false);
    expect(failure.details).toEqual([{ httpStatus: status }]);
  });

  it('simulated supplier failure (fail=1 → 503) is retryable', async () => {
    const app = createApp({
      log: silentLog,
      search: noSearch,
      supplierUrls: { 'Supplier A': 'http://127.0.0.1:1', 'Supplier B': 'http://127.0.0.1:1' },
      checks: { redis: async () => 'PONG', temporal: async () => ({}) },
    });
    const failure = await failureOf(run(await serve(app), { simulateFailure: true }));
    expect(failure.type).toBe(SupplierErrorType.TransientHttp);
    expect(failure.nonRetryable).toBe(false);
  });

  it('connection refused → retryable SupplierNetworkError', async () => {
    const failure = await failureOf(run(await closedPortUrl()));
    expect(failure.type).toBe(SupplierErrorType.Network);
    expect(failure.nonRetryable).toBe(false);
    expect(failure.message).toContain('ECONNREFUSED');
  });

  it('slow supplier → retryable SupplierTimeout within the bounded timeout', async () => {
    const url = await serve((_req, res) => {
      setTimeout(() => json(200, [])(_req, res), 2_000);
    });
    const startedAt = Date.now();
    const failure = await failureOf(run(url, {}, { timeoutMs: 150 }));
    expect(failure.type).toBe(SupplierErrorType.Timeout);
    expect(failure.nonRetryable).toBe(false);
    expect(Date.now() - startedAt).toBeLessThan(1_500);
  });

  it('activity cancellation aborts the in-flight request and propagates CancelledFailure', async () => {
    const url = await serve(() => undefined); // never responds
    const env = mockEnv();
    const pending = run(url, {}, { env, timeoutMs: 5_000 });
    setTimeout(() => env.cancel(), 50);
    await expect(pending).rejects.toBeInstanceOf(CancelledFailure);
  });
});

describe('supplier activity options', () => {
  const { startToCloseTimeout, scheduleToCloseTimeout, retry } = SUPPLIER_ACTIVITY_OPTIONS;

  it('allows at most three attempts and declares permanent failure types non-retryable', () => {
    expect(retry.maximumAttempts).toBe(3);
    expect(retry.nonRetryableErrorTypes).toEqual([SupplierErrorType.PermanentHttp, SupplierErrorType.InvalidResponse]);
  });

  it('bounds the total supplier budget well inside the 30 s workflow deadline', () => {
    const backoff = retry.initialInterval + Math.min(retry.initialInterval * retry.backoffCoefficient, retry.maximumInterval);
    const uncapped = retry.maximumAttempts * startToCloseTimeout + backoff;
    const effective = Math.min(uncapped, scheduleToCloseTimeout);
    expect(startToCloseTimeout).toBeGreaterThan(3_000); // per-attempt > HTTP timeout
    expect(effective).toBe(15_000);
    expect(effective).toBeLessThanOrEqual(WORKFLOW_EXECUTION_TIMEOUT_MS / 2); // suppliers run in parallel; half left for Redis
  });
});
