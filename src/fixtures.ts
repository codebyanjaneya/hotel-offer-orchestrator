// Deterministic static supplier data. Served by the mock supplier endpoints (Phase 2).
//
// Delhi expected merge (price ascending):
//   Ibis 3500 B(6) · Lemon Tree 4200 A(8) · Holtin 5340 B(20) · Radison 5900 A(13)
//   · Taj Palace 7500 A(12, equal-price tie) · The Oberoi 9500 A(11, name normalisation) · ITC Maurya 11000 B(16)
// Delhi 5000–6000 → exactly the assignment example: Holtin 5340 B(20), Radison 5900 A(13).
import type { SupplierHotel } from './types';

export const supplierAHotels: readonly SupplierHotel[] = [
  { hotelId: 'a1', name: 'Holtin', price: 6000, city: 'delhi', commissionPct: 10 },
  { hotelId: 'a2', name: 'Radison', price: 5900, city: 'delhi', commissionPct: 13 },
  { hotelId: 'a3', name: 'Taj Palace', price: 7500, city: 'delhi', commissionPct: 12 },
  { hotelId: 'a4', name: 'The Oberoi', price: 9500, city: 'delhi', commissionPct: 11 },
  { hotelId: 'a5', name: 'Lemon Tree', price: 4200, city: 'delhi', commissionPct: 8 },
  { hotelId: 'a6', name: 'Trident', price: 8000, city: 'mumbai', commissionPct: 10 },
  { hotelId: 'a7', name: 'Sea Princess', price: 5200, city: 'mumbai', commissionPct: 9 },
];

export const supplierBHotels: readonly SupplierHotel[] = [
  { hotelId: 'b1', name: 'Holtin', price: 5340, city: 'delhi', commissionPct: 20 },
  { hotelId: 'b2', name: 'Radison', price: 6200, city: 'delhi', commissionPct: 18 },
  { hotelId: 'b3', name: 'Taj Palace', price: 7500, city: 'delhi', commissionPct: 15 },
  { hotelId: 'b4', name: '  the  OBEROI ', price: 9800, city: 'delhi', commissionPct: 14 },
  { hotelId: 'b5', name: 'ITC Maurya', price: 11000, city: 'delhi', commissionPct: 16 },
  { hotelId: 'b6', name: 'Ibis', price: 3500, city: 'delhi', commissionPct: 6 },
  { hotelId: 'b7', name: 'Trident', price: 7800, city: 'mumbai', commissionPct: 12 },
  { hotelId: 'b8', name: 'Novotel', price: 6900, city: 'mumbai', commissionPct: 11 },
];
