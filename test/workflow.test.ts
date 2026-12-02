// TEMPORAL TESTING SDK: the real hotelOffersWorkflow runs on a local Temporal dev server
// (TestWorkflowEnvironment.createLocal) and a real Worker, with MOCKED activities (no HTTP, no Redis).
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { ActivityFailure, ApplicationFailure, CancelledFailure, TimeoutFailure, WorkflowFailedError } from '@temporalio/client';
import { Context } from '@temporalio/activity';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { bundleWorkflowCode, DefaultLogger, Runtime, Worker, type WorkflowBundleWithSourceMap } from '@temporalio/worker';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FetchSupplierHotelsInput } from '../src/activities/suppliers';
import type { StoreAndQueryInput } from '../src/activities/redis';
import { classifySearchError } from '../src/api/hotels';
import { supplierAHotels, supplierBHotels } from '../src/fixtures';
import type { HotelOffer, HotelSearchInput, HotelSearchResult, SupplierResult } from '../src/types';
import type { hotelOffersWorkflow } from '../src/workflows';

let env: TestWorkflowEnvironment;
let workflowBundle: WorkflowBundleWithSourceMap;

beforeAll(async () => {
  Runtime.install({ logger: new DefaultLogger('ERROR') });
  env = await TestWorkflowEnvironment.createLocal();
  workflowBundle = await bundleWorkflowCode({ workflowsPath: path.join(__dirname, '../src/workflows.ts'), logger: new DefaultLogger('ERROR') });
}, 180_000);
afterAll(async () => {
  await env?.teardown();
});

interface Activities {
  fetchSupplierHotels: (input: FetchSupplierHotelsInput) => Promise<SupplierResult>;
  storeAndQuery: (input: StoreAndQueryInput) => Promise<HotelOffer[]>;
}

const fixtureFetch = async ({ supplier, city }: FetchSupplierHotelsInput): Promise<SupplierResult> => ({
  supplier,
  hotels: (supplier === 'Supplier A' ? supplierAHotels : supplierBHotels).filter((h) => h.city === city),
});
const echoStore = async ({ offers }: StoreAndQueryInput) => offers;
/** Rejects only when the activity is cancelled (e.g. worker shutdown); otherwise never settles. */
const hang = () =>
  new Promise<never>((_, reject) => Context.current().cancellationSignal.addEventListener('abort', () => reject(new CancelledFailure('cancelled'))));

async function runWorkflow(
  activities: Partial<Activities>,
  input: HotelSearchInput,
  opts: { workflowExecutionTimeout?: number; whileRunning?: (workflowId: string) => Promise<void> } = {},
): Promise<{ result: HotelSearchResult; workflowId: string }> {
  const taskQueue = `test-${randomUUID()}`;
  const workflowId = `hotels-${input.city}-${randomUUID()}`;
  const worker = await Worker.create({
    connection: env.nativeConnection,
    taskQueue,
    workflowBundle,
    activities: { fetchSupplierHotels: fixtureFetch, storeAndQuery: echoStore, ...activities },
  });
  const result = await worker.runUntil(async () => {
    const handle = await env.client.workflow.start<typeof hotelOffersWorkflow>('hotelOffersWorkflow', {
      taskQueue,
      workflowId,
      args: [input],
      workflowExecutionTimeout: opts.workflowExecutionTimeout ?? 30_000,
    });
    await opts.whileRunning?.(workflowId);
    return handle.result();
  });
  return { result, workflowId };
}

