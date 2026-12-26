import { Controller, Get, Header, Query, StreamableFile } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiProduces, ApiTags } from '@nestjs/swagger';
import { ApiErrors } from '../../platform/http/api-errors.js';
import { CurrentAuth, RequirePermission } from '../auth/access.decorators.js';
import type { AuthContext } from '../auth/auth-context.js';
import { parseOrThrow } from '../inventory/schemas.js';
import {
  csvQuerySchema,
  moversQuerySchema,
  periodQuerySchema,
  weeklyQuerySchema,
} from './reports.schemas.js';
import { ReportsService } from './reports.service.js';
import type {
  MarginReport,
  MoversReport,
  ReportSummary,
  SalesReport,
  StockValueReport,
  WasteReport,
  WeeklySummary,
} from './reports.types.js';

const PERIOD =
  'from and to are local calendar days (YYYY-MM-DD) in the business time zone, both included; at most 366 days. ';
const WITHHELD =
  'Money figures are exact (integer minor units, cumulative half-up rounding per delivery batch, D-005) and ' +
  'cover only what has a recorded cost: see the coverage fields. Owner and Manager only.';

// The class keeps the name ReportsController (and the two older operation ids) so the OpenAPI
// document and the generated client keep their names.
@ApiTags('reports')
@Controller('reports')
export class ReportsController {
  constructor(private readonly reports: ReportsService) {}

  @Get('summary')
  @RequirePermission('report.view')
  @ApiOperation({
    summary: 'Sales, movers, waste and reorder figures for a date range',
    description:
      `${PERIOD}Also carries grossProfitMinor, marginPct, wasteValueMinor and stockValueMinor at the top level. ` +
      'grossProfitMinor and marginPct cover costed sales only and are absent when no figure can be given ' +
      '(see margin.coverageBps). wasteValueMinor is the known cost of spoilage, downward adjustments and ' +
      `count shortfalls. ${WITHHELD}`,
  })
  @ApiOkResponse({ description: 'ReportSummary' })
  @ApiErrors(400)
  summary(@CurrentAuth() auth: AuthContext, @Query() query: unknown): Promise<ReportSummary> {
    const q = parseOrThrow(periodQuerySchema, query);
    return this.reports.summary(auth, q.from, q.to);
  }

  @Get('sales')
  @RequirePermission('report.view')
  @ApiOperation({
    summary: 'Sales totals for a date range',
    description:
      `${PERIOD}Sum of the recorded sale totals dated in the range by the sale's own time, in the business ` +
      'time zone; sales that were voided are left out of the totals and counted separately, so the report ' +
      'reconciles with the sale records. ' +
      WITHHELD,
  })
  @ApiOkResponse({ description: 'SalesReport' })
  @ApiErrors(400)
  sales(@CurrentAuth() auth: AuthContext, @Query() query: unknown): Promise<SalesReport> {
    const q = parseOrThrow(periodQuerySchema, query);
    return this.reports.sales(auth, q.from, q.to);
  }

  @Get('movers')
  @RequirePermission('report.view')
  @ApiOperation({
    summary: 'Top sellers and slow movers for a date range',
    description:
      `${PERIOD}Ranked by sales value in the range (quantities of different products are in different units). ` +
      'Ties break by quantity, then name, then id. Slow movers are products that hold stock now, fewest ' +
      'sales first; products with no sales lead. ' +
      WITHHELD,
  })
  @ApiOkResponse({ description: 'MoversReport' })
  @ApiErrors(400)
  movers(@CurrentAuth() auth: AuthContext, @Query() query: unknown): Promise<MoversReport> {
    const q = parseOrThrow(moversQuerySchema, query);
    return this.reports.movers(auth, q.from, q.to, q.limit);
  }

  @Get('margin')
  @RequirePermission('report.view')
  @ApiOperation({
    summary: 'Gross margin with its cost coverage',
    description:
      `${PERIOD}Gross margin = revenue minus cost of goods sold, over the sales whose every draw has a known ` +
      'cost. Sales with any unknown cost are reported separately with their revenue and are never inside the ' +
      'margin. The response always carries coverageBps (share of sales value costed) and `complete`. ' +
      'A sale recorded before the delivery that covers it is costed from that delivery. ' +
      WITHHELD,
  })
  @ApiOkResponse({ description: 'MarginReport' })
  @ApiErrors(400)
  margin(@CurrentAuth() auth: AuthContext, @Query() query: unknown): Promise<MarginReport> {
    const q = parseOrThrow(periodQuerySchema, query);
    return this.reports.margin(auth, q.from, q.to);
  }

  @Get('stock-value')
  @RequirePermission('report.view')
  @ApiOperation({
    summary: 'Value of stock on hand',
    description:
      'Per product, the exact cost still held in batches that have a recorded cost. Stock with no recorded ' +
      'cost (delivered without a cost, or found) is shown as a quantity, never as a value; stock sold beyond ' +
      'recorded stock is shown as short. `complete` is true only when nothing is unvalued or short. ' +
      WITHHELD,
  })
  @ApiOkResponse({ description: 'StockValueReport' })
  stockValue(@CurrentAuth() auth: AuthContext): Promise<StockValueReport> {
    return this.reports.stockValueReport(auth);
  }

  @Get('waste')
  @RequirePermission('report.view')
  @ApiOperation({
    summary: 'Waste by recorded reason for a date range',
    description:
      `${PERIOD}Quantities by recorded reason, from spoilage records and from negative stock adjustments. ` +
      WITHHELD,
  })
  @ApiOkResponse({ description: 'WasteReport' })
  @ApiErrors(400)
  waste(@CurrentAuth() auth: AuthContext, @Query() query: unknown): Promise<WasteReport> {
    const q = parseOrThrow(periodQuerySchema, query);
    return this.reports.waste(auth, q.from, q.to);
  }

  @Get('weekly')
  @RequirePermission('report.view')
  @ApiOperation({
    summary: 'Weekly business summary',
    description:
      'The business week is Monday to Sunday in local days of the business time zone. `weekOf` is any local ' +
      'date in the week wanted; without it the last completed week is used. Reorder items are the position ' +
      'at generation time. ' +
      WITHHELD,
  })
  @ApiOkResponse({ description: 'WeeklySummary' })
  @ApiErrors(400)
  weekly(@CurrentAuth() auth: AuthContext, @Query() query: unknown): Promise<WeeklySummary> {
    const q = parseOrThrow(weeklyQuerySchema, query);
    return this.reports.weekly(auth, q.weekOf);
  }

  @Get('export.csv')
  @RequirePermission('data.export')
  @Header('Cache-Control', 'no-store')
  @ApiProduces('text/csv')
  @ApiOperation({
    summary: 'CSV export: summary, stock, stock-value, sales, movers, waste, margin or weekly',
    description:
      'UTF-8 with a byte-order mark; text cells that could start a spreadsheet formula get a leading ' +
      'apostrophe. kind=stock and kind=stock-value need no dates; kind=weekly takes weekOf; the others take from and to ' +
      '(at most 366 days). The sales export is streamed. ' +
      WITHHELD,
  })
  @ApiOkResponse({ description: 'CSV file' })
  @ApiErrors(400)
  async exportCsv(
    @CurrentAuth() auth: AuthContext,
    @Query() query: unknown,
  ): Promise<StreamableFile> {
    const q = parseOrThrow(csvQuerySchema, query);
    const { filename, stream } = await this.reports.exportCsv(auth, q);
    return new StreamableFile(stream, {
      type: 'text/csv; charset=utf-8',
      disposition: `attachment; filename="${filename}"`,
    });
  }
}
