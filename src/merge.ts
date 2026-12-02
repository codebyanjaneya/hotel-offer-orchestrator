// Pure, deterministic offer comparison. No I/O: runs inside the Temporal workflow sandbox.
import type { HotelOffer, SupplierResult } from './types';

const collapseWhitespace = (name: string): string => name.trim().replace(/\s+/g, ' ');

/** Dedup key: case-insensitive, whitespace-normalised hotel name. */
export const normalizeName = (name: string): string => collapseWhitespace(name).toLowerCase();

// Code-unit comparison (not localeCompare) so ordering is locale-independent.
const compareStrings = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** True when `candidate` should replace `current`: cheaper wins; equal price → supplier name order (Supplier A first). */
const beats = (candidate: HotelOffer, current: HotelOffer): boolean =>
  candidate.price < current.price ||
  (candidate.price === current.price && compareStrings(candidate.supplier, current.supplier) < 0);

/** Response order: price ascending, then name (code-unit order). */
export const compareOffers = (a: HotelOffer, b: HotelOffer): number => a.price - b.price || compareStrings(a.name, b.name);

/**
 * Deduplicates hotels across suppliers by normalised name and keeps the cheapest offer.
 * Commission never influences selection; the winner's commission is preserved.
 * Hotels offered by a single supplier are included. Output is sorted by price, then name.
 */
export function mergeOffers(results: readonly SupplierResult[]): HotelOffer[] {
  const best = new Map<string, HotelOffer>();

  for (const { supplier, hotels } of results) {
    for (const hotel of hotels) {
      const offer: HotelOffer = {
        name: collapseWhitespace(hotel.name),
        price: hotel.price,
        supplier,
        commissionPct: hotel.commissionPct,
      };
      const key = normalizeName(hotel.name);
      const current = best.get(key);
      if (current === undefined || beats(offer, current)) best.set(key, offer);
    }
  }

  return [...best.values()].sort(compareOffers);
}
