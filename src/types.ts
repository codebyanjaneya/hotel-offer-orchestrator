// Shared domain types. Type-only module: safe to import from workflow code.

export type SupplierName = 'Supplier A' | 'Supplier B';

/** Raw hotel record as returned by a supplier API. */
export interface SupplierHotel {
  hotelId: string;
  name: string;
  price: number;
  city: string;
  commissionPct: number;
}

/** Final offer in the exact assignment response shape. */
export interface HotelOffer {
  name: string;
  price: number;
  supplier: SupplierName;
  commissionPct: number;
}

export interface SupplierResult {
  supplier: SupplierName;
  hotels: readonly SupplierHotel[];
}

/** Request-scoped failure simulation for the hotel search. */
export type SimulateFailure = 'A' | 'B' | 'both';

/** hotelOffersWorkflow input (validated and normalised by the API). */
export interface HotelSearchInput {
  city: string;
  minPrice?: number;
  maxPrice?: number;
  simulateFailure?: SimulateFailure;
}

/** hotelOffersWorkflow result. `failedSuppliers` non-empty ⇒ partial result. */
export interface HotelSearchResult {
  offers: HotelOffer[];
  failedSuppliers: SupplierName[];
}
