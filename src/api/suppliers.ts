// Mock supplier HTTP APIs backed by static fixtures. Failure simulation is per request (?fail=1); no shared state.
import { Router } from 'express';
import type { Logger } from 'pino';
import { supplierAHotels, supplierBHotels } from '../fixtures';
import { SupplierQuerySchema, describeIssues, normalizeCity } from '../schemas';
import type { SupplierHotel, SupplierName } from '../types';

const SUPPLIERS: readonly { path: string; supplier: SupplierName; hotels: readonly SupplierHotel[] }[] = [
  { path: '/supplierA/hotels', supplier: 'Supplier A', hotels: supplierAHotels },
  { path: '/supplierB/hotels', supplier: 'Supplier B', hotels: supplierBHotels },
];

export function supplierRouter(log: Logger): Router {
  const router = Router();
  for (const { path, supplier, hotels } of SUPPLIERS) {
    router.get(path, (req, res) => {
      const parsed = SupplierQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid query parameters', details: describeIssues(parsed.error) });
        return;
      }
      const { city, fail } = parsed.data;
      if (fail === '1') {
        log.warn({ requestId: res.locals.requestId, supplier, city }, 'simulated supplier failure');
        res.status(503).json({ error: `${supplier} unavailable (simulated failure)` });
        return;
      }
      res.json(hotels.filter((hotel) => normalizeCity(hotel.city) === city));
    });
  }
  return router;
}
