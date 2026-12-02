// GET /api/hotels — validates input, runs the hotel search (Temporal workflow) and maps outcomes to HTTP.
import { ApplicationFailure, TimeoutFailure, WorkflowFailedError } from '@temporalio/client';
import { Router } from 'express';
import type { Logger } from 'pino';
import { z } from 'zod';
import { WorkflowErrorType } from '../activity-options';
import { CitySchema, describeIssues } from '../schemas';
import type { HotelSearchInput, HotelSearchResult } from '../types';

/** Runs one hotel search; the implementation starts a uniquely-identified Temporal workflow. */
export type HotelSearch = (input: HotelSearchInput, requestId: string) => Promise<HotelSearchResult>;

// Plain non-negative decimals only: rejects '', '-1', 'NaN', 'Infinity', '1e3', ' 5', '0x10'.
const PriceParam = z
  .string()
  .regex(/^(0|[1-9]\d*)(\.\d+)?$/, 'must be a non-negative number')
  .transform(Number)
  .pipe(z.number().max(100_000_000, 'must be at most 100000000'));

export const HotelSearchQuerySchema = z
  .strictObject({
    city: CitySchema,
    minPrice: PriceParam.optional(),
    maxPrice: PriceParam.optional(),
    simulateFailure: z.enum(['A', 'B', 'both']).optional(),
  })
  .refine((q) => q.minPrice === undefined || q.maxPrice === undefined || q.minPrice <= q.maxPrice, {
    message: 'minPrice must be less than or equal to maxPrice',
    path: ['minPrice'],
  });

/** Maps a search failure to an HTTP status and a safe public message (no internals or stack traces). */
export function classifySearchError(err: unknown): { status: number; error: string; reason: string } {
  if (err instanceof WorkflowFailedError) {
    const cause = err.cause;
    if (cause instanceof ApplicationFailure && cause.type === WorkflowErrorType.AllSuppliersFailed) {
      return { status: 502, error: 'All suppliers failed', reason: 'all_suppliers_failed' };
    }
    if (cause instanceof TimeoutFailure) {
      return { status: 503, error: 'Hotel search timed out', reason: 'workflow_timeout' };
    }
    return { status: 503, error: 'Hotel search is temporarily unavailable', reason: 'workflow_failed' };
  }
  return { status: 503, error: 'Hotel search is temporarily unavailable', reason: 'orchestration_unavailable' };
}

export function hotelsRouter({ log, search }: { log: Logger; search: HotelSearch }): Router {
  const router = Router();
  router.get('/api/hotels', async (req, res) => {
    const requestId = res.locals.requestId as string;
    const parsed = HotelSearchQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid query parameters', details: describeIssues(parsed.error) });
      return;
    }
    const input: HotelSearchInput = parsed.data;

    try {
      const { offers, failedSuppliers } = await search(input, requestId);
      if (failedSuppliers.length > 0) res.setHeader('X-Partial-Results', `${failedSuppliers.join(', ')} failed`);
      log.info({ requestId, city: input.city, returned: offers.length, failedSuppliers }, 'hotel search succeeded');
      res.json(offers);
    } catch (err) {
      const { status, error, reason } = classifySearchError(err);
      const cause = err instanceof WorkflowFailedError ? err.cause : undefined;
      log.warn(
        { requestId, city: input.city, httpStatus: status, reason, error: err instanceof Error ? err.message : String(err), cause: cause?.message },
        'hotel search failed',
      );
      res.status(status).json({ error });
    }
  });
  return router;
}
