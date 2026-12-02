// Zod schemas for trust boundaries: HTTP query input and supplier response payloads.
import { z } from 'zod';

/** Trim, collapse internal whitespace, lower-case. "  New   DELHI " → "new delhi". */
export const normalizeCity = (city: string): string => city.trim().replace(/\s+/g, ' ').toLowerCase();

export const CitySchema = z
  .string()
  .transform(normalizeCity)
  .pipe(
    z
      .string()
      .min(1, 'city is required')
      .max(64, 'city must be at most 64 characters')
      .regex(/^[a-z]+(?:[ -][a-z]+)*$/, 'city may contain only letters, single spaces or hyphens'),
  );

export const SupplierQuerySchema = z.object({
  city: CitySchema,
  fail: z.enum(['0', '1']).optional(), // request-scoped failure simulation
});

/** One hotel row as a supplier must return it. Unknown extra fields are stripped. */
export const SupplierHotelSchema = z.object({
  hotelId: z.string().min(1).max(64),
  name: z
    .string()
    .max(200)
    .refine((name) => name.trim().length > 0, 'name must not be blank'),
  price: z.number().positive().max(100_000_000),
  city: z.string().min(1).max(64),
  commissionPct: z.number().min(0).max(100),
});

/** Field-level issues without echoing input values. */
export const describeIssues = (error: z.ZodError): { path: string; message: string }[] =>
  error.issues.map((issue) => ({ path: issue.path.join('.') || '(root)', message: issue.message }));
