import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { CLOCK, type Clock } from '../../platform/clock.js';
import { APP_CONFIG } from '../../platform/config/config.js';
import type { AppConfig } from '../../platform/config/env.schema.js';
import { Database, type Tx } from '../../platform/database/database.js';
import { claimIdempotencyKey } from '../../platform/database/idempotency.js';
import { ApiException } from '../../platform/http/errors.js';
import type { AuthContext } from '../auth/auth-context.js';
import { AuditService } from '../auth/audit.service.js';
import {
  MAX_DISCARD_NAME,
  type DeviceRecordInput,
  type DiscardItemInput,
} from './device-record.schema.js';

/** Pilot retention for discard details (D-079). Separate from D-013, which stays open. */
export const DISCARD_RETENTION_DAYS = 90;
const DAY_MS = 86_400_000;

/** What is stored for one discarded item. */
export interface StoredDiscardItem {
  kind: string;
  id: string;
  productId?: string;
  /** only for a product the server does not know */
  productName?: string;
  /** the server matched the product by the name the phone sent, which was then dropped */
  matchedByName?: boolean;
  quantity?: number;
  unitId?: string;
  unitName?: string;
  occurredAt?: string;
}

export interface DeviceRecordDetail {
  recordId: string;
  receivedAt: string;
  expiresAt: string;
  actor: { id: string; name: string };
  affected: { id: string; name: string };
  deviceId: string;
  counts: Record<string, number>;
  /** `currentName` is read from the catalogue now; it is not part of the stored record */
  items: (StoredDiscardItem & { currentName?: string })[];
}

/**
 * Unsent changes thrown away on a phone. The audit log gets a small permanent summary; the items go
 * to `device_discard_record` for 90 days, with no product name where the server knows the product.
 */
