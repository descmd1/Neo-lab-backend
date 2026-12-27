import type { ColumnType, Generated } from 'kysely';

/**
 * Hand-maintained Kysely table types. test/integration/schema-drift.test.ts compares them with
 * information_schema, so a migration that changes a column without updating this file fails CI.
 *
 * Driver mapping (see database.ts):
 *   uuid         -> string
 *   numeric      -> string   (exact decimal; never parsed to a JS float)
 *   bigint       -> string   (minor units; JS numbers cannot hold every bigint)
 *   timestamptz  -> Date
 *   date         -> string   ("YYYY-MM-DD", no zone, no time)
 *   jsonb        -> unknown
 */
type Timestamp = ColumnType<Date, Date | string | undefined, Date | string>;
type CreatedAt = ColumnType<Date, Date | string | undefined, never>;
type Decimal = ColumnType<string, string | number, string | number>;
type Minor = ColumnType<string, string | number | bigint, string | number | bigint>;

export type Role = 'owner' | 'manager' | 'attendant';
export type EventType =
  | 'stock_in'
  | 'sale'
  | 'sale_void'
  | 'adjustment'
  | 'spoilage'
  | 'count'
  | 'count_started'
  | 'count_line'
  | 'count_submitted';

export interface CurrencyTable {
  code: string;
  minor_unit_exponent: number;
  name: string;
}

export interface BusinessTable {
  id: Generated<string>;
  name: string;
  currency: string;
  timezone: string;
  created_at: CreatedAt;
  updated_at: Timestamp;
}

export interface AppUserTable {
  id: Generated<string>;
  business_id: string;
  role: Role;
  display_name: string;
  email: string | null;
  phone: string | null;
  password_hash: string;
  /** D-085: compared against only; see migration 0019 */
  temporary_password_hash: string | null;
  status: Generated<'active' | 'deactivated'>;
  deactivated_at: Date | string | null;
  created_at: CreatedAt;
  updated_at: Timestamp;
  /** D-073: created by an owner/admin with a temporary password; must choose their own first */
  must_change_password: Generated<boolean>;
}

export interface DeviceTable {
  id: Generated<string>;
  business_id: string;
  user_id: string;
  label: string | null;
  created_at: CreatedAt;
  last_seen_at: Date | string | null;
}

export interface CategoryTable {
  id: Generated<string>;
  business_id: string;
  name: string;
  created_at: CreatedAt;
}

export interface ProductTable {
  id: Generated<string>;
  business_id: string;
  category_id: string | null;
  name: string;
  sku: string | null;
  barcode: string | null;
  reorder_level: ColumnType<string | null, string | number | null, string | number | null>;
  photo_key: string | null;
  archived_at: Date | string | null;
  is_favourite: Generated<boolean>;
  photo_url: string | null;
  created_at: CreatedAt;
  updated_at: Timestamp;
  /** per-business change counter set by a trigger (migration 0008) */
  change_seq: Generated<string>;
}

export interface UnitTable {
  id: Generated<string>;
  business_id: string;
  product_id: string;
  label: string;
  factor: Decimal;
  is_base: Generated<boolean>;
  default_price_minor: ColumnType<
    string | null,
    string | number | bigint | null,
    string | number | bigint | null
  >;
  active: Generated<boolean>;
  created_at: CreatedAt;
  is_default_sale: Generated<boolean>;
  allow_fraction: Generated<boolean>;
  /** per-business change counter set by a trigger (migration 0008) */
  change_seq: Generated<string>;
}

export interface SupplierTable {
  id: Generated<string>;
  business_id: string;
  name: string;
  created_at: CreatedAt;
  phone: string | null;
  lead_time_days: Generated<number>;
  note: string | null;
  updated_at: Timestamp;
  /** per-business change counter set by a trigger (migration 0008) */
  change_seq: Generated<string>;
}

export interface PurchaseOrderTable {
  id: string;
  business_id: string;
  supplier_id: string;
  status: 'draft' | 'sent' | 'received' | 'cancelled';
  lines: ColumnType<unknown, string, string>;
  expected_at: string | null;
  received_at: Date | string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
  /** per-business change counter set by a trigger (migration 0008) */
  change_seq: Generated<string>;
}

