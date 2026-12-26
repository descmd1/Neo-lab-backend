import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { Readable } from 'node:stream';
import { CLOCK, type Clock } from '../../platform/clock.js';
import { Database, type Tx } from '../../platform/database/database.js';
import { ApiException } from '../../platform/http/errors.js';
import { AuditService } from '../auth/audit.service.js';
import type { AuthContext } from '../auth/auth-context.js';
import { isLowStock } from '../inventory/domain/alert-conditions.js';
import { addDays, localDate } from '../inventory/domain/dates.js';
import { quantityString } from '../inventory/domain/decimal.js';
import { InventoryService, type StockPositions } from '../inventory/inventory.service.js';
import { formatPercent } from '../inventory/domain/money.js';
import {
  lossFigures,
  marginFigures,
  stockValueLines,
  type PeriodSpec,
} from './domain/costing-report.js';
import { CSV_BOM, csvLine, raw, type CsvCell } from './domain/csv.js';
import {
  formatMinor,
  lastCompletedWeek,
  rankSlowMovers,
  rankTopSellers,
  weekContaining,
  type ProductFigureRow,
} from './domain/report-rules.js';
import type { CsvKind } from './reports.schemas.js';
import {
  type MarginReport,
  type MoversReport,
  type ProductFigureView,
  type ReorderItem,
  type ReportSummary,
  type SalesReport,
  type StockValueReport,
  type WasteGroup,
  type WasteReport,
  type WeeklySummary,
} from './reports.types.js';

interface Period {
  timezone: string;
  currency: string;
  exponent: number;
  startAt: Date;
  endAt: Date;
}

interface CatalogueRow {
  id: string;
  name: string;
  archived: boolean;
  baseUnit: string;
}

/** Rows read from the database per round trip while streaming a large export. */
export const EXPORT_PAGE_SIZE = 1000;

/** Postgres numeric text -> shortest exact decimal string ("12.500000" -> "12.5"), no floats. */
export function trimDecimal(s: string): string {
  if (!s.includes('.')) return s === '-0' ? '0' : s;
  const t = s.replace(/0+$/, '').replace(/\.$/, '');
  return t === '-0' ? '0' : t;
}

function safeMinor(text: string): number {
  const n = Number(text);
  if (!Number.isSafeInteger(n)) throw new ApiException('internal_error');
  return n;
}

/**
 * The P0 reports (BE-19, BE-20, D-067). Period figures are aggregated by PostgreSQL from the
 * append-only `stock_event` log (the source of truth), always with the business id in the query as
 * well as under row-level security; quantities on hand come from the existing replay. Nothing here
 * writes to the stock log or the projection, and no figure needs a cost: stock value, cost of goods
 * sold, gross margin and the value of waste are withheld while D-005 is open.
 */
