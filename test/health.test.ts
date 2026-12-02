import { afterEach, describe, expect, it } from 'vitest';
import { createApp, type AppDeps } from '../src/api/app';
import { closedPortUrl, listen, silentLog, type Running, noSearch } from './helpers';

const servers: Running[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

const ok = async () => 'PONG';
const never = () => new Promise<never>(() => undefined);

/** Real mock-supplier server, so supplier probes make genuine HTTP calls. */
async function supplierServer(): Promise<string> {
  const running = await listen(createApp({ log: silentLog, search: noSearch, supplierUrls: { 'Supplier A': '', 'Supplier B': '' }, checks: { redis: ok, temporal: ok } }));
  servers.push(running);
  return running.url;
}

async function health(overrides: Partial<AppDeps> & { supplierBase?: string; supplierBBase?: string }) {
  const base = overrides.supplierBase ?? (await supplierServer());
  const app = createApp({
    log: silentLog,
    search: noSearch,
    supplierUrls: { 'Supplier A': `${base}/supplierA/hotels`, 'Supplier B': `${overrides.supplierBBase ?? base}/supplierB/hotels` },
    checks: overrides.checks ?? { redis: ok, temporal: ok },
    healthTimeoutMs: overrides.healthTimeoutMs ?? 300,
  });
  const running = await listen(app);
  servers.push(running);
  const res = await fetch(`${running.url}/health`);
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

describe('GET /health', () => {
  it('reports every dependency healthy → 200 ok', async () => {
    const { status, body } = await health({});
    expect(status).toBe(200);
    expect(body).toMatchObject({
      status: 'ok',
      suppliers: { supplierA: { ok: true }, supplierB: { ok: true } },
      redis: { ok: true },
      temporal: { ok: true },
    });
    expect(body.redis).toEqual({ ok: true, latencyMs: expect.any(Number) });
  });

  it('reports an unreachable supplier as down with its classification → 503 degraded', async () => {
    const { status, body } = await health({ supplierBBase: await closedPortUrl() });
    expect(status).toBe(503);
    expect(body).toMatchObject({
      status: 'degraded',
      suppliers: { supplierA: { ok: true }, supplierB: { ok: false, error: 'SupplierNetworkError' } },
    });
  });

  it('reports Redis failure → 503', async () => {
    const { status, body } = await health({ checks: { redis: async () => Promise.reject(new Error('ECONNREFUSED')), temporal: ok } });
    expect(status).toBe(503);
    expect(body).toMatchObject({ status: 'degraded', redis: { ok: false, error: 'unavailable' }, temporal: { ok: true } });
  });

  it('bounds a hanging Temporal check by the health timeout → 503', async () => {
    const startedAt = Date.now();
    const { status, body } = await health({ checks: { redis: ok, temporal: never }, healthTimeoutMs: 200 });
    expect(status).toBe(503);
    expect(body).toMatchObject({ temporal: { ok: false, error: 'timeout' }, redis: { ok: true } });
    expect(Date.now() - startedAt).toBeLessThan(1_500);
  });

  it('runs checks concurrently (total ≈ one timeout, not the sum)', async () => {
    const startedAt = Date.now();
    await health({ checks: { redis: never, temporal: never }, supplierBase: await closedPortUrl(), healthTimeoutMs: 400 });
    expect(Date.now() - startedAt).toBeLessThan(1_200);
  });

  it('is unaffected by request-scoped simulated supplier failures', async () => {
    const base = await supplierServer();
    expect((await fetch(`${base}/supplierA/hotels?city=delhi&fail=1`)).status).toBe(503);
    const { status, body } = await health({ supplierBase: base });
    expect(status).toBe(200);
    expect(body).toMatchObject({ suppliers: { supplierA: { ok: true }, supplierB: { ok: true } } });
  });

  it('exposes a dependency-free liveness endpoint', async () => {
    const running = await listen(createApp({ log: silentLog, search: noSearch, supplierUrls: { 'Supplier A': '', 'Supplier B': '' }, checks: { redis: never, temporal: never } }));
    servers.push(running);
    const res = await fetch(`${running.url}/health/live`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok' });
  });
});