@Injectable()
export class DeviceRecordService {
  constructor(
    private readonly db: Database,
    private readonly audit: AuditService,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async record(auth: AuthContext, input: DeviceRecordInput): Promise<void> {
    const own = input.ofUserId.toLowerCase() === auth.userId.toLowerCase();
    if (
      input.businessId.toLowerCase() !== auth.businessId.toLowerCase() ||
      input.byUserId.toLowerCase() !== auth.userId.toLowerCase() ||
      // throwing away someone else's changes is for the owner or a manager
      (!own && auth.role === 'attendant')
    ) {
      throw new ApiException('forbidden');
    }
    await this.db.withBusiness(auth.businessId, async (trx) => {
      // one writer per business at a time, so parallel requests cannot pass the daily limits
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`device-records:${auth.businessId}`}, 0))`.execute(
        trx,
      );
      // row-level security: a user of another business is not found
      const subject = await trx
        .selectFrom('app_user')
        .select('id')
        .where('id', '=', input.ofUserId)
        .executeTakeFirst();
      if (subject === undefined) {
        throw new ApiException('validation_failed', undefined, [
          { field: 'ofUserId', rule: 'unknown_user', message: 'is not a person of this business' },
        ]);
      }
      // once per record id, whatever Idempotency-Key the request carries; a retry is not counted again
      const first = await claimIdempotencyKey(trx, {
        businessId: auth.businessId,
        userId: auth.userId,
        key: `device-record:${input.id.toLowerCase()}`,
        kind: 'device.record',
        content: input,
      });
      if (!first) return;
      const now = this.clock.now();
      await this.assertDailyLimits(trx, auth, now);

      const items = await this.minimise(trx, input.items);
      await trx
        .insertInto('device_discard_record')
        .values({
          business_id: auth.businessId,
          record_id: input.id,
          actor_user_id: auth.userId,
          affected_user_id: subject.id,
          device_id: auth.deviceId,
          received_at: now,
          expires_at: new Date(now.getTime() + DISCARD_RETENTION_DAYS * DAY_MS),
          counts: JSON.stringify(input.counts),
          items: JSON.stringify(items),
        })
        .execute();
      await this.audit.record(trx, {
        businessId: auth.businessId,
        actorUserId: auth.userId,
        targetUserId: subject.id,
        action: 'device.changes_discarded',
        outcome: 'success',
        metadata: {
          recordId: input.id.toLowerCase(),
          deviceId: auth.deviceId,
          total: Object.values(input.counts).reduce((a, b) => a + b, 0),
          itemCount: items.length,
          ...Object.fromEntries(Object.entries(input.counts).map(([k, n]) => [`count:${k}`, n])),
        },
      });
    });
  }

  /** The items of one record, for an owner or manager; every look is itself recorded. */
  async read(auth: AuthContext, recordId: string): Promise<DeviceRecordDetail> {
    return this.db.withBusiness(auth.businessId, async (trx) => {
      const row = await trx
        .selectFrom('device_discard_record as r')
        .innerJoin('app_user as a', 'a.id', 'r.actor_user_id')
        .innerJoin('app_user as s', 's.id', 'r.affected_user_id')
        .select([
          'r.record_id',
          'r.received_at',
          'r.expires_at',
          'r.device_id',
          'r.counts',
          'r.items',
          'r.actor_user_id',
          'r.affected_user_id',
          'a.display_name as actor_name',
          's.display_name as affected_name',
        ])
        .where('r.record_id', '=', recordId)
        // expired is gone, whether or not the cleanup has run yet
        .where('r.expires_at', '>', sql<Date>`now()`)
        .executeTakeFirst();
      if (row === undefined) throw new ApiException('not_found');

      const items = row.items as StoredDiscardItem[];
      const ids = [...new Set(items.flatMap((i) => (i.productId ? [i.productId] : [])))];
      const names = new Map(
        ids.length === 0
          ? []
          : (
              await trx
                .selectFrom('product')
                .select(['id', 'name'])
                .where('id', 'in', ids)
                .execute()
            ).map((p) => [p.id, p.name]),
      );
      await this.audit.record(trx, {
        businessId: auth.businessId,
        actorUserId: auth.userId,
        targetUserId: row.affected_user_id,
        action: 'device.discard_details_viewed',
        outcome: 'success',
        metadata: { recordId: row.record_id },
      });
      return {
        recordId: row.record_id,
        receivedAt: row.received_at.toISOString(),
        expiresAt: row.expires_at.toISOString(),
        actor: { id: row.actor_user_id, name: row.actor_name },
        affected: { id: row.affected_user_id, name: row.affected_name },
        deviceId: row.device_id,
        counts: row.counts as Record<string, number>,
        items: items.map((i) => {
          const currentName = i.productId === undefined ? undefined : names.get(i.productId);
          return currentName === undefined ? i : { ...i, currentName };
        }),
      };
    });
  }

  /** Records stored in the last 24 hours, by this person and from this phone. */
  private async assertDailyLimits(trx: Tx, auth: AuthContext, now: Date): Promise<void> {
    const since = new Date(now.getTime() - DAY_MS);
    const stored = async (
      column: 'actor_user_id' | 'device_id',
      value: string,
    ): Promise<number> => {
      const r = await trx
        .selectFrom('device_discard_record')
        .select(sql<string>`count(*)`.as('n'))
        .where(column, '=', value)
        .where('received_at', '>', since)
        .executeTakeFirstOrThrow();
      return Number(r.n);
    };
    const limits = this.config.deviceRecords;
    if (
      (await stored('actor_user_id', auth.userId)) >= limits.perUserDaily ||
      (await stored('device_id', auth.deviceId)) >= limits.perDeviceDaily
    ) {
      throw new ApiException(
        'rate_limited',
        'The daily limit for records of discarded changes is reached. Try again tomorrow.',
      );
    }
  }

  /**
   * Keeps only what identifies a lost change. A product the server knows (by id, or by the name
   * the phone sent, any letter case) is stored as its id with no name. A name is kept only for a
   * product the server has never received. Unit names become the unit's id where one matches.
   */
  private async minimise(trx: Tx, items: DiscardItemInput[]): Promise<StoredDiscardItem[]> {
    const ids = [...new Set(items.flatMap((i) => (i.productId ? [i.productId] : [])))];
    const names = [...new Set(items.flatMap((i) => (i.productName ? [i.productName] : [])))];
    const known = new Set(
      ids.length === 0
        ? []
        : (await trx.selectFrom('product').select('id').where('id', 'in', ids).execute()).map(
            (p) => p.id,
          ),
    );
    const byName = new Map<string, string | undefined>();
    for (const name of names) {
      const p = await trx
        .selectFrom('product')
        .select('id')
        .where(sql<boolean>`lower(name) = lower(${name})`)
        // a live product first, then the most recently archived
        .orderBy(sql`archived_at IS NOT NULL`)
        .orderBy('archived_at', 'desc')
        .limit(1)
        .executeTakeFirst();
      byName.set(name, p?.id);
    }

    const stored: StoredDiscardItem[] = [];
    for (const i of items) {
      // only changes that concern a product may carry anything about one
      const aboutProduct = !['audit.record', 'supplier.upsert', 'po.upsert'].includes(i.kind);
      let productId = aboutProduct ? i.productId?.toLowerCase() : undefined;
      let productName = aboutProduct ? i.productName : undefined;
      let matchedByName = false;
      if (productId !== undefined && known.has(productId)) {
        productName = undefined;
      } else if (productId === undefined && productName !== undefined) {
        const match = byName.get(productName);
        if (match !== undefined) {
          productId = match;
          productName = undefined;
          matchedByName = true;
        }
      }
      // cut only now: matching above needs the whole name
      if (productName !== undefined) {
        productName = Array.from(productName).slice(0, MAX_DISCARD_NAME).join('').trimEnd();
      }
      let unitId = i.unitId;
      let unitName = i.unitName;
      if (unitName !== undefined && productId !== undefined) {
        const unit = await trx
          .selectFrom('unit')
          .select('id')
          .where('product_id', '=', productId)
          .where(sql<boolean>`lower(label) = lower(${unitName})`)
          .limit(1)
          .executeTakeFirst();
        if (unit !== undefined) {
          unitId = unit.id;
          unitName = undefined;
        }
      }
      stored.push({
        kind: i.kind,
        id: i.id,
        ...(productId === undefined ? {} : { productId }),
        ...(productName === undefined ? {} : { productName }),
        ...(matchedByName ? { matchedByName } : {}),
        ...(i.qty === undefined ? {} : { quantity: i.qty }),
        ...(unitId === undefined ? {} : { unitId }),
        ...(unitName === undefined ? {} : { unitName }),
        ...(i.occurredAt === undefined ? {} : { occurredAt: i.occurredAt }),
      });
    }
    return stored;
  }
}