const failureOf = async (promise: Promise<unknown>): Promise<WorkflowFailedError> => {
  const err = await promise.then(
    () => {
      throw new Error('expected the workflow to fail');
    },
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(WorkflowFailedError);
  return err as WorkflowFailedError;
};

const DELHI_MERGED: HotelOffer[] = [
  { name: 'Ibis', price: 3500, supplier: 'Supplier B', commissionPct: 6 },
  { name: 'Lemon Tree', price: 4200, supplier: 'Supplier A', commissionPct: 8 },
  { name: 'Holtin', price: 5340, supplier: 'Supplier B', commissionPct: 20 },
  { name: 'Radison', price: 5900, supplier: 'Supplier A', commissionPct: 13 },
  { name: 'Taj Palace', price: 7500, supplier: 'Supplier A', commissionPct: 12 },
  { name: 'The Oberoi', price: 9500, supplier: 'Supplier A', commissionPct: 11 },
  { name: 'ITC Maurya', price: 11000, supplier: 'Supplier B', commissionPct: 16 },
];

describe('hotelOffersWorkflow', () => {
  it('merges both suppliers and stores the complete list under a workflow-scoped key with the bounds', async () => {
    const stored: StoreAndQueryInput[] = [];
    const { result, workflowId } = await runWorkflow(
      {
        storeAndQuery: async (input) => {
          stored.push(input);
          return input.offers.slice(2, 4); // stand-in for the Redis-filtered subset
        },
      },
      { city: 'delhi', minPrice: 5000, maxPrice: 6000 },
    );
    // full deduplicated list (cheapest wins, A wins ties, normalised names, winner commission, exclusives)
    expect(stored).toEqual([{ key: `hotels:delhi:${workflowId}`, offers: DELHI_MERGED, minPrice: 5000, maxPrice: 6000 }]);
    // the workflow returns exactly what the Redis activity returned
    expect(result).toEqual({ offers: DELHI_MERGED.slice(2, 4), failedSuppliers: [] });
  }, 30_000);

  it('runs both supplier activities concurrently (each waits for the other to start)', async () => {
    let started = 0;
    let release!: () => void;
    const bothStarted = new Promise<void>((resolve) => (release = resolve));
    const { result } = await runWorkflow(
      {
        fetchSupplierHotels: async (input) => {
          if (++started === 2) release();
          const timer = new Promise((_, reject) => setTimeout(() => reject(ApplicationFailure.nonRetryable('not concurrent', 'NotConcurrent')), 3_000));
          await Promise.race([bothStarted, timer]);
          return fixtureFetch(input);
        },
      },
      { city: 'mumbai' },
    );
    expect(started).toBe(2);
    expect(result.failedSuppliers).toEqual([]);
    expect(result.offers.map((o) => o.name)).toEqual(['Sea Princess', 'Novotel', 'Trident']);
  }, 30_000);

  it('maps simulateFailure to request-scoped per-supplier flags', async () => {
    const seen: FetchSupplierHotelsInput[] = [];
    const record = async (input: FetchSupplierHotelsInput) => {
      seen.push(input);
      return fixtureFetch(input);
    };
    await runWorkflow({ fetchSupplierHotels: record }, { city: 'delhi', simulateFailure: 'B' });
    expect(seen.sort((a, b) => a.supplier.localeCompare(b.supplier)).map((s) => [s.supplier, s.simulateFailure])).toEqual([
      ['Supplier A', false],
      ['Supplier B', true],
    ]);
  }, 30_000);

  it('continues with one supplier when the other fails (partial) and stores only the successful offers', async () => {
    const stored: StoreAndQueryInput[] = [];
    const { result } = await runWorkflow(
      {
        fetchSupplierHotels: async (input) => {
          if (input.supplier === 'Supplier A') throw ApplicationFailure.nonRetryable('bad payload', 'SupplierInvalidResponse');
          return fixtureFetch(input);
        },
        storeAndQuery: async (input) => {
          stored.push(input);
          return input.offers;
        },
      },
      { city: 'delhi' },
    );
    expect(result.failedSuppliers).toEqual(['Supplier A']);
    expect(stored[0]?.offers.every((o) => o.supplier === 'Supplier B')).toBe(true);
    expect(result.offers.map((o) => o.name)).toEqual(['Ibis', 'Holtin', 'Radison', 'Taj Palace', 'the OBEROI', 'ITC Maurya']);
  }, 30_000);

  it('one supplier failing and the other returning [] is a partial success with [], not AllSuppliersFailed', async () => {
    const { result } = await runWorkflow(
      {
        fetchSupplierHotels: async (input) => {
          if (input.supplier === 'Supplier B') throw ApplicationFailure.nonRetryable('down', 'SupplierPermanentHttpError');
          return { supplier: input.supplier, hotels: [] };
        },
      },
      { city: 'atlantis' },
    );
    expect(result).toEqual({ offers: [], failedSuppliers: ['Supplier B'] });
  }, 30_000);

  it('retries a transient supplier failure under the production policy and succeeds', async () => {
    const attempts: number[] = [];
    const { result } = await runWorkflow(
      {
        fetchSupplierHotels: async (input) => {
          if (input.supplier === 'Supplier A') {
            const { attempt } = Context.current().info;
            attempts.push(attempt);
            if (attempt < 3) throw ApplicationFailure.retryable('HTTP 503', 'SupplierTransientHttpError');
          }
          return fixtureFetch(input);
        },
      },
      { city: 'delhi' },
    );
    expect(attempts).toEqual([1, 2, 3]);
    expect(result.failedSuppliers).toEqual([]);
  }, 30_000);

  it('fails with the AllSuppliersFailed domain error (→ 502) when both suppliers fail, without touching Redis', async () => {
    let storeCalls = 0;
    const err = await failureOf(
      runWorkflow(
        {
          fetchSupplierHotels: async () => {
            throw ApplicationFailure.nonRetryable('HTTP 400', 'SupplierPermanentHttpError');
          },
          storeAndQuery: async (input) => {
            storeCalls++;
            return input.offers;
          },
        },
        { city: 'delhi', simulateFailure: 'both' },
      ),
    );
    expect(err.cause).toBeInstanceOf(ApplicationFailure);
    expect((err.cause as ApplicationFailure).type).toBe('AllSuppliersFailed');
    expect(storeCalls).toBe(0);
    expect(classifySearchError(err).status).toBe(502);
  }, 30_000);

  it('surfaces a Redis activity failure as an infrastructure failure (→ 503), not a supplier failure', async () => {
    const err = await failureOf(
      runWorkflow(
        {
          storeAndQuery: async () => {
            throw ApplicationFailure.nonRetryable('Redis command #1 failed', 'RedisCommandError');
          },
        },
        { city: 'delhi' },
      ),
    );
    expect(err.cause).toBeInstanceOf(ActivityFailure);
    expect(((err.cause as ActivityFailure).cause as ApplicationFailure).type).toBe('RedisCommandError');
    expect(classifySearchError(err)).toMatchObject({ status: 503, reason: 'workflow_failed' });
  }, 30_000);

  it('times out at the workflow execution deadline (→ 503)', async () => {
    const err = await failureOf(runWorkflow({ fetchSupplierHotels: hang }, { city: 'delhi' }, { workflowExecutionTimeout: 1_500 }));
    expect(err.cause).toBeInstanceOf(TimeoutFailure);
    expect(classifySearchError(err)).toMatchObject({ status: 503, reason: 'workflow_timeout' });
  }, 30_000);

  it('treats cancellation as cancellation (→ 503), not as a supplier failure', async () => {
    let storeCalls = 0;
    const err = await failureOf(
      runWorkflow(
        {
          fetchSupplierHotels: hang,
          storeAndQuery: async (input) => {
            storeCalls++;
            return input.offers;
          },
        },
        { city: 'delhi' },
        {
          whileRunning: async (workflowId) => {
            await new Promise((r) => setTimeout(r, 500));
            await env.client.workflow.getHandle(workflowId).cancel();
          },
        },
      ),
    );
    expect(err.cause).toBeInstanceOf(CancelledFailure);
    expect(storeCalls).toBe(0);
    expect(classifySearchError(err).status).toBe(503);
  }, 30_000);

  it('both suppliers succeeding with [] stores an empty list and returns [] with no failed suppliers', async () => {
    const stored: StoreAndQueryInput[] = [];
    const { result } = await runWorkflow(
      {
        storeAndQuery: async (input) => {
          stored.push(input);
          return [];
        },
      },
      { city: 'atlantis' },
    );
    expect(stored[0]?.offers).toEqual([]);
    expect(result).toEqual({ offers: [], failedSuppliers: [] });
  }, 30_000);
});