export interface SyncConflictTable {
  id: Generated<string>;
  business_id: string;
  kind:
    | 'negative_stock'
    | 'product_deleted'
    | 'out_of_order'
    | 'clock_suspect'
    | 'unit_mismatch'
    | 'expired_stock';
  product_id: string;
  event_id: string | null;
  message: string;
  detected_at: Timestamp;
  status: Generated<'open' | 'resolved'>;
  resolution: 'accepted' | 'adjusted' | 'voided' | null;
  resolved_by_user_id: string | null;
  resolved_at: Date | string | null;
  /** per-business change counter set by a trigger (migration 0008) */
  change_seq: Generated<string>;
}

export interface ExpiredStockApprovalTable {
  id: Generated<string>;
  business_id: string;
  product_id: string;
  batch_id: string;
  expiry_date: Date | string;
  qty_remaining_base: string;
  note: string | null;
  approved_by_user_id: string;
  approved_at: Generated<Date>;
}

export interface AlertTable {
  id: Generated<string>;
  business_id: string;
  kind: 'low_stock' | 'near_expiry';
  product_id: string;
  batch_id: string | null;
  condition_key: string;
  message: string;
  first_seen_at: Date | string;
  last_seen_at: Timestamp;
  resolved_at: Timestamp | null;
}

export interface AlertUserStateTable {
  business_id: string;
  alert_id: string;
  user_id: string;
  status: 'read' | 'dismissed';
  updated_at: Timestamp;
}

export interface PushSubscriptionTable {
  id: Generated<string>;
  business_id: string;
  user_id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  user_agent: string | null;
  created_at: CreatedAt;
  last_registered_at: Timestamp;
  revoked_at: Timestamp | null;
  revoked_reason: 'user' | 'gone' | null;
}

export interface PushNoticeTable {
  id: Generated<string>;
  business_id: string;
  product_id: string;
  local_day: string;
  reasons: ColumnType<unknown, string, never>;
  title: string;
  body: string;
  created_at: CreatedAt;
}

export interface PushDeliveryTable {
  id: Generated<string>;
  business_id: string;
  notice_id: string;
  subscription_id: string;
  status: Generated<'pending' | 'sending' | 'sent' | 'dead' | 'skipped'>;
  attempts: Generated<number>;
  next_attempt_at: Timestamp;
  locked_until: Timestamp | null;
  last_error: string | null;
  sent_at: Timestamp | null;
  created_at: CreatedAt;
}

export interface PushDeliveryAttemptTable {
  id: Generated<string>;
  business_id: string;
  delivery_id: string;
  attempt_no: number;
  attempted_at: Date | string;
  outcome: 'sent' | 'retry' | 'gone' | 'permanent';
  status_code: number | null;
  error_class: string | null;
}

export interface MutationReceiptTable {
  business_id: string;
  idempotency_key: string;
  kind: string;
  user_id: string;
  created_at: CreatedAt;
}

export interface SyncStateTable {
  business_id: string;
  last_seq: ColumnType<string, never, string | number | bigint>;
  last_change_seq: ColumnType<string, never, string | number | bigint>;
}

export interface StockEventTable {
  id: Generated<string>;
  business_id: string;
  client_event_id: string;
  device_id: string;
  user_id: string;
  type: EventType;
  schema_version: Generated<number>;
  product_id: string | null;
  payload: ColumnType<unknown, string, never>;
  occurred_at: ColumnType<Date, Date | string, never>;
  received_at: ColumnType<Date, Date | string | undefined, never>;
  seq: ColumnType<string, string | number | bigint, never>;
  reverses_event_id: string | null;
}

export interface BatchTable {
  id: Generated<string>;
  business_id: string;
  product_id: string;
  supplier_id: string | null;
  stock_in_event_id: string;
  stock_in_event_type: Generated<'stock_in'>;
  received_qty: Decimal;
  total_cost_minor: Minor;
  currency: string;
  expiry_date: string | null;
  received_at: Date | string;
  created_at: CreatedAt;
}

export interface CountSessionTable {
  id: Generated<string>;
  business_id: string;
  scope: 'full' | 'partial';
  status: Generated<'open' | 'submitted' | 'cancelled'>;
  started_by_user_id: string;
  started_at: Date | string;
  submitted_at: Date | string | null;
  created_at: CreatedAt;
}

