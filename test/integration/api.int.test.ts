// INFRASTRUCTURE INTEGRATION: real HTTP against the running docker compose stack
// (API → Temporal → worker → supplier HTTP → Redis). API_URL defaults to http://localhost:3000.
// Run: docker compose up -d --wait && npm run test:integration
import { describe, expect, it } from 'vitest';

const API = process.env.API_URL ?? 'http://localhost:3000';
const get = async (path: string) => {
  const res = await fetch(`${API}${path}`);
  return { status: res.status, partial: res.headers.get('x-partial-results'), body: (await res.json()) as unknown };
};

const DELHI = [
  { name: 'Ibis', price: 3500, supplier: 'Supplier B', commissionPct: 6 },
  { name: 'Lemon Tree', price: 4200, supplier: 'Supplier A', commissionPct: 8 },
  { name: 'Holtin', price: 5340, supplier: 'Supplier B', commissionPct: 20 },
  { name: 'Radison', price: 5900, supplier: 'Supplier A', commissionPct: 13 },
  { name: 'Taj Palace', price: 7500, supplier: 'Supplier A', commissionPct: 12 },
  { name: 'The Oberoi', price: 9500, supplier: 'Supplier A', commissionPct: 11 },
  { name: 'ITC Maurya', price: 11000, supplier: 'Supplier B', commissionPct: 16 },
];
const ASSIGNMENT_EXAMPLE = [
  { name: 'Holtin', price: 5340, supplier: 'Supplier B', commissionPct: 20 },
  { name: 'Radison', price: 5900, supplier: 'Supplier A', commissionPct: 13 },
];

describe('GET /api/hotels (real stack)', () => {
  it('delhi: full deduplicated list, cheapest offers, ties to Supplier A, exact fields', async () => {
    const res = await get('/api/hotels?city=delhi');
    expect(res.status).toBe(200);
    expect(res.partial).toBeNull();
    expect(res.body).toEqual(DELHI);
  });

  it('assignment example: delhi 5000–6000', async () => {
    const res = await get('/api/hotels?city=delhi&minPrice=5000&maxPrice=6000');
    expect(res.status).toBe(200);
    expect(res.body).toEqual(ASSIGNMENT_EXAMPLE);
  });

  it('mumbai and an unknown city', async () => {
    expect((await get('/api/hotels?city=mumbai')).body).toEqual([
      { name: 'Sea Princess', price: 5200, supplier: 'Supplier A', commissionPct: 9 },
      { name: 'Novotel', price: 6900, supplier: 'Supplier B', commissionPct: 11 },
      { name: 'Trident', price: 7800, supplier: 'Supplier B', commissionPct: 12 },
    ]);
    const unknown = await get('/api/hotels?city=atlantis');
    expect(unknown.status).toBe(200);
    expect(unknown.body).toEqual([]);
  });

  it('minimum-only and maximum-only filtering', async () => {
    expect((await get('/api/hotels?city=delhi&minPrice=9500')).body).toEqual(DELHI.slice(5));
    expect((await get('/api/hotels?city=delhi&maxPrice=4200')).body).toEqual(DELHI.slice(0, 2));
  });

  it('invalid input → 400', async () => {
    for (const q of ['', '?city=delhi&minPrice=-5', '?city=delhi&minPrice=abc', '?city=delhi&minPrice=6000&maxPrice=5000', '?city=delhi&simulateFailure=C']) {
      expect((await get(`/api/hotels${q}`)).status).toBe(400);
    }
  });

  it('Supplier A failure → 200 partial (Supplier B offers only), then a normal request is complete', async () => {
    const failed = await get('/api/hotels?city=delhi&simulateFailure=A');
    expect(failed.status).toBe(200);
    expect(failed.partial).toBe('Supplier A failed');
    expect((failed.body as { supplier: string }[]).every((o) => o.supplier === 'Supplier B')).toBe(true);
    expect((failed.body as unknown[]).length).toBe(6);

    const next = await get('/api/hotels?city=delhi');
    expect(next.partial).toBeNull();
    expect(next.body).toEqual(DELHI);
  });

  it('Supplier B failure → 200 partial (Supplier A offers only)', async () => {
    const res = await get('/api/hotels?city=delhi&minPrice=5000&maxPrice=6000&simulateFailure=B');
    expect(res.status).toBe(200);
    expect(res.partial).toBe('Supplier B failed');
    expect(res.body).toEqual([
      { name: 'Radison', price: 5900, supplier: 'Supplier A', commissionPct: 13 },
      { name: 'Holtin', price: 6000, supplier: 'Supplier A', commissionPct: 10 },
    ]);
  });

  it('both suppliers failing → 502, then recovery', async () => {
    const res = await get('/api/hotels?city=delhi&simulateFailure=both');
    expect(res.status).toBe(502);
    expect(res.body).toEqual({ error: 'All suppliers failed' });
    expect((await get('/api/hotels?city=delhi&minPrice=5000&maxPrice=6000')).body).toEqual(ASSIGNMENT_EXAMPLE);
  });

  it('empty vs failed suppliers: [] from both → 200 []; one failed + one [] → 200 [] partial; both failed → 502', async () => {
    const bothEmpty = await get('/api/hotels?city=atlantis');
    expect([bothEmpty.status, bothEmpty.partial, bothEmpty.body]).toEqual([200, null, []]);
    const oneFailedOneEmpty = await get('/api/hotels?city=atlantis&simulateFailure=A');
    expect([oneFailedOneEmpty.status, oneFailedOneEmpty.partial, oneFailedOneEmpty.body]).toEqual([200, 'Supplier A failed', []]);
    const bothFailed = await get('/api/hotels?city=atlantis&simulateFailure=both');
    expect([bothFailed.status, bothFailed.body]).toEqual([502, { error: 'All suppliers failed' }]);
  }, 15_000); // two requests wait for 3 supplier attempts each (~1.5 s)

  it('concurrent requests (same city, different ranges, partial and complete) stay isolated', async () => {
    const [full, example, high, partialA] = await Promise.all([
      get('/api/hotels?city=delhi'),
      get('/api/hotels?city=delhi&minPrice=5000&maxPrice=6000'),
      get('/api/hotels?city=delhi&minPrice=9000'),
      get('/api/hotels?city=delhi&simulateFailure=A'),
    ]);
    expect(full.body).toEqual(DELHI);
    expect(full.partial).toBeNull();
    expect(example.body).toEqual(ASSIGNMENT_EXAMPLE);
    expect(high.body).toEqual(DELHI.slice(5));
    expect(partialA.partial).toBe('Supplier A failed');
    expect((partialA.body as { supplier: string }[]).every((o) => o.supplier === 'Supplier B')).toBe(true);
  });

  it('GET /health reports all dependencies healthy', async () => {
    const res = await get('/health');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'ok', suppliers: { supplierA: { ok: true }, supplierB: { ok: true } }, redis: { ok: true }, temporal: { ok: true } });
  });
});
