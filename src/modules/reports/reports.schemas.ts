import { z } from 'zod';
import { addDays, daysBetween, isIsoDate } from '../inventory/domain/dates.js';
import { MAX_REPORT_DAYS } from './domain/report-rules.js';

const isoDate = z.string().refine(isIsoDate, 'must be a date YYYY-MM-DD');

const bounded = (q: { from: string; to: string }, ctx: z.RefinementCtx): void => {
  if (q.from > q.to)
    ctx.addIssue({ code: 'custom', message: 'from must not be after to', path: ['to'] });
  else if (daysBetween(q.from, q.to) + 1 > MAX_REPORT_DAYS)
    ctx.addIssue({
      code: 'custom',
      message: `the period must not exceed ${MAX_REPORT_DAYS} days (latest allowed to: ${addDays(q.from, MAX_REPORT_DAYS - 1)})`,
      path: ['to'],
    });
};

export const periodQuerySchema = z.object({ from: isoDate, to: isoDate }).superRefine(bounded);

export const moversQuerySchema = z
  .object({
    from: isoDate,
    to: isoDate,
    limit: z.coerce.number().int().min(1).max(50).default(10),
  })
  .superRefine(bounded);

export const weeklyQuerySchema = z.object({ weekOf: isoDate.optional() });

export const CSV_KINDS = [
  'summary',
  'stock',
  'stock-value',
  'sales',
  'movers',
  'waste',
  'margin',
  'weekly',
] as const;
export type CsvKind = (typeof CSV_KINDS)[number];

export const csvQuerySchema = z
  .object({
    kind: z.enum(CSV_KINDS),
    from: isoDate.optional(),
    to: isoDate.optional(),
    weekOf: isoDate.optional(),
  })
  .superRefine((q, ctx) => {
    if (q.kind === 'stock' || q.kind === 'stock-value' || q.kind === 'weekly') return;
    if (q.from === undefined || q.to === undefined) {
      ctx.addIssue({
        code: 'custom',
        message: 'from and to are required for this export',
        path: ['from'],
      });
      return;
    }
    bounded({ from: q.from, to: q.to }, ctx);
  });
