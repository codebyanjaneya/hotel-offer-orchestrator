import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/api/app';
import { listen, silentLog, type Running, noSearch } from './helpers';

let api: Running;

beforeAll(async () => {
  const app = createApp({
    log: silentLog,
    search: noSearch,
    supplierUrls: { 'Supplier A': 'http://127.0.0.1:1/unused', 'Supplier B': 'http://127.0.0.1:1/unused' },
    checks: { redis: async () => 'PONG', temporal: async () => ({}) },
  });
  api = await listen(app);
});
afterAll(() => api.close());

const get = async (path: string) => {
  const res = await fetch(`${api.url}${path}`);
  return { status: res.status, body: (await res.json()) as unknown, headers: res.headers };
};
const names = (body: unknown) => (body as { name: string }[]).map((h) => h.name);

describe('GET /supplierA/hotels and /supplierB/hotels', () => {
  it('Supplier A delhi returns its five fixture rows with the full supplier shape', async () => {
    const { status, body } = await get('/supplierA/hotels?city=delhi');
    expect(status).toBe(200);
    expect(body).toHaveLength(5);
    expect((body as object[])[0]).toEqual({ hotelId: 'a1', name: 'Holtin', price: 6000, city: 'delhi', commissionPct: 10 });
    expect(names(body)).toEqual(['Holtin', 'Radison', 'Taj Palace', 'The Oberoi', 'Lemon Tree']);
  });

  it('Supplier B delhi returns its six fixture rows', async () => {
    const { status, body } = await get('/supplierB/hotels?city=delhi');
    expect(status).toBe(200);
    expect(names(body)).toEqual(['Holtin', 'Radison', 'Taj Palace', '  the  OBEROI ', 'ITC Maurya', 'Ibis']);
    expect((body as object[])[0]).toEqual({ hotelId: 'b1', name: 'Holtin', price: 5340, city: 'delhi', commissionPct: 20 });
  });

  it('preserves overlapping hotel names across suppliers and supplier-exclusive hotels', async () => {
    const a = names((await get('/supplierA/hotels?city=delhi')).body).map((n) => n.trim().replace(/\s+/g, ' ').toLowerCase());
    const b = names((await get('/supplierB/hotels?city=delhi')).body).map((n) => n.trim().replace(/\s+/g, ' ').toLowerCase());
    expect(a.filter((n) => b.includes(n))).toEqual(['holtin', 'radison', 'taj palace', 'the oberoi']);
    expect(a.filter((n) => !b.includes(n))).toEqual(['lemon tree']);
    expect(b.filter((n) => !a.includes(n))).toEqual(['itc maurya', 'ibis']);
  });

  it('returns mumbai results for both suppliers', async () => {
    expect(names((await get('/supplierA/hotels?city=mumbai')).body)).toEqual(['Trident', 'Sea Princess']);
    expect(names((await get('/supplierB/hotels?city=mumbai')).body)).toEqual(['Trident', 'Novotel']);
  });

  it('matches cities case-insensitively with normalised whitespace', async () => {
    const normal = await get('/supplierA/hotels?city=delhi');
    const messy = await get('/supplierA/hotels?city=%20%20DeLHi%20');
    expect(messy.status).toBe(200);
    expect(messy.body).toEqual(normal.body);
  });

  it('returns 200 [] for an unknown city', async () => {
    for (const path of ['/supplierA/hotels?city=atlantis', '/supplierB/hotels?city=new%20york']) {
      const { status, body } = await get(path);
      expect(status).toBe(200);
      expect(body).toEqual([]);
    }
  });

  it.each([
    ['missing city', '/supplierA/hotels'],
    ['empty city', '/supplierA/hotels?city='],
    ['blank city', '/supplierB/hotels?city=%20%20'],
    ['digits', '/supplierA/hotels?city=delhi1'],
    ['symbols', '/supplierB/hotels?city=del%3Bhi'],
    ['repeated city param', '/supplierA/hotels?city=delhi&city=mumbai'],
    ['too long', `/supplierA/hotels?city=${'a'.repeat(65)}`],
    ['invalid fail flag', '/supplierA/hotels?city=delhi&fail=yes'],
  ])('returns 400 for %s', async (_label, path) => {
    const { status, body } = await get(path);
    expect(status).toBe(400);
    expect(body).toMatchObject({ error: 'Invalid query parameters' });
    expect(JSON.stringify(body)).not.toContain('del;hi'); // input values are not echoed
  });

  it('simulates a failure with fail=1 (HTTP 503) for that request only', async () => {
    const failed = await get('/supplierA/hotels?city=delhi&fail=1');
    expect(failed.status).toBe(503);
    expect(failed.body).toEqual({ error: 'Supplier A unavailable (simulated failure)' });

    const next = await get('/supplierA/hotels?city=delhi');
    expect(next.status).toBe(200);
    expect(next.body).toHaveLength(5);
  });

  it('keeps simulated failures request-scoped under concurrency and across suppliers', async () => {
    const results = await Promise.all([
      get('/supplierA/hotels?city=delhi&fail=1'),
      get('/supplierA/hotels?city=delhi'),
      get('/supplierB/hotels?city=delhi'),
      get('/supplierB/hotels?city=delhi&fail=1'),
      get('/supplierA/hotels?city=delhi&fail=0'),
    ]);
    expect(results.map((r) => r.status)).toEqual([503, 200, 200, 503, 200]);
  });

  it('echoes a well-formed x-request-id and generates one otherwise', async () => {
    const echoed = await fetch(`${api.url}/supplierA/hotels?city=delhi`, { headers: { 'x-request-id': 'req-123' } });
    expect(echoed.headers.get('x-request-id')).toBe('req-123');
    const generated = await fetch(`${api.url}/supplierA/hotels?city=delhi`, { headers: { 'x-request-id': 'bad id!' } });
    expect(generated.headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/);
  });
});
