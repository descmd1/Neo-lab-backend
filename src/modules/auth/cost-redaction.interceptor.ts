import {
  Injectable,
  type CallHandler,
  type ExecutionContext,
  type NestInterceptor,
} from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { map, type Observable } from 'rxjs';
import { can } from './rbac/permissions.js';

/**
 * Property names that carry what an attendant must never see: cost, margin, stock value and count
 * variance value (decision D-012). Handlers should not put these in a response for roles without
 * `cost.view`; this interceptor is the safety net that guarantees it even if one forgets.
 * A new cost-bearing response field MUST be added here (a test lists them).
 */
export const COST_FIELD_NAMES: ReadonlySet<string> = new Set([
  'costMinor',
  'lossValueMinor',
  'lossUnvaluedBase',
  'costedFromLaterDelivery',
  'unitCostMinor',
  'costPerBaseUnitMinor',
  'totalCostMinor',
  'marginMinor',
  'marginPercent',
  'stockValueMinor',
  'varianceValueMinor',
  'spoilageValueMinor',
  'wasteValueMinor',
  'defaultCostMinor',
  // sync API (PWA contract)
  'costPerBaseMinor',
  'costPerUnitMinor',
  'lastCostPerBaseMinor',
  'expectedCostPerUnitMinor',
  'valueMinor',
  'costMinor',
  'costOfSalesMinor',
  'grossProfitMinor',
  'marginPct',
  // costing reports: cost of goods sold, gross margin and how much of the sales value is costed.
  // Reports need `report.view`, which an Attendant lacks, so these never reach an Attendant today; they are listed
  // so that a future route (or a write response) that carries them cannot leak them.
  'costOfGoodsSoldMinor',
  'grossMarginMinor',
  'grossMarginBps',
  'costedSalesMinor',
  'costedSalesCount',
  'uncostedSalesMinor',
  'uncostedSalesCount',
  'coverageBps',
  'costedFromLaterDeliveryCount',
  'unvaluedProductCount',
  'unvaluedQtyBase',
]);

const MAX_DEPTH = 32;

/** Returns a copy of `value` without any cost field, at any depth. Dates and primitives pass. */
export function stripCostFields(value: unknown, depth = 0): unknown {
  if (depth > MAX_DEPTH) return value;
  // binary bodies (product photos) are data, not an object to walk
  if (value instanceof Uint8Array) return value;
  if (Array.isArray(value)) return value.map((v) => stripCostFields(v, depth + 1));
  if (value !== null && typeof value === 'object' && !(value instanceof Date)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (!COST_FIELD_NAMES.has(k)) out[k] = stripCostFields(v, depth + 1);
    }
    return out;
  }
  return value;
}

@Injectable()
export class CostRedactionInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const request = context.switchToHttp().getRequest<FastifyRequest>();
    const role = request.auth?.role;
    if (role === undefined || can(role, 'cost.view')) return next.handle();
    return next.handle().pipe(map((body: unknown) => stripCostFields(body)));
  }
}
