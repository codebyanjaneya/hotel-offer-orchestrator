import { describe, expect, it } from 'vitest';
import { mergeOffers, normalizeName } from '../src/merge';
import { supplierAHotels, supplierBHotels } from '../src/fixtures';
import type { SupplierHotel, SupplierResult } from '../src/types';

const hotel = (name: string, price: number, commissionPct: number, hotelId = name): SupplierHotel => ({
  hotelId,
  name,
  price,
  city: 'delhi',
  commissionPct,
});
const A = (...hotels: SupplierHotel[]): SupplierResult => ({ supplier: 'Supplier A', hotels });
const B = (...hotels: SupplierHotel[]): SupplierResult => ({ supplier: 'Supplier B', hotels });

describe('normalizeName', () => {
  it('lower-cases, trims and collapses internal whitespace', () => {
    expect(normalizeName('  The \t Oberoi\n ')).toBe('the oberoi');
    expect(normalizeName('HOLTIN')).toBe(normalizeName('holtin'));
  });
});

describe('mergeOffers', () => {
  it('returns [] when no supplier has hotels', () => {
    expect(mergeOffers([])).toEqual([]);
    expect(mergeOffers([A(), B()])).toEqual([]);
  });

  it('selects the cheapest offer across suppliers in either direction', () => {
    expect(mergeOffers([A(hotel('Holtin', 6000, 10)), B(hotel('Holtin', 5340, 20))])).toEqual([
      { name: 'Holtin', price: 5340, supplier: 'Supplier B', commissionPct: 20 },
    ]);
    expect(mergeOffers([A(hotel('Radison', 5900, 13)), B(hotel('Radison', 6200, 18))])).toEqual([
      { name: 'Radison', price: 5900, supplier: 'Supplier A', commissionPct: 13 },
    ]);
  });

  it('never uses commission to choose: the cheaper offer wins even with a lower commission', () => {
    const [winner] = mergeOffers([A(hotel('X', 100, 50)), B(hotel('X', 99, 1))]);
    expect(winner).toEqual({ name: 'X', price: 99, supplier: 'Supplier B', commissionPct: 1 });
  });

  it('breaks equal-price ties in favour of Supplier A regardless of input order', () => {
    const expected = [{ name: 'Taj', price: 7500, supplier: 'Supplier A', commissionPct: 12 }];
    expect(mergeOffers([A(hotel('Taj', 7500, 12)), B(hotel('Taj', 7500, 15))])).toEqual(expected);
    expect(mergeOffers([B(hotel('Taj', 7500, 15)), A(hotel('Taj', 7500, 12))])).toEqual(expected);
  });

  it('deduplicates names case-insensitively with normalised whitespace', () => {
    const result = mergeOffers([A(hotel('The Oberoi', 9500, 11)), B(hotel('  the  OBEROI ', 9800, 14))]);
    expect(result).toEqual([{ name: 'The Oberoi', price: 9500, supplier: 'Supplier A', commissionPct: 11 }]);
  });

  it("keeps the winner's own name, with whitespace collapsed but case preserved", () => {
    const result = mergeOffers([A(hotel('The Oberoi', 9800, 11)), B(hotel('  the  OBEROI ', 9500, 14))]);
    expect(result).toEqual([{ name: 'the OBEROI', price: 9500, supplier: 'Supplier B', commissionPct: 14 }]);
  });

  it('includes hotels offered by only one supplier', () => {
    const result = mergeOffers([A(hotel('Only A', 100, 5)), B(hotel('Only B', 200, 6))]);
    expect(result.map((o) => [o.name, o.supplier])).toEqual([
      ['Only A', 'Supplier A'],
      ['Only B', 'Supplier B'],
    ]);
  });

  it('works when one supplier returned nothing (partial results)', () => {
    expect(mergeOffers([B(hotel('Ibis', 3500, 6))])).toEqual([
      { name: 'Ibis', price: 3500, supplier: 'Supplier B', commissionPct: 6 },
    ]);
  });

  it('sorts by price ascending, then by name for equal prices', () => {
    const result = mergeOffers([A(hotel('Zeta', 100, 1), hotel('Alpha', 100, 1)), B(hotel('Mid', 50, 1))]);
    expect(result.map((o) => o.name)).toEqual(['Mid', 'Alpha', 'Zeta']);
  });

  it('keeps the first offer when the same supplier lists a hotel twice at the same price', () => {
    const result = mergeOffers([A(hotel('Dup', 100, 7, 'a1'), hotel('dup', 100, 9, 'a2'))]);
    expect(result).toEqual([{ name: 'Dup', price: 100, supplier: 'Supplier A', commissionPct: 7 }]);
  });

  it('returns exactly the assignment response fields', () => {
    const [offer] = mergeOffers([A(hotel('Holtin', 6000, 10))]);
    expect(Object.keys(offer ?? {}).sort()).toEqual(['commissionPct', 'name', 'price', 'supplier']);
  });

  it('does not mutate its input', () => {
    const input = [A(hotel(' Holtin ', 6000, 10)), B(hotel('holtin', 5340, 20))];
    const snapshot = structuredClone(input);
    mergeOffers(input);
    expect(input).toEqual(snapshot);
  });
});

describe('supplier fixtures', () => {
  const forCity = (hotels: readonly SupplierHotel[], city: string) => hotels.filter((h) => h.city === city);
  const merged = (city: string) =>
    mergeOffers([
      { supplier: 'Supplier A', hotels: forCity(supplierAHotels, city) },
      { supplier: 'Supplier B', hotels: forCity(supplierBHotels, city) },
    ]);

  it('uses unique hotel ids', () => {
    const ids = [...supplierAHotels, ...supplierBHotels].map((h) => h.hotelId);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('produces the full deterministic delhi result', () => {
    expect(merged('delhi')).toEqual([
      { name: 'Ibis', price: 3500, supplier: 'Supplier B', commissionPct: 6 },
      { name: 'Lemon Tree', price: 4200, supplier: 'Supplier A', commissionPct: 8 },
      { name: 'Holtin', price: 5340, supplier: 'Supplier B', commissionPct: 20 },
      { name: 'Radison', price: 5900, supplier: 'Supplier A', commissionPct: 13 },
      { name: 'Taj Palace', price: 7500, supplier: 'Supplier A', commissionPct: 12 },
      { name: 'The Oberoi', price: 9500, supplier: 'Supplier A', commissionPct: 11 },
      { name: 'ITC Maurya', price: 11000, supplier: 'Supplier B', commissionPct: 16 },
    ]);
  });

  it('reproduces the assignment example for delhi 5000–6000 (fixture sanity check only; production filters in Redis)', () => {
    expect(merged('delhi').filter((o) => o.price >= 5000 && o.price <= 6000)).toEqual([
      { name: 'Holtin', price: 5340, supplier: 'Supplier B', commissionPct: 20 },
      { name: 'Radison', price: 5900, supplier: 'Supplier A', commissionPct: 13 },
    ]);
  });

  it('supports a second city with overlap and exclusives', () => {
    expect(merged('mumbai')).toEqual([
      { name: 'Sea Princess', price: 5200, supplier: 'Supplier A', commissionPct: 9 },
      { name: 'Novotel', price: 6900, supplier: 'Supplier B', commissionPct: 11 },
      { name: 'Trident', price: 7800, supplier: 'Supplier B', commissionPct: 12 },
    ]);
  });

  it('returns no hotels for an unknown city', () => {
    expect(merged('atlantis')).toEqual([]);
  });
});
