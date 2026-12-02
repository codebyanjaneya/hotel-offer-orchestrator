// Workflow definitions. Must stay deterministic: no I/O, timers or randomness outside Temporal APIs.
import { ActivityFailure, ApplicationFailure, isCancellation, log, proxyActivities, workflowInfo } from '@temporalio/workflow';
import type { RedisActivities } from './activities/redis';
import type { SupplierActivities } from './activities/suppliers';
import { REDIS_ACTIVITY_OPTIONS, SUPPLIER_ACTIVITY_OPTIONS, WorkflowErrorType } from './activity-options';
import { mergeOffers } from './merge';
import type { HotelSearchInput, HotelSearchResult, SimulateFailure, SupplierName, SupplierResult } from './types';

const { fetchSupplierHotels } = proxyActivities<SupplierActivities>(SUPPLIER_ACTIVITY_OPTIONS);
const { storeAndQuery } = proxyActivities<RedisActivities>(REDIS_ACTIVITY_OPTIONS);

const SUPPLIERS: readonly { name: SupplierName; flag: SimulateFailure }[] = [
  { name: 'Supplier A', flag: 'A' },
  { name: 'Supplier B', flag: 'B' },
];

const failureType = (err: unknown): string => {
  const cause = err instanceof ActivityFailure ? err.cause : err;
  return cause instanceof ApplicationFailure ? (cause.type ?? 'ApplicationFailure') : (cause as Error | undefined)?.name ?? 'unknown';
};

/**
 * Hotel search: fetch both suppliers concurrently, merge (cheapest wins, Supplier A wins ties),
 * store the full list in a request-scoped Redis sorted set and return the Redis-filtered offers.
 */
export async function hotelOffersWorkflow(input: HotelSearchInput): Promise<HotelSearchResult> {
  const settled = await Promise.allSettled(
    SUPPLIERS.map(({ name, flag }) =>
      fetchSupplierHotels({
        supplier: name,
        city: input.city,
        simulateFailure: input.simulateFailure === flag || input.simulateFailure === 'both',
      }),
    ),
  );

  const results: SupplierResult[] = [];
  const failedSuppliers: SupplierName[] = [];
  for (const [index, outcome] of settled.entries()) {
    const supplier = SUPPLIERS[index]!.name;
    if (outcome.status === 'fulfilled') {
      results.push(outcome.value);
    } else if (isCancellation(outcome.reason)) {
      throw outcome.reason; // cancellation is not a supplier failure
    } else {
      failedSuppliers.push(supplier);
      log.warn('supplier failed', { supplier, failure: failureType(outcome.reason) });
    }
  }

  if (results.length === 0) {
    throw ApplicationFailure.nonRetryable('All suppliers failed', WorkflowErrorType.AllSuppliersFailed, { failedSuppliers });
  }

  const merged = mergeOffers(results);
  const offers = await storeAndQuery({
    key: `hotels:${input.city}:${workflowInfo().workflowId}`,
    offers: merged,
    minPrice: input.minPrice,
    maxPrice: input.maxPrice,
  });

  log.info('hotel search completed', { city: input.city, merged: merged.length, returned: offers.length, failedSuppliers });
  return { offers, failedSuppliers };
}
