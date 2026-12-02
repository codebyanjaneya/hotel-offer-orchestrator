import { randomUUID } from 'node:crypto';
import express, { type ErrorRequestHandler, type Express, type RequestHandler } from 'express';
import type { Logger } from 'pino';
import { ApplicationFailure } from '@temporalio/activity';
import { requestSupplierHotels } from '../activities/suppliers';
import type { SupplierName } from '../types';
import { hotelsRouter, type HotelSearch } from './hotels';
import { supplierRouter } from './suppliers';

export interface AppDeps {
  log: Logger;
  supplierUrls: Record<SupplierName, string>;
  /** Infrastructure probes; each should reject when the dependency is unavailable. */
  checks: { redis: () => Promise<unknown>; temporal: () => Promise<unknown> };
  /** Hotel search (Temporal workflow in production; a stub in unit tests). */
  search: HotelSearch;
  healthTimeoutMs?: number;
}

interface CheckResult {
  ok: boolean;
  latencyMs: number;
  error?: string;
}

const REQUEST_ID = /^[\w.:-]{1,128}$/;
const HEALTH_PROBE_CITY = 'delhi';

/** Correlation id (incoming x-request-id if well-formed, else a UUID) + one structured log line per request. */
const requestContext =
  (log: Logger): RequestHandler =>
  (req, res, next) => {
    const incoming = req.get('x-request-id');
    const requestId = incoming && REQUEST_ID.test(incoming) ? incoming : randomUUID();
    res.locals.requestId = requestId;
    res.setHeader('x-request-id', requestId);
    const startedAt = performance.now();
    res.on('finish', () => {
      const level = req.path.startsWith('/health') ? 'debug' : 'info';
      log[level](
        { requestId, method: req.method, path: req.path, httpStatus: res.statusCode, durationMs: Math.round(performance.now() - startedAt) },
        'request completed',
      );
    });
    next();
  };

/** Runs a probe with a hard deadline; never throws. */
async function probe(run: (timeoutMs: number) => Promise<unknown>, timeoutMs: number): Promise<CheckResult> {
  const startedAt = performance.now();
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      run(timeoutMs),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), timeoutMs);
      }),
    ]);
    return { ok: true, latencyMs: Math.round(performance.now() - startedAt) };
  } catch (err) {
    const error = err instanceof ApplicationFailure ? (err.type ?? 'unavailable') : err instanceof Error && err.message === 'timeout' ? 'timeout' : 'unavailable';
    return { ok: false, latencyMs: Math.round(performance.now() - startedAt), error };
  } finally {
    clearTimeout(timer);
  }
}

export function createApp({ log, supplierUrls, checks, search, healthTimeoutMs = 2_000 }: AppDeps): Express {
  const app = express();
  app.disable('x-powered-by');
  app.use(requestContext(log));
  app.use(supplierRouter(log));
  app.use(hotelsRouter({ log, search }));

  // Liveness only (no dependency calls): used by the Compose healthcheck, so readiness never recurses through /health.
  app.get('/health/live', (_req, res) => {
    res.json({ status: 'ok' });
  });

  // Dependency health. Supplier probes never set fail=1, so simulated failures cannot affect it.
  app.get('/health', async (_req, res) => {
    const supplierProbe = (supplier: SupplierName) => (timeoutMs: number) =>
      requestSupplierHotels({ url: supplierUrls[supplier], city: HEALTH_PROBE_CITY, timeoutMs, requestId: res.locals.requestId as string });

    const [supplierA, supplierB, redis, temporal] = await Promise.all([
      probe(supplierProbe('Supplier A'), healthTimeoutMs),
      probe(supplierProbe('Supplier B'), healthTimeoutMs),
      probe(checks.redis, healthTimeoutMs),
      probe(checks.temporal, healthTimeoutMs),
    ]);
    const ok = supplierA.ok && supplierB.ok && redis.ok && temporal.ok;
    if (!ok) log.warn({ requestId: res.locals.requestId, supplierA, supplierB, redis, temporal }, 'health degraded');
    res.status(ok ? 200 : 503).json({ status: ok ? 'ok' : 'degraded', suppliers: { supplierA, supplierB }, redis, temporal });
  });

  // Last resort: JSON body, no stack traces (e.g. malformed URI encoding).
  const errorHandler: ErrorRequestHandler = (err: unknown, _req, res, _next) => {
    const status = (err as { status?: number }).status ?? 500;
    log.error({ requestId: res.locals.requestId, httpStatus: status, error: err instanceof Error ? err.message : String(err) }, 'unhandled request error');
    res.status(status >= 400 && status < 600 ? status : 500).json({ error: status < 500 ? 'Bad request' : 'Internal server error' });
  };
  app.use(errorHandler);

  return app;
}
