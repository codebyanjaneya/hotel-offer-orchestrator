import { ApplicationFailure, Context } from '@temporalio/activity';
import type { Logger } from 'pino';
import { SUPPLIER_HTTP_TIMEOUT_MS, SupplierErrorType } from '../activity-options';
import { SupplierHotelSchema, normalizeCity } from '../schemas';
import type { SupplierHotel, SupplierName, SupplierResult } from '../types';

const RETRYABLE_HTTP_STATUS = new Set([408, 429, 500, 502, 503, 504]);

export interface SupplierRequest {
  url: string;
  city: string;
  simulateFailure?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal; // e.g. activity cancellation
  requestId?: string;
}

export interface SupplierResponse {
  hotels: SupplierHotel[];
  httpStatus: number;
}

const networkReason = (err: unknown): string => {
  const cause = err instanceof Error ? (err.cause as { code?: string } | undefined) : undefined;
  return cause?.code ?? (err instanceof Error ? err.message : 'unknown error');
};

/**
 * One HTTP call to a supplier, with a bounded timeout and classified failures.
 * Throws ApplicationFailure (retryable or not), or the caller's abort reason on cancellation.
 */
export async function requestSupplierHotels(req: SupplierRequest): Promise<SupplierResponse> {
  const timeoutMs = req.timeoutMs ?? SUPPLIER_HTTP_TIMEOUT_MS;
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = req.signal ? AbortSignal.any([timeout, req.signal]) : timeout;
  const city = normalizeCity(req.city);

  const url = new URL(req.url);
  url.searchParams.set('city', city);
  if (req.simulateFailure) url.searchParams.set('fail', '1');

  const transportFailure = (err: unknown): unknown => {
    if (req.signal?.aborted) return req.signal.reason ?? err; // cancellation: propagate unchanged
    if (timeout.aborted) {
      return ApplicationFailure.retryable(`Supplier request timed out after ${timeoutMs} ms`, SupplierErrorType.Timeout);
    }
    return ApplicationFailure.retryable(`Supplier request failed: ${networkReason(err)}`, SupplierErrorType.Network);
  };

  let res: Response;
  try {
    res = await fetch(url, {
      signal,
      headers: { accept: 'application/json', ...(req.requestId ? { 'x-request-id': req.requestId } : {}) },
    });
  } catch (err) {
    throw transportFailure(err);
  }

  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    const message = `Supplier responded with HTTP ${res.status}`;
    throw RETRYABLE_HTTP_STATUS.has(res.status)
      ? ApplicationFailure.retryable(message, SupplierErrorType.TransientHttp, { httpStatus: res.status })
      : ApplicationFailure.nonRetryable(message, SupplierErrorType.PermanentHttp, { httpStatus: res.status });
  }

  let text: string;
  try {
    text = await res.text();
  } catch (err) {
    throw transportFailure(err);
  }

  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw ApplicationFailure.nonRetryable('Supplier returned malformed JSON', SupplierErrorType.InvalidResponse);
  }
  if (!Array.isArray(body)) {
    throw ApplicationFailure.nonRetryable('Supplier response is not an array', SupplierErrorType.InvalidResponse);
  }

  // Strict: one bad row invalidates the whole response (never reported as a partial or empty success).
  const hotels: SupplierHotel[] = [];
  for (const [index, item] of body.entries()) {
    const parsed = SupplierHotelSchema.safeParse(item);
    if (!parsed.success) {
      const fields = [...new Set(parsed.error.issues.map((i) => i.path.join('.') || '(row)'))].join(', ');
      throw ApplicationFailure.nonRetryable(
        `Supplier response row ${index} is invalid (${fields})`,
        SupplierErrorType.InvalidResponse,
      );
    }
    if (normalizeCity(parsed.data.city) !== city) {
      throw ApplicationFailure.nonRetryable(
        `Supplier response row ${index} belongs to a different city`,
        SupplierErrorType.InvalidResponse,
      );
    }
    hotels.push(parsed.data);
  }
  return { hotels, httpStatus: res.status };
}

export interface FetchSupplierHotelsInput {
  supplier: SupplierName;
  city: string;
  simulateFailure: boolean;
}

export interface SupplierActivityDeps {
  urls: Record<SupplierName, string>;
  log: Logger;
  timeoutMs?: number;
}

export function createSupplierActivities({ urls, log, timeoutMs }: SupplierActivityDeps) {
  return {
    /** Fetches one supplier's hotels for a city; result keeps the supplier identity. */
    async fetchSupplierHotels(input: FetchSupplierHotelsInput): Promise<SupplierResult> {
      const ctx = Context.current();
      const { attempt, activityId, workflowExecution } = ctx.info;
      // Correlation id: the workflow id (activities may also run standalone in SDK 1.27, hence the fallback).
      const requestId = workflowExecution?.workflowId ?? activityId;
      const fields = {
        requestId,
        activityId,
        attempt,
        supplier: input.supplier,
        city: input.city,
        simulateFailure: input.simulateFailure,
      };
      const startedAt = performance.now();
      const durationMs = () => Math.round(performance.now() - startedAt);

      try {
        const result = await requestSupplierHotels({
          url: urls[input.supplier],
          city: input.city,
          simulateFailure: input.simulateFailure,
          timeoutMs,
          signal: ctx.cancellationSignal,
          requestId,
        });
        log.info(
          { ...fields, httpStatus: result.httpStatus, hotels: result.hotels.length, durationMs: durationMs() },
          'supplier fetch succeeded',
        );
        return { supplier: input.supplier, hotels: result.hotels };
      } catch (err) {
        const failure = err instanceof ApplicationFailure ? err : undefined;
        log.warn(
          {
            ...fields,
            durationMs: durationMs(),
            classification: failure?.type ?? 'Cancelled',
            retryable: failure ? !failure.nonRetryable : false,
            httpStatus: (failure?.details?.[0] as { httpStatus?: number } | undefined)?.httpStatus,
            error: err instanceof Error ? err.message : String(err),
          },
          'supplier fetch failed',
        );
        throw err;
      }
    },
  };
}

export type SupplierActivities = ReturnType<typeof createSupplierActivities>;