export interface CountLineTable {
  id: Generated<string>;
  business_id: string;
  count_session_id: string;
  product_id: string;
  counted_qty: Decimal;
  created_at: CreatedAt;
}

/** DEF-028 (0009): a count sent for an Owner or Manager to confirm. */
export interface CountReviewTable {
  id: string;
  business_id: string;
  counted_by_user_id: string;
  device_id: string;
  scope: 'full' | 'partial';
  label: string | null;
  started_at: ColumnType<Date, Date | string, never>;
  submitted_at: ColumnType<Date, Date | string, never>;
  status: Generated<'awaiting_confirmation' | 'confirmed' | 'returned'>;
  confirmed_by_user_id: string | null;
  confirmed_at: ColumnType<Date | null, Date | string | null, Date | string | null>;
  event_ids: string[] | null;
  returned_by_user_id: string | null;
  returned_at: ColumnType<Date | null, Date | string | null, Date | string | null>;
  return_reason: string | null;
  created_at: CreatedAt;
}

/** DEF-028 (0009): one counted product of a count review; written once, never changed. */
export interface CountReviewLineTable {
  business_id: string;
  count_review_id: string;
  product_id: string;
  unit_id: string;
  counted_qty: ColumnType<string, string, never>;
  counted_base: ColumnType<string, string, never>;
  expected_base: ColumnType<string, string, never>;
  counted_at: ColumnType<Date, Date | string, never>;
}

export type SessionRevokedReason =
  'logout' | 'reuse_detected' | 'password_changed' | 'password_reset' | 'user_deactivated';

/** Only reachable through auth_resolve_login(); the runtime role has no privilege on it. */
export interface LoginIdentityTable {
  identifier: string;
  business_id: string;
  user_id: string;
}

export interface AuthSessionTable {
  id: Generated<string>;
  business_id: string;
  user_id: string;
  device_id: string;
  created_at: Date;
  expires_at: Date;
  revoked_at: Date | null;
  revoked_reason: SessionRevokedReason | null;
}

export interface RefreshTokenTable {
  id: Generated<string>;
  business_id: string;
  session_id: string;
  token_hash: string;
  created_at: Date;
  expires_at: Date;
  used_at: Date | null;
}

export interface InviteTable {
  id: Generated<string>;
  business_id: string;
  role: 'manager' | 'attendant';
  invitee_name: string | null;
  token_hash: string;
  created_by: string;
  created_at: Date;
  expires_at: Date;
  accepted_at: Date | null;
  accepted_user_id: string | null;
  revoked_at: Date | null;
}

export interface PasswordResetTable {
  id: Generated<string>;
  business_id: string;
  user_id: string;
  token_hash: string;
  created_by: string | null;
  issued_by_operator: Generated<boolean>;
  operator_request_id: string | null;
  created_at: Date;
  expires_at: Date;
  used_at: Date | null;
}

export interface RegistrationInviteTable {
  id: Generated<string>;
  token_hash: string;
  note: string;
  bound_email: string | null;
  created_by_operator: string;
  created_by_operator_id: string | null;
  created_at: Date;
  expires_at: Date;
  revoked_at: Date | null;
  used_at: Date | null;
  used_business_id: string | null;
}

export interface OperatorAuditTable {
  id: Generated<string>;
  created_at: Date;
  operator: string;
  action: string;
  reason: string;
  business_id: string | null;
  target_user_id: string | null;
  metadata: Generated<Record<string, unknown>>;
  operator_id: string | null;
  co_operator_id: string | null;
  verification_channel: string | null;
  outcome: string | null;
  request_id: string | null;
  signed_payload: string | null;
  signature: string | null;
}

export interface OperatorCredentialTable {
  operator_id: string;
  email: string;
  password_hash: string;
  must_change_password: Generated<boolean>;
  password_changed_at: Date;
  totp_secret_enc: string | null;
  totp_enrolled_at: Date | null;
  totp_last_step: string | null;
  recovery_code_hashes: Generated<string[]>;
  created_at: Date;
  updated_at: Date;
}

