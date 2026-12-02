// Activity timeouts, retry policy and failure types. Workflow-safe (no I/O, type-only imports).
import type { ActivityOptions } from '@temporalio/workflow';

export const WORKFLOW_EXECUTION_TIMEOUT_MS = 30_000;
export const SUPPLIER_HTTP_TIMEOUT_MS = 3_000;

/** ApplicationFailure `type` values raised by supplier activities. */
export const SupplierErrorType = {
  Timeout: 'SupplierTimeout', // retryable
  Network: 'SupplierNetworkError', // retryable
  TransientHttp: 'SupplierTransientHttpError', // retryable: 408, 429, 500, 502, 503, 504
  PermanentHttp: 'SupplierPermanentHttpError', // non-retryable: other non-2xx
  InvalidResponse: 'SupplierInvalidResponse', // non-retryable: malformed JSON / not an array
} as const;

/**
 * Worst case per supplier: 3 attempts × 5 s + backoff (0.5 s + 1 s) = 16.5 s, capped at 15 s by
 * scheduleToCloseTimeout. Suppliers run in parallel, leaving ≥ 15 s of the 30 s workflow budget.
 */
export const SUPPLIER_ACTIVITY_OPTIONS = {
  startToCloseTimeout: 5_000,
  scheduleToCloseTimeout: 15_000,
  retry: {
    initialInterval: 500,
    backoffCoefficient: 2,
    maximumInterval: 2_000,
    maximumAttempts: 3,
    nonRetryableErrorTypes: [SupplierErrorType.PermanentHttp, SupplierErrorType.InvalidResponse],
  },
} satisfies ActivityOptions;

/** ApplicationFailure `type` values raised by the Redis activity. */
export const RedisErrorType = {
  Unavailable: 'RedisUnavailable', // retryable: connection/timeout/transaction aborted
  CommandFailed: 'RedisCommandError', // non-retryable: a command inside MULTI/EXEC returned an error
  InvalidData: 'RedisInvalidData', // non-retryable: stored member is not a valid offer
} as const;

/** Domain failure thrown by hotelOffersWorkflow when no supplier succeeded (→ HTTP 502). */
export const WorkflowErrorType = {
  AllSuppliersFailed: 'AllSuppliersFailed',
} as const;

export const OFFER_TTL_SECONDS = 3_600;

/**
 * Worst case: 3 × 3 s + backoff (0.2 s + 0.4 s) = 9.6 s ≤ 10 s scheduleToClose.
 * Total: suppliers ≤ 15 s (parallel) + Redis ≤ 10 s = 25 s < 30 s workflow deadline.
 */
export const REDIS_ACTIVITY_OPTIONS = {
  startToCloseTimeout: 3_000,
  scheduleToCloseTimeout: 10_000,
  retry: {
    initialInterval: 200,
    backoffCoefficient: 2,
    maximumInterval: 1_000,
    maximumAttempts: 3,
    nonRetryableErrorTypes: [RedisErrorType.CommandFailed, RedisErrorType.InvalidData],
  },
} satisfies ActivityOptions;