@Injectable()
export class ReportsService {
  constructor(
    private readonly db: Database,
    private readonly inventory: InventoryService,
    private readonly audit: AuditService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  // ------------------------------------------------------------------------------------------
  // building blocks
  // ------------------------------------------------------------------------------------------

  /**
   * The instants that bound a range of local days: from 00:00 of `from` up to, not including,
   * 00:00 of the day after `to`, in the business time zone (PostgreSQL resolves DST changes).
   */
  private async period(trx: Tx, businessId: string, from: string, to: string): Promise<Period> {
    const r = await sql<{
      tz: string;
      currency: string;
      exp: number;
      start_at: Date;
      end_at: Date;
    }>`
      select b.timezone as tz, trim(b.currency) as currency, c.minor_unit_exponent as exp,
             (${from}::date)::timestamp at time zone b.timezone as start_at,
             ((${to}::date + 1))::timestamp at time zone b.timezone as end_at
        from business b join currency c on c.code = b.currency
       where b.id = ${businessId}`.execute(trx);
    const row = r.rows[0];
    if (row === undefined) throw new ApiException('unauthenticated');
    return {
      timezone: row.tz,
      currency: row.currency,
      exponent: row.exp,
      startAt: row.start_at,
      endAt: row.end_at,
    };
  }

  private async catalogue(trx: Tx, businessId: string): Promise<Map<string, CatalogueRow>> {
    const r = await sql<{ id: string; name: string; archived: boolean; base_unit: string | null }>`
      select p.id, p.name, (p.archived_at is not null) as archived, u.label as base_unit
        from product p
        left join lateral (
          select label from unit
           where business_id = p.business_id and product_id = p.id and is_base
           order by active desc, created_at limit 1) u on true
       where p.business_id = ${businessId}`.execute(trx);
    return new Map(
      r.rows.map((x) => [
        x.id,
        { id: x.id, name: x.name, archived: x.archived, baseUnit: x.base_unit ?? '' },
      ]),
    );
  }

  private async salesReport(
    trx: Tx,
    businessId: string,
    from: string,
    to: string,
    p: Period,
  ): Promise<SalesReport> {
    // a sale counts unless a stored `sale_void` reverses it; events are unique per
    // (business, client id), so a re-sent event can never appear twice
    const r = await sql<{
      day: string;
      voided: boolean;
      n: number;
      minor: string;
    }>`
      select (e.occurred_at at time zone ${p.timezone})::date::text as day,
             exists (select 1 from stock_event v
                      where v.business_id = e.business_id and v.type = 'sale_void'
                        and v.reverses_event_id = e.id) as voided,
             count(*)::int as n,
             coalesce(sum((e.payload->>'totalMinor')::bigint), 0)::text as minor
        from stock_event e
       where e.business_id = ${businessId} and e.type = 'sale'
         and e.occurred_at >= ${p.startAt} and e.occurred_at < ${p.endAt}
       group by 1, 2
       order by 1`.execute(trx);
    const days = new Map<string, { salesMinor: number; salesCount: number }>();
    let salesMinor = 0;
    let salesCount = 0;
    let voidedSalesCount = 0;
    let voidedSalesMinor = 0;
    for (const row of r.rows) {
      const m = safeMinor(row.minor);
      if (row.voided) {
        voidedSalesCount += row.n;
        voidedSalesMinor += m;
        continue;
      }
      salesMinor += m;
      salesCount += row.n;
      const d = days.get(row.day) ?? { salesMinor: 0, salesCount: 0 };
      d.salesMinor += m;
      d.salesCount += row.n;
      days.set(row.day, d);
    }
    // every local day of the range appears, with zero when nothing was sold
    const daily: SalesReport['daily'] = [];
    for (let d = from; d <= to; d = addDays(d, 1)) {
      const x = days.get(d);
      daily.push({ date: d, salesMinor: x?.salesMinor ?? 0, salesCount: x?.salesCount ?? 0 });
    }
    return {
      from,
      to,
      timezone: p.timezone,
      currency: p.currency,
      salesMinor,
      salesCount,
      voidedSalesCount,
      voidedSalesMinor,
      daily,
      generatedAt: this.clock.now().toISOString(),
    };
  }

  /** Per product: sales value and quantity in the period, voided sales excluded. */
  private async figures(
    trx: Tx,
    businessId: string,
    p: Period,
    cat: Map<string, CatalogueRow>,
  ): Promise<Map<string, ProductFigureRow & { qtyText: string }>> {
    const r = await sql<{ product_id: string; minor: string; qty: string }>`
      select e.product_id,
             coalesce(sum((e.payload->>'totalMinor')::bigint), 0)::text as minor,
             coalesce(sum((e.payload->>'qtyBase')::numeric), 0)::text as qty
        from stock_event e
       where e.business_id = ${businessId} and e.type = 'sale'
         and e.occurred_at >= ${p.startAt} and e.occurred_at < ${p.endAt}
         and not exists (select 1 from stock_event v
                          where v.business_id = e.business_id and v.type = 'sale_void'
                            and v.reverses_event_id = e.id)
       group by e.product_id`.execute(trx);
    const out = new Map<string, ProductFigureRow & { qtyText: string }>();
    for (const x of r.rows) {
      const c = cat.get(x.product_id);
      out.set(x.product_id, {
        productId: x.product_id,
        name: c?.name ?? '',
        baseUnitName: c?.baseUnit ?? '',
        salesMinor: safeMinor(x.minor),
        qtyBase: Number(x.qty),
        qtyText: trimDecimal(x.qty),
      });
    }
    return out;
  }

  private view(
    rows: (ProductFigureRow & { qtyText: string })[],
    onHand?: (id: string) => string,
  ): ProductFigureView[] {
    return rows.map((r, i) => ({
      rank: i + 1,
      productId: r.productId,
      name: r.name,
      baseUnitName: r.baseUnitName,
      qtyBase: r.qtyText,
      salesMinor: r.salesMinor,
      ...(onHand === undefined ? {} : { onHandBase: onHand(r.productId) }),
    }));
  }

  private moversFrom(
    figs: Map<string, ProductFigureRow & { qtyText: string }>,
    pos: StockPositions | undefined,
    limit: number,
  ): { top: ProductFigureView[]; slow: ProductFigureView[] } {
    const top = rankTopSellers([...figs.values()], limit);
    let slow: ProductFigureView[] = [];
    if (pos !== undefined) {
      const rows = pos.products
        .filter((p) => p.deletedAt === undefined && pos.onHandBase(p.id) > 0)
        .map((p) => {
          const f = figs.get(p.id);
          return {
            productId: p.id,
            name: p.name,
            baseUnitName: p.units.find((u) => u.isBase)?.name ?? '',
            salesMinor: f?.salesMinor ?? 0,
            qtyBase: f?.qtyBase ?? 0,
            qtyText: f?.qtyText ?? '0',
          };
        });
      slow = this.view(
        rankSlowMovers(rows, limit) as (ProductFigureRow & { qtyText: string })[],
        (id) => quantityString(pos.onHandBase(id)),
      );
    }
    return {
      top: this.view(top as (ProductFigureRow & { qtyText: string })[]),
      slow,
    };
  }

  /**
   * Losses in the period by recorded reason, from the replayed log so that each can be valued at
   * its exact known cost (D-005): every spoilage, every negative adjustment, and every stock count
   * below what was expected. Positive adjustments and counts above expected are gains, not waste,
   * and are never given a value.
   */
  private wasteGroups(pos: StockPositions, period: PeriodSpec): WasteGroup[] {
    const byId = new Map(pos.products.map((x) => [x.id, x]));
    const groups = new Map<string, WasteGroup>();
    for (const f of lossFigures(pos.events, pos.state, period)) {
      const key = `${f.source}:${f.reason}`;
      const g = groups.get(key) ?? {
        source: f.source,
        reason: f.reason,
        eventCount: 0,
        valueMinor: 0,
        complete: true,
        products: [],
      };
      g.eventCount += f.eventCount;
      g.valueMinor += f.valueMinor;
      if (f.unvaluedQtyBase > 0) g.complete = false;
      const prod = byId.get(f.productId);
      g.products.push({
        productId: f.productId,
        name: prod?.name ?? '',
        baseUnitName: prod?.units.find((u) => u.isBase)?.name ?? '',
        qtyBase: quantityString(f.qtyBase),
        valueMinor: f.valueMinor,
        unvaluedQtyBase: quantityString(f.unvaluedQtyBase),
      });
      groups.set(key, g);
    }
    const out = [...groups.values()].sort(
      (a, b) => a.source.localeCompare(b.source) || a.reason.localeCompare(b.reason),
    );
    for (const g of out)
      g.products.sort(
        (a, b) => a.name.localeCompare(b.name, 'en') || a.productId.localeCompare(b.productId),
      );
    return out;
  }

  private spec(p: Period, from: string, to: string): PeriodSpec {
    return { from, to, timeZone: p.timezone };
  }

  private marginReport(pos: StockPositions, p: Period, from: string, to: string): MarginReport {
    return {
      from,
      to,
      timezone: p.timezone,
      currency: p.currency,
      ...marginFigures(pos.events, pos.state, this.spec(p, from, to)),
      generatedAt: this.clock.now().toISOString(),
    };
  }

  private stockValue(pos: StockPositions, currency: string): StockValueReport {
    const live = pos.products.filter((x) => x.deletedAt === undefined);
    const lines = new Map(
      stockValueLines(
        pos.state,
        live.map((x) => x.id),
      ).map((l) => [l.productId, l]),
    );
    const products = live
      .map((x) => {
        const l = lines.get(x.id);
        return {
          productId: x.id,
          name: x.name,
          baseUnitName: x.units.find((u) => u.isBase)?.name ?? '',
          onHandBase: quantityString(pos.onHandBase(x.id)),
          valueMinor: l?.valueMinor ?? 0,
          unvaluedQtyBase: quantityString(l?.unvaluedQtyBase ?? 0),
          shortBase: quantityString(l?.shortBase ?? 0),
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name, 'en') || a.productId.localeCompare(b.productId));
    const unvalued = products.filter((x) => x.unvaluedQtyBase !== '0').length;
    const short = products.filter((x) => x.shortBase !== '0').length;
    return {
      currency,
      asOf: this.clock.now().toISOString(),
      valueMinor: products.reduce((t, x) => t + x.valueMinor, 0),
      complete: unvalued === 0 && short === 0,
      unvaluedProductCount: unvalued,
      shortProductCount: short,
      products,
    };
  }

  private reorderItems(pos: StockPositions): ReorderItem[] {
    return pos.products
      .filter(
        (p) => p.deletedAt === undefined && isLowStock(pos.onHandBase(p.id), p.reorderLevelBase),
      )
      .map((p) => ({ p, qty: pos.onHandBase(p.id) }))
      .sort(
        (a, b) =>
          a.qty / a.p.reorderLevelBase - b.qty / b.p.reorderLevelBase ||
          a.p.name.localeCompare(b.p.name, 'en') ||
          a.p.id.localeCompare(b.p.id),
      )
      .map(({ p, qty }) => ({
        productId: p.id,
        name: p.name,
        baseUnitName: p.units.find((u) => u.isBase)?.name ?? '',
        onHandBase: quantityString(qty),
        reorderLevelBase: quantityString(p.reorderLevelBase),
      }));
  }

  // ------------------------------------------------------------------------------------------
  // reports
  // ------------------------------------------------------------------------------------------

  async sales(auth: AuthContext, from: string, to: string): Promise<SalesReport> {
    return this.db.withBusiness(auth.businessId, async (trx) => {
      const p = await this.period(trx, auth.businessId, from, to);
      return this.salesReport(trx, auth.businessId, from, to, p);
    });
  }

  async movers(auth: AuthContext, from: string, to: string, limit: number): Promise<MoversReport> {
    return this.db.withBusiness(auth.businessId, async (trx) => {
      const p = await this.period(trx, auth.businessId, from, to);
      const cat = await this.catalogue(trx, auth.businessId);
      const figs = await this.figures(trx, auth.businessId, p, cat);
      const pos = await this.inventory.stockPositions(trx, auth.businessId);
      const { top, slow } = this.moversFrom(figs, pos, limit);
      return {
        from,
        to,
        timezone: p.timezone,
        currency: p.currency,
        rankedBy: 'sales_value',
        topSellers: top,
        slowMovers: slow,
        generatedAt: this.clock.now().toISOString(),
      };
    });
  }

  async waste(auth: AuthContext, from: string, to: string): Promise<WasteReport> {
    return this.db.withBusiness(auth.businessId, async (trx) => {
      const p = await this.period(trx, auth.businessId, from, to);
      const pos = await this.inventory.stockPositions(trx, auth.businessId);
      const groups = this.wasteGroups(pos, this.spec(p, from, to));
      return {
        from,
        to,
        timezone: p.timezone,
        currency: p.currency,
        groups,
        valueMinor: groups.reduce((t, g) => t + g.valueMinor, 0),
        complete: groups.every((g) => g.complete),
        withheld: [],
        generatedAt: this.clock.now().toISOString(),
      };
    });
  }

  /** Week of `weekOf` (any local date in it), Monday to Sunday; default the last completed week. */
  async weekly(auth: AuthContext, weekOf?: string): Promise<WeeklySummary> {
    return this.db.withBusiness(auth.businessId, async (trx) => {
      const tz = (await this.period(trx, auth.businessId, '2000-01-01', '2000-01-01')).timezone;
      const today = localDate(this.clock.now(), tz);
      const week = weekOf === undefined ? lastCompletedWeek(today) : weekContaining(weekOf);
      const p = await this.period(trx, auth.businessId, week.from, week.to);
      const cat = await this.catalogue(trx, auth.businessId);
      const sales = await this.salesReport(trx, auth.businessId, week.from, week.to, p);
      const figs = await this.figures(trx, auth.businessId, p, cat);
      const pos = await this.inventory.stockPositions(trx, auth.businessId);
      const waste = this.wasteGroups(pos, this.spec(p, week.from, week.to));
      return {
        week,
        timezone: p.timezone,
        currency: p.currency,
        sales,
        topSellers: this.moversFrom(figs, undefined, 5).top,
        margin: this.marginReport(pos, p, week.from, week.to),
        waste,
        wasteValueMinor: waste.reduce((t, g) => t + g.valueMinor, 0),
        reorder: this.reorderItems(pos),
        withheld: [],
        generatedAt: this.clock.now().toISOString(),
      };
    });
  }

  /** `GET /reports/summary`: the shape the PWA knew, with exact cost figures (D-068, D-077). */
  async summary(auth: AuthContext, from: string, to: string): Promise<ReportSummary> {
    return this.db.withBusiness(auth.businessId, async (trx) => {
      const p = await this.period(trx, auth.businessId, from, to);
      const cat = await this.catalogue(trx, auth.businessId);
      const sales = await this.salesReport(trx, auth.businessId, from, to, p);
      const figs = await this.figures(trx, auth.businessId, p, cat);
      const pos = await this.inventory.stockPositions(trx, auth.businessId);
      const { top, slow } = this.moversFrom(figs, pos, 5);
      const waste = this.wasteGroups(pos, this.spec(p, from, to));
      const margin = this.marginReport(pos, p, from, to);
      const stockValue = this.stockValue(pos, p.currency);
      // unknown is not zero: with sales but no costed sale there is no profit figure to give
      const marginKnown = margin.costedSalesCount > 0 || margin.salesCount === 0;
      const legacy = (v: ProductFigureView) => ({
        productId: v.productId,
        name: v.name,
        qtyBase: Number(v.qtyBase),
        baseUnitName: v.baseUnitName,
        salesMinor: v.salesMinor,
      });
      return {
        from,
        to,
        timezone: p.timezone,
        currency: p.currency,
        salesMinor: sales.salesMinor,
        salesCount: sales.salesCount,
        daily: sales.daily.map((d) => ({ date: d.date, salesMinor: d.salesMinor })),
        topSellers: top.map(legacy),
        slowMovers: slow.map(legacy),
        wasteByReason: waste
          .filter((g) => g.source === 'spoilage')
          .map((g) => ({
            reason: g.reason as ReportSummary['wasteByReason'][number]['reason'],
            count: g.eventCount,
            valueMinor: g.valueMinor,
          })),
        reorder: this.reorderItems(pos).map((x) => ({
          productId: x.productId,
          name: x.name,
          onHandBase: Number(x.onHandBase),
          reorderLevelBase: Number(x.reorderLevelBase),
          baseUnitName: x.baseUnitName,
        })),
        margin,
        stockValue: { valueMinor: stockValue.valueMinor, complete: stockValue.complete },
        ...(marginKnown ? { grossProfitMinor: margin.grossMarginMinor } : {}),
        ...(margin.grossMarginBps === null ? {} : { marginPct: margin.grossMarginBps / 100 }),
        wasteValueMinor: waste.reduce((t, g) => t + g.valueMinor, 0),
        stockValueMinor: stockValue.valueMinor,
        withheld: [],
        generatedAt: this.clock.now().toISOString(),
      };
    });
  }

  async margin(auth: AuthContext, from: string, to: string): Promise<MarginReport> {
    return this.db.withBusiness(auth.businessId, async (trx) => {
      const p = await this.period(trx, auth.businessId, from, to);
      const pos = await this.inventory.stockPositions(trx, auth.businessId);
      return this.marginReport(pos, p, from, to);
    });
  }

  async stockValueReport(auth: AuthContext): Promise<StockValueReport> {
    return this.db.withBusiness(auth.businessId, async (trx) => {
      const pos = await this.inventory.stockPositions(trx, auth.businessId);
      return this.stockValue(pos, pos.business.currency);
    });
  }

  // ------------------------------------------------------------------------------------------
  // CSV export
  // ------------------------------------------------------------------------------------------

  /**
   * Validates, authorises (the controller checked data.export) and audits, then returns a stream.
   * Small exports are built from one query; the sales export pages through the log with a keyset
   * cursor, EXPORT_PAGE_SIZE rows at a time, so memory stays bounded for any size.
   */
  async exportCsv(
    auth: AuthContext,
    q: { kind: CsvKind; from?: string; to?: string; weekOf?: string },
  ): Promise<{ filename: string; stream: Readable }> {
    const stamp = localDate(this.clock.now(), 'UTC');
    const pre = await this.db.withBusiness(auth.businessId, async (trx) => {
      const probe = await this.period(trx, auth.businessId, '2000-01-01', '2000-01-01');
      return { tz: probe.timezone, currency: probe.currency, exponent: probe.exponent };
    });
    let from = q.from ?? '';
    let to = q.to ?? '';
    if (q.kind === 'weekly') {
      const w =
        q.weekOf === undefined
          ? lastCompletedWeek(localDate(this.clock.now(), pre.tz))
          : weekContaining(q.weekOf);
      from = w.from;
      to = w.to;
    }
    const money = (m: number) => raw(formatMinor(m, pre.exponent));
    await this.db.withBusiness(auth.businessId, (trx) =>
      this.audit.record(trx, {
        businessId: auth.businessId,
        actorUserId: auth.userId,
        action: 'report.exported',
        outcome: 'success',
        metadata: { kind: q.kind, from: from || null, to: to || null },
      }),
    );
    const lines = this.exportLines(auth, q.kind, from, to, pre.tz, money);
    const name =
      q.kind === 'stock' || q.kind === 'stock-value'
        ? `${q.kind}-${stamp}`
        : `${q.kind}-${from}_${to}`;
    return { filename: `${name}.csv`, stream: Readable.from(lines, { objectMode: false }) };
  }

  private async *exportLines(
    auth: AuthContext,
    kind: CsvKind,
    from: string,
    to: string,
    tz: string,
    money: (m: number) => CsvCell,
  ): AsyncGenerator<string> {
    yield CSV_BOM;
    const rows =
      kind === 'sales'
        ? this.salesExportRows(auth, from, to, tz, money)
        : await this.smallExportRows(auth, kind, from, to, money);
    for await (const row of rows) yield csvLine(row);
  }

  private async *salesExportRows(
    auth: AuthContext,
    from: string,
    to: string,
    tz: string,
    money: (m: number) => CsvCell,
  ): AsyncGenerator<CsvCell[]> {
    yield [
      'Date',
      'Time',
      'Product',
      'Quantity',
      'Unit',
      'Unit price',
      'Total',
      'Voided',
      'Sale id',
    ];
    const time = new Intl.DateTimeFormat('en-GB', {
      timeZone: tz,
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
    const { p, cat, unitNames } = await this.db.withBusiness(auth.businessId, async (trx) => ({
      p: await this.period(trx, auth.businessId, from, to),
      cat: await this.catalogue(trx, auth.businessId),
      unitNames: new Map(
        (
          await sql<{
            id: string;
            label: string;
          }>`select id, label from unit where business_id = ${auth.businessId}`.execute(trx)
        ).rows.map((u) => [u.id, u.label]),
      ),
    }));
    let after: { at: Date; id: string } | undefined;
    for (;;) {
      const page = await this.db.withBusiness(auth.businessId, async (trx) => {
        const r = await sql<{
          id: string;
          product_id: string;
          occurred_at: Date;
          payload: { qty: number; unitId: string; unitPriceMinor: number; totalMinor: number };
          voided: boolean;
        }>`
          select e.id, e.product_id, e.occurred_at, e.payload,
                 exists (select 1 from stock_event v
                          where v.business_id = e.business_id and v.type = 'sale_void'
                            and v.reverses_event_id = e.id) as voided
            from stock_event e
           where e.business_id = ${auth.businessId} and e.type = 'sale'
             and e.occurred_at >= ${p.startAt} and e.occurred_at < ${p.endAt}
             ${after === undefined ? sql`` : sql`and (e.occurred_at, e.id) > (${after.at}, ${after.id})`}
           order by e.occurred_at, e.id
           limit ${EXPORT_PAGE_SIZE}`.execute(trx);
        return r.rows;
      });
      for (const e of page) {
        yield [
          raw(localDate(e.occurred_at, tz)),
          raw(time.format(e.occurred_at)),
          cat.get(e.product_id)?.name ?? '',
          e.payload.qty,
          unitNames.get(e.payload.unitId) ?? '',
          money(e.payload.unitPriceMinor),
          money(e.payload.totalMinor),
          e.voided ? 'yes' : '',
          raw(e.id),
        ];
      }
      const last = page[page.length - 1];
      if (page.length < EXPORT_PAGE_SIZE || last === undefined) return;
      after = { at: last.occurred_at, id: last.id };
    }
  }

  private async smallExportRows(
    auth: AuthContext,
    kind: Exclude<CsvKind, 'sales'>,
    from: string,
    to: string,
    money: (m: number) => CsvCell,
  ): Promise<CsvCell[][]> {
    if (kind === 'stock') {
      return this.db.withBusiness(auth.businessId, async (trx) => {
        const pos = await this.inventory.stockPositions(trx, auth.businessId);
        const rows: CsvCell[][] = [
          [
            'Product',
            'Category',
            'SKU',
            'Unit',
            'In stock',
            'Reorder level',
            'Nearest expiry',
            'Low stock',
          ],
        ];
        for (const p of [...pos.products].sort(
          (a, b) => a.name.localeCompare(b.name, 'en') || a.id.localeCompare(b.id),
        )) {
          if (p.deletedAt !== undefined) continue;
          const qty = pos.onHandBase(p.id);
          const exp = pos.nearestExpiry(p.id);
          rows.push([
            p.name,
            p.category,
            p.sku ?? '',
            p.units.find((u) => u.isBase)?.name ?? '',
            raw(quantityString(qty)),
            raw(quantityString(p.reorderLevelBase)),
            exp === undefined ? '' : raw(exp),
            isLowStock(qty, p.reorderLevelBase) ? 'yes' : '',
          ]);
        }
        return rows;
      });
    }
    const asAuth = auth;
    if (kind === 'movers') {
      const m = await this.movers(asAuth, from, to, 50);
      return [
        ['Ranking', 'Rank', 'Product', 'Unit', 'Quantity sold', 'Sales', 'In stock'],
        ...m.topSellers.map((x) => [
          'Top seller',
          x.rank,
          x.name,
          x.baseUnitName,
          raw(x.qtyBase),
          money(x.salesMinor),
          '',
        ]),
        ...m.slowMovers.map((x) => [
          'Slow mover',
          x.rank,
          x.name,
          x.baseUnitName,
          raw(x.qtyBase),
          money(x.salesMinor),
          raw(x.onHandBase ?? ''),
        ]),
      ];
    }
    if (kind === 'waste') {
      const w = await this.waste(asAuth, from, to);
      return [
        [
          'Source',
          'Reason',
          'Product',
          'Unit',
          'Quantity',
          'Events for reason',
          'Value (known cost)',
          'Quantity without cost',
        ],
        ...w.groups.flatMap((g) =>
          g.products.map((x) => [
            g.source,
            g.reason,
            x.name,
            x.baseUnitName,
            raw(x.qtyBase),
            g.eventCount,
            money(x.valueMinor),
            raw(x.unvaluedQtyBase),
          ]),
        ),
      ];
    }
    if (kind === 'margin') {
      const m = await this.margin(asAuth, from, to);
      return [
        ['Gross margin', raw(m.from), raw(m.to), m.timezone, m.currency],
        [],
        ...marginRows(m, money),
      ];
    }
    if (kind === 'stock-value') {
      const v = await this.stockValueReport(asAuth);
      return [
        ['Product', 'Unit', 'In stock', 'Value (known cost)', 'Quantity without cost', 'Short'],
        ...v.products.map((x) => [
          x.name,
          x.baseUnitName,
          raw(x.onHandBase),
          money(x.valueMinor),
          raw(x.unvaluedQtyBase),
          raw(x.shortBase),
        ]),
        [],
        ['Total (known cost)', '', '', money(v.valueMinor)],
        ['Covers all stock', v.complete ? 'yes' : 'no'],
      ];
    }
    if (kind === 'weekly') {
      const w = await this.weekly(asAuth, from);
      return [
        ['Weekly summary', raw(w.week.from), raw(w.week.to), w.timezone, w.currency],
        [],
        ['Sales', money(w.sales.salesMinor)],
        ['Number of sales', w.sales.salesCount],
        ['Voided sales', w.sales.voidedSalesCount],
        ...marginRows(w.margin, money).slice(2),
        [],
        ['Top sellers', 'Quantity', 'Unit', 'Sales'],
        ...w.topSellers.map((x) => [x.name, raw(x.qtyBase), x.baseUnitName, money(x.salesMinor)]),
        [],
        [
          'Waste',
          'Reason',
          'Product',
          'Unit',
          'Quantity',
          'Value (known cost)',
          'Quantity without cost',
        ],
        ...w.waste.flatMap((g) =>
          g.products.map((x) => [
            g.source,
            g.reason,
            x.name,
            x.baseUnitName,
            raw(x.qtyBase),
            money(x.valueMinor),
            raw(x.unvaluedQtyBase),
          ]),
        ),
        [],
        ['To reorder', 'In stock', 'Reorder level', 'Unit'],
        ...w.reorder.map((x) => [
          x.name,
          raw(x.onHandBase),
          raw(x.reorderLevelBase),
          x.baseUnitName,
        ]),
      ];
    }
    const r = await this.summary(asAuth, from, to);
    return [
      ['Summary', raw(r.from), raw(r.to), r.timezone, r.currency],
      [],
      ['Sales', money(r.salesMinor)],
      ['Number of sales', r.salesCount],
      ...marginRows(r.margin, money).slice(2),
      ['Stock value (known cost)', money(r.stockValue.valueMinor)],
      ['Stock value covers all stock', r.stockValue.complete ? 'yes' : 'no'],
      [],
      ['Top sellers', 'Quantity', 'Unit', 'Sales'],
      ...r.topSellers.map((t) => [t.name, t.qtyBase, t.baseUnitName, money(t.salesMinor)]),
      [],
      ['Slow movers', 'Quantity', 'Unit', 'Sales'],
      ...r.slowMovers.map((t) => [t.name, t.qtyBase, t.baseUnitName, money(t.salesMinor)]),
      [],
      ['Waste by reason', 'Times', 'Value (known cost)'],
      ...r.wasteByReason.map((w) => [w.reason, w.count, money(w.valueMinor)]),
      [],
      ['To reorder', 'In stock', 'Reorder level', 'Unit'],
      ...r.reorder.map((x) => [x.name, x.onHandBase, x.reorderLevelBase, x.baseUnitName]),
    ];
  }
}

const pct = (bps: number | null): CsvCell =>
  bps === null ? 'n/a' : raw(formatPercent(BigInt(bps)));

/** The margin block of an export: figures always come with their coverage (D-005 decision 6). */
function marginRows(m: MarginReport, money: (n: number) => CsvCell): CsvCell[][] {
  return [
    ['Sales (all)', money(m.salesMinor)],
    ['Number of sales', m.salesCount],
    ['Costed sales', money(m.costedSalesMinor)],
    ['Cost of goods sold (costed sales)', money(m.costOfGoodsSoldMinor)],
    ['Gross margin on costed sales', money(m.grossMarginMinor)],
    ['Margin % of costed sales', pct(m.grossMarginBps)],
    ['Sales with unknown cost', money(m.uncostedSalesMinor)],
    ['Number of sales with unknown cost', m.uncostedSalesCount],
    ['Cost coverage % of sales value', pct(m.coverageBps)],
    ['Margin covers all sales', m.complete ? 'yes' : 'no'],
    ['Costed from a later delivery', m.costedFromLaterDeliveryCount],
  ];
}