export interface OperatorCredentialResetTable {
  request_id: string;
  target_operator_id: string;
  approved_at: Date;
  expires_at: Date;
  claimed_at: Date | null;
}

export interface OperatorSessionTable {
  id: Generated<string>;
  operator_id: string;
  token_hash: string;
  stage: 'password_change' | 'mfa_enrolment' | 'mfa_required' | 'active';
  created_at: Date;
  expires_at: Date;
  idle_expires_at: Date;
  last_seen_at: Date;
  mfa_failures: Generated<number>;
  revoked_at: Date | null;
  revoked_reason: string | null;
}

export interface OperatorAccountTable {
  id: Generated<string>;
  handle: string;
  display_name: string;
  public_key: string;
  fingerprint: string;
  status: Generated<'active' | 'disabled'>;
  created_at: Date;
  added_via: 'bootstrap' | 'approved_request';
  add_request_id: string | null;
  disabled_at: Date | null;
}

export interface OperatorRequestTable {
  id: Generated<string>;
  kind: 'owner_recovery' | 'add_operator' | 'credential_reset';
  target_operator_id: string | null;
  requester_id: string;
  created_at: Date;
  expires_at: Date;
  reason: string;
  business_id: string | null;
  owner_user_id: string | null;
  owner_email: string | null;
  verification_channel: string | null;
  new_handle: string | null;
  new_display_name: string | null;
  new_public_key: string | null;
  new_fingerprint: string | null;
  requester_payload: string;
  requester_signature: string;
  status: Generated<'pending' | 'approved' | 'rejected' | 'cancelled'>;
  decided_by: string | null;
  decided_at: Date | null;
  decision_note: string | null;
  decision_payload: string | null;
  decision_signature: string | null;
  reset_id: string | null;
}

export interface AuditLogTable {
  id: Generated<string>;
  business_id: string;
  actor_user_id: string | null;
  action: string;
  outcome: 'success' | 'denied';
  target_user_id: string | null;
  metadata: Generated<unknown>;
  request_id: string | null;
  created_at: Date;
}

export interface DeviceDiscardRecordTable {
  id: Generated<string>;
  business_id: string;
  record_id: string;
  actor_user_id: string;
  affected_user_id: string;
  device_id: string;
  received_at: Date;
  expires_at: Date;
  /** jsonb: written as a JSON string */
  counts: ColumnType<unknown, string, never>;
  items: ColumnType<unknown, string, never>;
}

/** Written by a trigger; the application has no privilege on it (0018). */
export interface BusinessDirectoryTable {
  business_id: string;
}

export interface DB {
  business_directory: BusinessDirectoryTable;
  device_discard_record: DeviceDiscardRecordTable;
  currency: CurrencyTable;
  business: BusinessTable;
  app_user: AppUserTable;
  device: DeviceTable;
  category: CategoryTable;
  product: ProductTable;
  unit: UnitTable;
  supplier: SupplierTable;
  sync_state: SyncStateTable;
  stock_event: StockEventTable;
  batch: BatchTable;
  count_session: CountSessionTable;
  count_line: CountLineTable;
  count_review: CountReviewTable;
  count_review_line: CountReviewLineTable;
  login_identity: LoginIdentityTable;
  auth_session: AuthSessionTable;
  refresh_token: RefreshTokenTable;
  invite: InviteTable;
  password_reset: PasswordResetTable;
  audit_log: AuditLogTable;
  registration_invite: RegistrationInviteTable;
  operator_audit: OperatorAuditTable;
  operator_account: OperatorAccountTable;
  operator_credential: OperatorCredentialTable;
  operator_session: OperatorSessionTable;
  operator_credential_reset: OperatorCredentialResetTable;
  operator_request: OperatorRequestTable;
  purchase_order: PurchaseOrderTable;
  sync_conflict: SyncConflictTable;
  expired_stock_approval: ExpiredStockApprovalTable;
  mutation_receipt: MutationReceiptTable;
  alert: AlertTable;
  alert_user_state: AlertUserStateTable;
  push_subscription: PushSubscriptionTable;
  push_notice: PushNoticeTable;
  push_delivery: PushDeliveryTable;
  push_delivery_attempt: PushDeliveryAttemptTable;
}
