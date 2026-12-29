export interface paths {
  readonly '/alerts': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    /**
     * Low-stock and near-expiry alerts
     * @description The alerts stored for the business, each with the caller's own status: open, read or dismissed. This call only reads: the scheduled worker works the alerts out from the current stock and batches (never from a figure the client sends), so the list is as fresh as the last worker pass (ALERTS_INTERVAL_SECONDS, default 5 minutes). Low stock: quantity on hand strictly below the product's reorder level (exactly at it is not an alert). Near expiry: a batch with stock that expires within 3 days counted in the business's time zone (day 3 is included, day 4 is not; a batch past its date stays listed as expired while it holds stock). Alerts dismissed by the caller are left out unless includeDismissed=true. Carries no cost, margin or value, for any role.
     */
    readonly get: operations['ReportsController_alerts'];
    readonly put?: never;
    readonly post?: never;
    readonly delete?: never;
    readonly options?: never;
    readonly head?: never;
    readonly patch?: never;
    readonly trace?: never;
  };
  readonly '/alerts/{id}': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly get?: never;
    readonly put?: never;
    readonly post?: never;
    readonly delete?: never;
    readonly options?: never;
    readonly head?: never;
    /**
     * Mark an alert read or dismissed (for the caller only)
     * @description Changes only the caller's own status of the alert; other users still see it as it was. Repeating a request is accepted and changes nothing. A dismissed alert cannot be marked read (409). Alerts are never deleted; an alert whose condition has cleared stops being listed and its history is kept.
     */
    readonly patch: operations['AlertsController_patch'];
    readonly trace?: never;
  };
  readonly '/audit': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    /**
     * The business's audit log, newest first (owner and admin)
     * @description Who did what and when: sign-ins (and failed attempts on known accounts), sign-outs, password changes, staff and role changes, product, unit, supplier and purchase-order changes, count reviews, expired-stock approvals, sync decisions and exports, including refused attempts. Details hold ids, field names, counts and reasons only. Filter with `category`.
     */
    readonly get: operations['AuditLogController_list'];
    readonly put?: never;
    readonly post?: never;
    readonly delete?: never;
    readonly options?: never;
    readonly head?: never;
    readonly patch?: never;
    readonly trace?: never;
  };
  readonly '/audit/device-records': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly get?: never;
    readonly put?: never;
    /**
     * Record a phone's unsent changes that were thrown away
     * @description Body DeviceAuditRecord. The signed-in user must be `byUserId` and `businessId` their business; only an owner or manager may record someone else's changes (`ofUserId`). At most 500 items and 128 KiB; `kind` is a known change type, `id` a UUID, `productName` is dropped when the server knows the product and otherwise stored cut to 80 characters. The audit log keeps a summary; the items are kept 90 days. Once per record id: the same id with other content is 409 `idempotency_conflict`. Limited per user and per device per 24 hours (429).
     */
    readonly post: operations['AuditLogController_record'];
    readonly delete?: never;
    readonly options?: never;
    readonly head?: never;
    readonly patch?: never;
    readonly trace?: never;
  };
  readonly '/audit/device-records/{recordId}': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    /**
     * The items of one record of discarded changes (owner and manager)
     * @description Available for 90 days after the record was received, then 404. Every successful read and every refused one is written to the audit log.
     */
    readonly get: operations['AuditLogController_discardDetails'];
    readonly put?: never;
    readonly post?: never;
    readonly delete?: never;
    readonly options?: never;
    readonly head?: never;
    readonly patch?: never;
    readonly trace?: never;
  };
  readonly '/auth/accept-invite': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly get?: never;
    readonly put?: never;
    /**
     * Join a business with a staff invite code
     * @description Creates the account with the role the invite was issued for (the request cannot choose a role) and signs the person in. A code works once.
     */
    readonly post: operations['OnboardingController_acceptInvite'];
    readonly delete?: never;
    readonly options?: never;
    readonly head?: never;
    readonly patch?: never;
    readonly trace?: never;
  };
  readonly '/auth/change-password': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly get?: never;
    readonly put?: never;
    /**
     * Change your own password
     * @description Signs every other device out. This device stays signed in.
     */
    readonly post: operations['AuthController_changePassword'];
    readonly delete?: never;
    readonly options?: never;
    readonly head?: never;
    readonly patch?: never;
    readonly trace?: never;
  };
  readonly '/auth/google': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly get?: never;
    readonly put?: never;
    /**
     * Sign in with Google
     * @description Signs in the account whose email matches the verified email in the Google ID token (D-091). 404 not_found when no account uses that email: offer POST /auth/google/register. A person who still had a temporary password no longer needs to choose one; the temporary password stops working. 503 when Google sign-in is not set up on this server.
     */
    readonly post: operations['GoogleAuthController_signIn'];
    readonly delete?: never;
    readonly options?: never;
    readonly head?: never;
    readonly patch?: never;
    readonly trace?: never;
  };
  readonly '/auth/google/register': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly get?: never;
    readonly put?: never;
    /**
     * Create a business with a Google account
     * @description Open sign-up (D-073) with Google (D-091): creates the business and its Owner, named and emailed from the Google account. The owner has no password and signs in with Google. 409 when an account already uses that email.
     */
    readonly post: operations['GoogleAuthController_register'];
    readonly delete?: never;
    readonly options?: never;
    readonly head?: never;
    readonly patch?: never;
    readonly trace?: never;
  };
  readonly '/auth/login': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly get?: never;
    readonly put?: never;
    /**
     * Sign in with email or phone and password
     * @description Wrong identifier and wrong password return the same error. After repeated failures the account is temporarily locked (429), even for the correct password.
     */
    readonly post: operations['AuthController_login'];
    readonly delete?: never;
    readonly options?: never;
    readonly head?: never;
    readonly patch?: never;
    readonly trace?: never;
  };
  readonly '/auth/logout': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly get?: never;
    readonly put?: never;
    /** Sign this device out (idempotent) */
    readonly post: operations['AuthController_logout'];
    readonly delete?: never;
    readonly options?: never;
    readonly head?: never;
    readonly patch?: never;
    readonly trace?: never;
  };
  readonly '/auth/refresh': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly get?: never;
    readonly put?: never;
    /**
     * Exchange a refresh token for a new token pair
     * @description Refresh tokens are single use and rotate. Presenting one that was already used ends the whole session (treated as theft); the client must sign in again. The response also carries the person’s current user (role read now) and permissions, so a role change made since sign-in applies at the next renewal.
     */
    readonly post: operations['AuthController_refresh'];
    readonly delete?: never;
    readonly options?: never;
    readonly head?: never;
    readonly patch?: never;
    readonly trace?: never;
  };
  readonly '/auth/register': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly get?: never;
    readonly put?: never;
    /**
     * Create a business and its owner account (open sign-up)
     * @description Open to anyone (D-073). A registration code is optional; one that is given must match the email address and is spent. The owner signs up with an email address and password, and chooses the business currency and time zone. The currency cannot be changed once there is stock history. Each business has exactly one owner.
     */
    readonly post: operations['OnboardingController_register'];
    readonly delete?: never;
    readonly options?: never;
    readonly head?: never;
    readonly patch?: never;
    readonly trace?: never;
  };
  readonly '/auth/reset-password': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly get?: never;
    readonly put?: never;
    /**
     * Set a new password with a one-time reset code
     * @description The code is issued by an owner or manager (POST /staff/{id}/reset-code). It is single use and expires. All of the person’s sessions are ended.
     */
    readonly post: operations['AuthController_resetPassword'];
    readonly delete?: never;
    readonly options?: never;
    readonly head?: never;
    readonly patch?: never;
    readonly trace?: never;
  };
  readonly '/catalogue': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    /** The seeded afro-food catalogue, searchable, marking what the business already has */
    readonly get: operations['SeedCatalogueController_list'];
    readonly put?: never;
    readonly post?: never;
    readonly delete?: never;
    readonly options?: never;
    readonly head?: never;
    readonly patch?: never;
    readonly trace?: never;
  };
  readonly '/catalogue/templates': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    /** Preloaded afro-food products with their usual units */
    readonly get: operations['CatalogueController_templates'];
    readonly put?: never;
    readonly post?: never;
    readonly delete?: never;
    readonly options?: never;
    readonly head?: never;
    readonly patch?: never;
    readonly trace?: never;
  };
  readonly '/categories': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    /** Product categories with the number of active products in each */
    readonly get: operations['CategoriesController_list'];
    readonly put?: never;
    /** Create a category (or get the one that already has this name) */
    readonly post: operations['CategoriesController_create'];
    readonly delete?: never;
    readonly options?: never;
    readonly head?: never;
    readonly patch?: never;
    readonly trace?: never;
  };
  readonly '/categories/{id}': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly get?: never;
    readonly put?: never;
    readonly post?: never;
    /** Delete a category that no product uses */
    readonly delete: operations['CategoriesController_remove'];
    readonly options?: never;
    readonly head?: never;
    /** Rename a category */
    readonly patch: operations['CategoriesController_rename'];
    readonly trace?: never;
  };
  readonly '/health': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly get: operations['HealthController_liveness'];
    readonly put?: never;
    readonly post?: never;
    readonly delete?: never;
    readonly options?: never;
    readonly head?: never;
    readonly patch?: never;
    readonly trace?: never;
  };
  readonly '/me': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    /** The signed-in person, their business and what their role may do */
    readonly get: operations['MeController_me'];
    readonly put?: never;
    readonly post?: never;
    readonly delete?: never;
    readonly options?: never;
    readonly head?: never;
    readonly patch?: never;
    readonly trace?: never;
  };
  readonly '/platform/operator/auth/login': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly get?: never;
    readonly put?: never;
    /**
     * Operator sign-in, step 1: email and password
     * @description Returns a PENDING session token and what to do next: change the temporary password, enrol an authenticator, or enter a code. The token works only for that step. Rate limited with progressive delays.
     */
    readonly post: operations['OperatorAuthController_login'];
    readonly delete?: never;
    readonly options?: never;
    readonly head?: never;
    readonly patch?: never;
    readonly trace?: never;
  };
  readonly '/platform/operator/auth/logout': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly get?: never;
    readonly put?: never;
    /**
     * End this session
     * @description Needs an operator session token: `Authorization: Bearer ops.…`. A business access token is not accepted.
     */
    readonly post: operations['OperatorAuthController_logout'];
    readonly delete?: never;
    readonly options?: never;
    readonly head?: never;
    readonly patch?: never;
    readonly trace?: never;
  };
  readonly '/platform/operator/auth/mfa/enrol': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly get?: never;
    readonly put?: never;
    /**
     * Start authenticator enrolment
     * @description Needs an operator session token: `Authorization: Bearer ops.…`. A business access token is not accepted. Returns the TOTP secret and otpauth URI once. Calling again replaces the unconfirmed secret.
     */
    readonly post: operations['OperatorAuthController_startEnrolment'];
    readonly delete?: never;
    readonly options?: never;
    readonly head?: never;
    readonly patch?: never;
    readonly trace?: never;
  };
  readonly '/platform/operator/auth/mfa/enrol/confirm': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly get?: never;
    readonly put?: never;
    /**
     * Confirm enrolment with a code from the authenticator
     * @description Needs an operator session token: `Authorization: Bearer ops.…`. A business access token is not accepted. Activates MFA, returns the ACTIVE session token (replacing the pending one) and one-time recovery codes, shown once.
     */
    readonly post: operations['OperatorAuthController_confirmEnrolment'];
    readonly delete?: never;
    readonly options?: never;
    readonly head?: never;
    readonly patch?: never;
    readonly trace?: never;
  };
  readonly '/platform/operator/auth/mfa/verify': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly get?: never;
    readonly put?: never;
    /**
     * Operator sign-in, step 2: authenticator code or recovery code
     * @description Needs an operator session token: `Authorization: Bearer ops.…`. A business access token is not accepted. Returns the ACTIVE session token. A code works once; five wrong codes end the pending session. A RECOVERY code instead returns status mfa_enrolment_required: the authenticator is discarded and a new one must be enrolled.
     */
    readonly post: operations['OperatorAuthController_verifyMfa'];
    readonly delete?: never;
    readonly options?: never;
    readonly head?: never;
    readonly patch?: never;
    readonly trace?: never;
  };
  readonly '/platform/operator/auth/password/change': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly get?: never;
    readonly put?: never;
    /**
     * Change the operator password
     * @description Needs an operator session token: `Authorization: Bearer ops.…`. A business access token is not accepted. Ends every session of this operator: sign in again with the new password.
     */
    readonly post: operations['OperatorAuthController_changePassword'];
    readonly delete?: never;
    readonly options?: never;
    readonly head?: never;
    readonly patch?: never;
    readonly trace?: never;
  };
  readonly '/platform/operator/auth/sessions/revoke-all': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly get?: never;
    readonly put?: never;
    /**
     * End every session of this operator, including this one
     * @description Needs an operator session token: `Authorization: Bearer ops.…`. A business access token is not accepted.
     */
    readonly post: operations['OperatorAuthController_revokeAll'];
    readonly delete?: never;
    readonly options?: never;
    readonly head?: never;
    readonly patch?: never;
    readonly trace?: never;
  };
  readonly '/platform/operator/me': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    /**
     * The signed-in operator and how far the sign-in has got
     * @description Needs an operator session token: `Authorization: Bearer ops.…`. A business access token is not accepted.
     */
    readonly get: operations['OperatorAuthController_me'];
    readonly put?: never;
    readonly post?: never;
    readonly delete?: never;
    readonly options?: never;
    readonly head?: never;
    readonly patch?: never;
    readonly trace?: never;
  };
  readonly '/platform/operator/registration-invites': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    /**
     * List registration invitations (newest first; never the codes)
     * @description Needs an operator session token: `Authorization: Bearer ops.…`. A business access token is not accepted.
     */
    readonly get: operations['OperatorInvitesController_list'];
    readonly put?: never;
    /**
     * Generate a registration code for a new business owner
     * @description Needs an operator session token: `Authorization: Bearer ops.…`. A business access token is not accepted. The code is in this response only (Cache-Control: no-store) and can never be retrieved again.
     */
    readonly post: operations['OperatorInvitesController_create'];
    readonly delete?: never;
    readonly options?: never;
    readonly head?: never;
    readonly patch?: never;
    readonly trace?: never;
  };
  readonly '/platform/operator/registration-invites/{id}': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    /**
     * One registration invitation (never the code)
     * @description Needs an operator session token: `Authorization: Bearer ops.…`. A business access token is not accepted.
     */
    readonly get: operations['OperatorInvitesController_detail'];
    readonly put?: never;
    readonly post?: never;
    readonly delete?: never;
    readonly options?: never;
    readonly head?: never;
    readonly patch?: never;
    readonly trace?: never;
  };
  readonly '/platform/operator/registration-invites/{id}/revoke': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly get?: never;
    readonly put?: never;
    /**
     * Revoke an unused registration invitation
     * @description Needs an operator session token: `Authorization: Bearer ops.…`. A business access token is not accepted. Only an unused, unexpired invitation can be revoked (409 otherwise).
     */
    readonly post: operations['OperatorInvitesController_revoke'];
    readonly delete?: never;
    readonly options?: never;
    readonly head?: never;
    readonly patch?: never;
    readonly trace?: never;
  };
  readonly '/products': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    /**
     * List and search products
     * @description Ordered by name (exact matches first when `q` is given). `q` matches name, SKU and barcode, ignoring letter case. Archived products are hidden unless `archived` is `include` or `only`. Page with `cursor` from the previous response. Quantities and factors (`reorderLevelBase`, `units[].factor`) are exact decimal strings, e.g. "0.25"; prices are integers in minor units. (The sync API keeps its older numeric contract.)
     */
    readonly get: operations['ProductCatalogueController_list'];
    readonly put?: never;
    /** Create a product with its units (client-generated id) */
    readonly post: operations['ProductsController_create'];
    readonly delete?: never;
    readonly options?: never;
    readonly head?: never;
    readonly patch?: never;
    readonly trace?: never;
  };
  readonly '/products/{id}': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    /** One product with its units (archived products stay readable) */
    readonly get: operations['ProductCatalogueController_get'];
    readonly put?: never;
    readonly post?: never;
    /** Delete (archive) a product; its history is kept */
    readonly delete: operations['ProductsController_remove'];
    readonly options?: never;
    readonly head?: never;
    /** Edit product fields */
    readonly patch: operations['ProductsController_update'];
    readonly trace?: never;
  };
  readonly '/products/{id}/convert': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    /**
     * Convert a quantity between two units of one product
     * @description Exact decimal arithmetic (6 places, half-up). `from` and `to` are unit ids or names. Factors belong to the product: there is no conversion between different products.
     */
    readonly get: operations['ProductCatalogueController_convert'];
    readonly put?: never;
    readonly post?: never;
    readonly delete?: never;
    readonly options?: never;
    readonly head?: never;
    readonly patch?: never;
    readonly trace?: never;
  };
  readonly '/products/{id}/photo': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    /** The product photo (needs the same bearer token as the API) */
    readonly get: operations['ProductCatalogueController_getPhoto'];
    /**
     * Upload the product photo (the image itself as the request body)
     * @description JPEG, PNG or WebP, up to MEDIA_MAX_BYTES. The file content must match its type.
     */
    readonly put: operations['ProductCatalogueController_putPhoto'];
    readonly post?: never;
    /** Remove the product photo */
    readonly delete: operations['ProductCatalogueController_removePhoto'];
    readonly options?: never;
    readonly head?: never;
    readonly patch?: never;
    readonly trace?: never;
  };
  readonly '/products/{id}/restore': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly get?: never;
    readonly put?: never;
    /** Bring an archived product back */
    readonly post: operations['ProductCatalogueController_restore'];
    readonly delete?: never;
    readonly options?: never;
    readonly head?: never;
    readonly patch?: never;
    readonly trace?: never;
  };
  readonly '/products/{id}/units': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    /** The active units of a product, smallest factor first */
    readonly get: operations['ProductCatalogueController_units'];
    /** Replace the units of a product */
    readonly put: operations['ProductsController_units'];
    readonly post?: never;
    readonly delete?: never;
    readonly options?: never;
    readonly head?: never;
    readonly patch?: never;
    readonly trace?: never;
  };
  readonly '/products/bulk': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly get?: never;
    readonly put?: never;
    /**
     * Create several products with their units in one request
     * @description Body { products } with 1 to 100 products, each with client-generated product and unit ids. Invalid input is refused as a whole (400, nothing created). A product whose name, SKU or barcode is already taken is left out and listed in `rejected`; the others are created. Sending the same ids again changes nothing and lists them in `created`.
     */
    readonly post: operations['ProductsController_createMany'];
    readonly delete?: never;
    readonly options?: never;
    readonly head?: never;
    readonly patch?: never;
    readonly trace?: never;
  };
  readonly '/products/from-catalogue': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly get?: never;
    readonly put?: never;
    /**
     * Add several products from the seeded catalogue in one request
     * @description All or nothing. Each item carries a client-generated product `id`, so repeating the request changes nothing (`status: exists`). A product whose name is already in use is skipped with `status: duplicate_name`. `reorderLevelBase` is an exact decimal string (a JSON number is refused).
     */
    readonly post: operations['ProductCatalogueController_fromCatalogue'];
    readonly delete?: never;
    readonly options?: never;
    readonly head?: never;
    readonly patch?: never;
    readonly trace?: never;
  };
  readonly '/purchase-orders/{id}': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly get?: never;
    /**
     * Create or update a purchase order
     * @description A new order is `draft` or `sent`. `draft` → `sent` → `received`; a draft or sent order can be `cancelled`; nothing goes back, and a received or cancelled order cannot be changed (409 with `details[0].rule` `invalid_status_transition`, `order_closed` or `supplier_fixed`). A sent or received order needs a line; each line names a product of the business and one of its units, once (400).
     */
    readonly put: operations['SuppliersController_purchaseOrder'];
    readonly post?: never;
    readonly delete?: never;
    readonly options?: never;
    readonly head?: never;
    readonly patch?: never;
    readonly trace?: never;
  };
  readonly '/push/subscriptions': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly get?: never;
    readonly put?: never;
    /**
     * Register this browser's web push subscription
     * @description Send the browser's PushSubscription (endpoint and keys). Registering the same endpoint again updates it and re-activates it; it never creates a duplicate. The subscription belongs to the signed-in user. The endpoint and keys are never returned. Whether pushes are actually delivered depends on the server having a push provider set up; registration works either way.
     */
    readonly post: operations['PushSubscriptionsController_register'];
    readonly delete?: never;
    readonly options?: never;
    readonly head?: never;
    readonly patch?: never;
    readonly trace?: never;
  };
  readonly '/push/subscriptions/{id}': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly get?: never;
    readonly put?: never;
    readonly post?: never;
    /**
     * Revoke one of your own push subscriptions
     * @description Stops pushes to that browser. Another user's or another business's subscription is a 404. Repeating it is accepted.
     */
    readonly delete: operations['PushSubscriptionsController_revoke'];
    readonly options?: never;
    readonly head?: never;
    readonly patch?: never;
    readonly trace?: never;
  };
  readonly '/ready': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly get: operations['HealthController_ready'];
    readonly put?: never;
    readonly post?: never;
    readonly delete?: never;
    readonly options?: never;
    readonly head?: never;
    readonly patch?: never;
    readonly trace?: never;
  };
  readonly '/reports/export.csv': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    /**
     * CSV export: summary, stock, stock-value, sales, movers, waste, margin or weekly
     * @description UTF-8 with a byte-order mark; text cells that could start a spreadsheet formula get a leading apostrophe. kind=stock and kind=stock-value need no dates; kind=weekly takes weekOf; the others take from and to (at most 366 days). The sales export is streamed. Money figures are exact (integer minor units, cumulative half-up rounding per delivery batch, D-005) and cover only what has a recorded cost: see the coverage fields. Owner and Manager only.
     */
    readonly get: operations['ReportsController_exportCsv'];
    readonly put?: never;
    readonly post?: never;
    readonly delete?: never;
    readonly options?: never;
    readonly head?: never;
    readonly patch?: never;
    readonly trace?: never;
  };
  readonly '/reports/margin': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    /**
     * Gross margin with its cost coverage
     * @description from and to are local calendar days (YYYY-MM-DD) in the business time zone, both included; at most 366 days. Gross margin = revenue minus cost of goods sold, over the sales whose every draw has a known cost. Sales with any unknown cost are reported separately with their revenue and are never inside the margin. The response always carries coverageBps (share of sales value costed) and `complete`. A sale recorded before the delivery that covers it is costed from that delivery. Money figures are exact (integer minor units, cumulative half-up rounding per delivery batch, D-005) and cover only what has a recorded cost: see the coverage fields. Owner and Manager only.
     */
    readonly get: operations['ReportsController_margin'];
    readonly put?: never;
    readonly post?: never;
    readonly delete?: never;
    readonly options?: never;
    readonly head?: never;
    readonly patch?: never;
    readonly trace?: never;
  };
  readonly '/reports/movers': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    /**
     * Top sellers and slow movers for a date range
     * @description from and to are local calendar days (YYYY-MM-DD) in the business time zone, both included; at most 366 days. Ranked by sales value in the range (quantities of different products are in different units). Ties break by quantity, then name, then id. Slow movers are products that hold stock now, fewest sales first; products with no sales lead. Money figures are exact (integer minor units, cumulative half-up rounding per delivery batch, D-005) and cover only what has a recorded cost: see the coverage fields. Owner and Manager only.
     */
    readonly get: operations['ReportsController_movers'];
    readonly put?: never;
    readonly post?: never;
    readonly delete?: never;
    readonly options?: never;
    readonly head?: never;
    readonly patch?: never;
    readonly trace?: never;
  };
  readonly '/reports/sales': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    /**
     * Sales totals for a date range
     * @description from and to are local calendar days (YYYY-MM-DD) in the business time zone, both included; at most 366 days. Sum of the recorded sale totals dated in the range by the sale's own time, in the business time zone; sales that were voided are left out of the totals and counted separately, so the report reconciles with the sale records. Money figures are exact (integer minor units, cumulative half-up rounding per delivery batch, D-005) and cover only what has a recorded cost: see the coverage fields. Owner and Manager only.
     */
    readonly get: operations['ReportsController_sales'];
    readonly put?: never;
    readonly post?: never;
    readonly delete?: never;
    readonly options?: never;
    readonly head?: never;
    readonly patch?: never;
    readonly trace?: never;
  };
  readonly '/reports/stock-value': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    /**
     * Value of stock on hand
     * @description Per product, the exact cost still held in batches that have a recorded cost. Stock with no recorded cost (delivered without a cost, or found) is shown as a quantity, never as a value; stock sold beyond recorded stock is shown as short. `complete` is true only when nothing is unvalued or short. Money figures are exact (integer minor units, cumulative half-up rounding per delivery batch, D-005) and cover only what has a recorded cost: see the coverage fields. Owner and Manager only.
     */
    readonly get: operations['ReportsController_stockValue'];
    readonly put?: never;
    readonly post?: never;
    readonly delete?: never;
    readonly options?: never;
    readonly head?: never;
    readonly patch?: never;
    readonly trace?: never;
  };
  readonly '/reports/summary': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    /**
     * Sales, movers, waste and reorder figures for a date range
     * @description from and to are local calendar days (YYYY-MM-DD) in the business time zone, both included; at most 366 days. Also carries grossProfitMinor, marginPct, wasteValueMinor and stockValueMinor at the top level. grossProfitMinor and marginPct cover costed sales only and are absent when no figure can be given (see margin.coverageBps). wasteValueMinor is the known cost of spoilage, downward adjustments and count shortfalls. Money figures are exact (integer minor units, cumulative half-up rounding per delivery batch, D-005) and cover only what has a recorded cost: see the coverage fields. Owner and Manager only.
     */
    readonly get: operations['ReportsController_summary'];
    readonly put?: never;
    readonly post?: never;
    readonly delete?: never;
    readonly options?: never;
    readonly head?: never;
    readonly patch?: never;
    readonly trace?: never;
  };
  readonly '/reports/waste': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    /**
     * Waste by recorded reason for a date range
     * @description from and to are local calendar days (YYYY-MM-DD) in the business time zone, both included; at most 366 days. Quantities by recorded reason, from spoilage records and from negative stock adjustments. Money figures are exact (integer minor units, cumulative half-up rounding per delivery batch, D-005) and cover only what has a recorded cost: see the coverage fields. Owner and Manager only.
     */
    readonly get: operations['ReportsController_waste'];
    readonly put?: never;
    readonly post?: never;
    readonly delete?: never;
    readonly options?: never;
    readonly head?: never;
    readonly patch?: never;
    readonly trace?: never;
  };
  readonly '/reports/weekly': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    /**
     * Weekly business summary
     * @description The business week is Monday to Sunday in local days of the business time zone. `weekOf` is any local date in the week wanted; without it the last completed week is used. Reorder items are the position at generation time. Money figures are exact (integer minor units, cumulative half-up rounding per delivery batch, D-005) and cover only what has a recorded cost: see the coverage fields. Owner and Manager only.
     */
    readonly get: operations['ReportsController_weekly'];
    readonly put?: never;
    readonly post?: never;
    readonly delete?: never;
    readonly options?: never;
    readonly head?: never;
    readonly patch?: never;
    readonly trace?: never;
  };
  readonly '/staff': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    /** List the people in this business */
    readonly get: operations['StaffController_list'];
    readonly put?: never;
    /**
     * Add a person to the business directly (D-073)
     * @description Creates the account straight away with a temporary password the owner or manager chooses and hands over. The person signs in with their email or phone and that password, and must choose their own password before anything else works (403 password_change_required). Owner and manager add attendants; only the owner adds managers (403 otherwise, audited). An email or phone already in use answers 409.
     */
    readonly post: operations['StaffController_create'];
    readonly delete?: never;
    readonly options?: never;
    readonly head?: never;
    readonly patch?: never;
    readonly trace?: never;
  };
  readonly '/staff/{id}': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly get?: never;
    readonly put?: never;
    readonly post?: never;
    readonly delete?: never;
    readonly options?: never;
    readonly head?: never;
    /**
     * Rename, promote, demote, deactivate or reactivate a staff member
     * @description Owner and manager manage attendants. Only the owner manages managers or changes anyone’s role. Nobody changes their own role, and the owner account cannot be changed here. Refused attempts return 403 and are recorded in the audit log. Deactivating signs the person out of every device at once.
     */
    readonly patch: operations['StaffController_update'];
    readonly trace?: never;
  };
  readonly '/staff/{id}/reset-code': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly get?: never;
    readonly put?: never;
    /**
     * Issue a one-time password-reset code for a staff member
     * @description Same authority as editing that person. The code is shown once; the person uses it at POST /auth/reset-password.
     */
    readonly post: operations['StaffController_resetCode'];
    readonly delete?: never;
    readonly options?: never;
    readonly head?: never;
    readonly patch?: never;
    readonly trace?: never;
  };
  readonly '/staff/invites': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    /** List invites (never includes the codes) */
    readonly get: operations['InviteController_list'];
    readonly put?: never;
    /**
     * Invite a staff member
     * @description Owner or manager may invite an attendant. Only the owner may invite a manager; a manager trying to is refused (403) and the attempt is recorded in the audit log. The code is returned once and stored only as a hash.
     */
    readonly post: operations['InviteController_create'];
    readonly delete?: never;
    readonly options?: never;
    readonly head?: never;
    readonly patch?: never;
    readonly trace?: never;
  };
  readonly '/staff/invites/{id}': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly get?: never;
    readonly put?: never;
    readonly post?: never;
    /**
     * Revoke an unused invite
     * @description This only cancels an invite code; it deletes no business data.
     */
    readonly delete: operations['InviteController_revoke'];
    readonly options?: never;
    readonly head?: never;
    readonly patch?: never;
    readonly trace?: never;
  };
  readonly '/stock': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    /** Stock of every product, replayed from the events */
    readonly get: operations['StockController_list'];
    readonly put?: never;
    readonly post?: never;
    readonly delete?: never;
    readonly options?: never;
    readonly head?: never;
    readonly patch?: never;
    readonly trace?: never;
  };
  readonly '/stock/{productId}/batches': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    /** The batches of one product, first expiry first */
    readonly get: operations['StockController_batches'];
    readonly put?: never;
    readonly post?: never;
    readonly delete?: never;
    readonly options?: never;
    readonly head?: never;
    readonly patch?: never;
    readonly trace?: never;
  };
  readonly '/stock/{productId}/batches/{batchId}/approve-expired': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly get?: never;
    readonly put?: never;
    /**
     * Approve the sale of an expired batch (Owner and Manager only)
     * @description Until a Manager or Owner approves it, a sale is never allocated from a batch whose expiry date has passed (in the business's time zone); the sale is still recorded and flagged `expired_stock`. The approval is stored with the approving user and the quantity left, and writes an audit entry. It does not change the expiry date or any event. A sale dated more than 24 hours before the server received it is judged on the day it was received, so it cannot use a batch that had expired by then without this approval. Repeating it returns the existing approval. Spoilage, adjustments and counts can still remove expired stock without approval.
     */
    readonly post: operations['StockController_approveExpired'];
    readonly delete?: never;
    readonly options?: never;
    readonly head?: never;
    readonly patch?: never;
    readonly trace?: never;
  };
  readonly '/stock/{productId}/movements': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    /**
     * Every stock movement of one product, in replay order
     * @description Owner and Manager get the full history. An Attendant gets a restricted operational history: only sales, voids, deliveries and spoilage, without adjustments, counts or variance, without user, device, sequence, note or flag details, and without any cost. Deliveries, sales, voids, spoilage, adjustments and counts with the server-computed change, the FEFO batch allocations of each removal, and for a count the expected stock and variance at its replay position. Quantities are exact decimal strings in base units. Cost fields are removed for roles without cost.view. Without `limit` every movement is returned. With `limit` only the newest that many are, oldest first; send the first `eventId` received as `before` for the ones older than it.
     */
    readonly get: operations['StockController_movements'];
    readonly put?: never;
    readonly post?: never;
    readonly delete?: never;
    readonly options?: never;
    readonly head?: never;
    readonly patch?: never;
    readonly trace?: never;
  };
  readonly '/stock/counts': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    /**
     * Counts sent for review
     * @description Owners and Managers: the business's counts. Attendants: their own only. A count awaiting confirmation carries `stale`, `staleReasons` and each line's `changesSinceCount`, computed now by the server; `staleThresholdHours` is the server's central setting (24 hours).
     */
    readonly get: operations['StockController_listCounts'];
    readonly put?: never;
    /**
     * Send a finished count for an Owner or Manager to confirm
     * @description The counter is the signed-in person: a `countedByUserId` naming anyone else is refused (403 `user_mismatch`), and a `businessId` other than the session's (403 `wrong_business`). Quantities are exact decimal strings (at most 6 decimal places). At most 1,000 lines (counted products) per count. Idempotent by count id: the same count again returns the stored review; the same id with different content is refused (409 `idempotency_conflict`) and the original kept. Stock is not changed.
     */
    readonly post: operations['StockController_submitCount'];
    readonly delete?: never;
    readonly options?: never;
    readonly head?: never;
    readonly patch?: never;
    readonly trace?: never;
  };
  readonly '/stock/counts/{id}': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    /**
     * One count sent for review
     * @description Visible to the person who counted it and to Owners and Managers of the business. Anyone else gets 404.
     */
    readonly get: operations['StockController_getCount'];
    readonly put?: never;
    readonly post?: never;
    readonly delete?: never;
    readonly options?: never;
    readonly head?: never;
    readonly patch?: never;
    readonly trace?: never;
  };
  readonly '/stock/counts/{id}/confirm': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly get?: never;
    readonly put?: never;
    /**
     * Confirm a count: set stock to what was counted
     * @description Posts one count event per line (author = the confirmer, `countedByUserId` = the counter, time = when the line was counted) with deterministic ids, so confirming again changes nothing and returns the review. A returned count cannot be confirmed (409). A stale count is refused with 409 `stale_count_unacknowledged` unless `acknowledgeChangesSinceCount` is true.
     */
    readonly post: operations['StockController_confirmCount'];
    readonly delete?: never;
    readonly options?: never;
    readonly head?: never;
    readonly patch?: never;
    readonly trace?: never;
  };
  readonly '/stock/counts/{id}/return': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly get?: never;
    readonly put?: never;
    /**
     * Send a count back to the person who made it, with a reason
     * @description Stock is not changed. A confirmed count cannot be returned (409).
     */
    readonly post: operations['StockController_returnCount'];
    readonly delete?: never;
    readonly options?: never;
    readonly head?: never;
    readonly patch?: never;
    readonly trace?: never;
  };
  readonly '/stock/counts/{sessionId}/variance': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    /**
     * Variance of a stock-count session (Owners and Managers)
     * @description For each count in the session: what the server replayed as on hand at that count's replay position (occurredAt, id), the counted quantity and the variance. Quantities are exact decimal strings in base units. `reportedExpectedBase` is what the device said; it is recorded, never used. Expected stock and variance are not shown to Attendants (403).
     */
    readonly get: operations['StockController_countVariance'];
    readonly put?: never;
    readonly post?: never;
    readonly delete?: never;
    readonly options?: never;
    readonly head?: never;
    readonly patch?: never;
    readonly trace?: never;
  };
  readonly '/suppliers/{id}': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly get?: never;
    /** Create or update a supplier */
    readonly put: operations['SuppliersController_supplier'];
    readonly post?: never;
    readonly delete?: never;
    readonly options?: never;
    readonly head?: never;
    readonly patch?: never;
    readonly trace?: never;
  };
  readonly '/suppliers/cost-history': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    /** Cost per base unit of each delivery (empty without cost.view) */
    readonly get: operations['SuppliersController_costHistory'];
    readonly put?: never;
    readonly post?: never;
    readonly delete?: never;
    readonly options?: never;
    readonly head?: never;
    readonly patch?: never;
    readonly trace?: never;
  };
  readonly '/sync/conflicts': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    /** The flags raised by sync, newest first */
    readonly get: operations['SyncController_conflicts'];
    readonly put?: never;
    readonly post?: never;
    readonly delete?: never;
    readonly options?: never;
    readonly head?: never;
    readonly patch?: never;
    readonly trace?: never;
  };
  readonly '/sync/conflicts/{id}/resolve': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly get?: never;
    readonly put?: never;
    /** Resolve a sync conflict (accept, set stock, or undo the sale) */
    readonly post: operations['SyncController_resolve'];
    readonly delete?: never;
    readonly options?: never;
    readonly head?: never;
    readonly patch?: never;
    readonly trace?: never;
  };
  readonly '/sync/events': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly get?: never;
    readonly put?: never;
    /**
     * Push stock events recorded on a device
     * @description Idempotent by event id: the same event again is returned in `duplicates`, never an error. The same id with different content is refused as `idempotency_conflict` (the original is kept and the attempt is audited). Each event is checked on its own; an invalid or forbidden one is returned in `rejected` and the rest are still stored. The user, device and business come from the session. The server assigns each stored event a per-business `seq` (ingestion order, used by cursors). Stock is replayed in business-time order `(occurredAt, id)`, not `seq`; a `sale_void` is replayed after the sale it reverses even if its own time is earlier. An event dated before a count of the same product that was stored earlier is applied and flagged `out_of_order`. Events are never changed.
     */
    readonly post: operations['SyncController_push'];
    readonly delete?: never;
    readonly options?: never;
    readonly head?: never;
    readonly patch?: never;
    readonly trace?: never;
  };
  readonly '/sync/pull': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    /**
     * Snapshot, or only what changed since an earlier pull, of products, stock, batches, conflicts, suppliers and users
     * @description Without `since` the response is the full snapshot (`full: true`). Send the `changeCursor` of an earlier response as `since` to get only products (with units), suppliers, purchase orders and flags that changed after it (`full: false`); stock, batches and users are always complete. Archived products arrive with `deletedAt`. Cost fields are removed for roles without cost.view.
     */
    readonly get: operations['SyncController_pull'];
    readonly put?: never;
    readonly post?: never;
    readonly delete?: never;
    readonly options?: never;
    readonly head?: never;
    readonly patch?: never;
    readonly trace?: never;
  };
}
export type webhooks = Record<string, never>;
export interface components {
  schemas: {
    readonly AcceptInviteDto: {
      /** @description The invite code the owner or manager gave you. */
      readonly code: string;
      /**
       * Format: uuid
       * @description The deviceId returned by an earlier sign-in on this device, to keep one device.
       */
      readonly deviceId?: string;
      /** @example Shop phone */
      readonly deviceLabel?: string;
      /** @example Amaka Obi */
      readonly displayName: string;
      /**
       * @description Provide an email, a phone number, or both.
       * @example amaka@example.com
       */
      readonly email?: string;
      /**
       * Format: password
       * @description Not trimmed. Rejected if too short, too common or similar to the account.
       */
      readonly password: string;
      /**
       * @description E.164 format
       * @example +2348012345678
       */
      readonly phone?: string;
    };
    readonly AuditEntryDto: {
      /** @description What happened, e.g. auth.signed_in, staff.created, product.updated. */
      readonly action: string;
      /** @description Who did it (null for an unknown or signed-out caller). */
      readonly actor: components['schemas']['AuditPersonDto'] | null;
      /** Format: date-time */
      readonly at: string;
      /** @description Safe details (ids, field names, counts, reasons); never personal data or secrets. */
      readonly details: {
        readonly [key: string]: string | number | boolean;
      };
      /** Format: uuid */
      readonly id: string;
      /** @enum {string} */
      readonly outcome: 'success' | 'denied';
      /** @description The person it was done to, if any. */
      readonly target: components['schemas']['AuditPersonDto'] | null;
    };
    readonly AuditPageDto: {
      readonly entries: readonly components['schemas']['AuditEntryDto'][];
      readonly page: number;
      readonly pageSize: number;
      readonly total: number;
    };
    readonly AuditPersonDto: {
      /** Format: uuid */
      readonly id: string;
      readonly name: string;
    };
    readonly BusinessDto: {
      /**
       * @description Fixed at sign-up; money is stored in minor units.
       * @enum {string}
       */
      readonly currency: 'NGN' | 'GHS' | 'GBP' | 'USD' | 'EUR';
      /** Format: uuid */
      readonly id: string;
      readonly name: string;
      /** @example Africa/Lagos */
      readonly timezone: string;
    };
    readonly ChangePasswordDto: {
      /** Format: password */
      readonly currentPassword: string;
      /**
       * Format: password
       * @description Not trimmed. Rejected if too short, too common or similar to the account.
       */
      readonly newPassword: string;
    };
    readonly CreatedRegistrationInviteDto: {
      /** @description The registration code. Returned ONCE, here only (Cache-Control: no-store); the server keeps just its SHA-256 and can never show it again. If it is lost, create a new invitation and revoke this one. */
      readonly code: string;
      /** Format: date-time */
      readonly createdAt: string;
      /** @description The only address that can register with this invitation. */
      readonly email: string;
      /** Format: date-time */
      readonly expiresAt: string;
      /** Format: uuid */
      readonly id: string;
      /** @description Handle of the operator who issued it. */
      readonly issuedBy: string;
      readonly note: string;
      /** Format: date-time */
      readonly revokedAt: Record<string, never> | null;
      /** @enum {string} */
      readonly status: 'UNUSED' | 'USED' | 'EXPIRED' | 'REVOKED';
      /** Format: date-time */
      readonly usedAt: Record<string, never> | null;
    };
    readonly CreateInviteDto: {
      /** @example Amaka Obi */
      readonly inviteeName?: string;
      /**
       * @description Only the owner can invite a manager.
       * @enum {string}
       */
      readonly role: 'manager' | 'attendant';
    };
    readonly CreateRegistrationInviteDto: {
      /** @example amaka@example.com */
      readonly email: string;
      /** @description Label shown in the list; never a secret. */
      readonly note?: string;
      /** @default 14 */
      readonly validityDays: number;
    };
    readonly CreateStaffDto: {
      /** @example Amaka Obi */
      readonly displayName: string;
      /**
       * @description Provide an email address, a phone number, or both.
       * @example amaka@example.com
       */
      readonly email?: string;
      /**
       * @description E.164 format
       * @example +2348012345678
       */
      readonly phone?: string;
      /**
       * @description Only the owner can add a manager (admin).
       * @enum {string}
       */
      readonly role: 'manager' | 'attendant';
      /**
       * Format: password
       * @description Temporary password the owner or admin gives the person (same rules as any password). The person must replace it at first sign-in.
       */
      readonly temporaryPassword: string;
    };
    readonly ErrorDetailDto: {
      /**
       * Format: uuid
       * @description Only with rule `duplicate_name`: the product that already has the name.
       */
      readonly existingProductId?: string;
      /**
       * @description Dotted path of the invalid field.
       * @example items.0.quantity
       */
      readonly field: string;
      /** @example quantity must be a positive number */
      readonly message: string;
      /**
       * @description Machine-readable rule that failed.
       * @example isPositive
       */
      readonly rule: string;
    };
    readonly ErrorResponseDto: {
      /**
       * @description Stable machine-readable error code. Clients branch on this, never on message.
       * @example validation_failed
       * @enum {string}
       */
      readonly code:
        | 'bad_request'
        | 'validation_failed'
        | 'unauthenticated'
        | 'invalid_credentials'
        | 'forbidden'
        | 'password_change_required'
        | 'user_mismatch'
        | 'wrong_business'
        | 'account_deactivated'
        | 'not_found'
        | 'method_not_allowed'
        | 'invalid_code'
        | 'code_expired'
        | 'code_used'
        | 'conflict'
        | 'idempotency_conflict'
        | 'stale_count_unacknowledged'
        | 'immutable_record'
        | 'payload_too_large'
        | 'unsupported_media_type'
        | 'invalid_reference'
        | 'constraint_violation'
        | 'rate_limited'
        | 'internal_error'
        | 'service_unavailable';
      readonly details?: readonly components['schemas']['ErrorDetailDto'][];
      /** @example Some of the information sent is not valid. */
      readonly message: string;
      /**
       * @description Correlation id, also returned in the x-request-id header. Quote it to support.
       * @example 3f1d6a1e-9f0b-4a54-b7a2-0c8c2f6a9d11
       */
      readonly requestId: string;
    };
    readonly GoogleRegisterDto: {
      /** @example Mama Put Foods */
      readonly businessName: string;
      /** @enum {string} */
      readonly currency: 'NGN' | 'GHS' | 'GBP' | 'USD' | 'EUR';
      /**
       * Format: uuid
       * @description The deviceId returned by an earlier sign-in on this device, to keep one device.
       */
      readonly deviceId?: string;
      /** @example Shop phone */
      readonly deviceLabel?: string;
      /** @description The ID token (credential) Google Identity Services gave the browser. It is checked against Google’s keys, this server’s client id and expiry, and must carry a verified email. */
      readonly idToken: string;
      /**
       * @description IANA zone; expiry and daily logic use it.
       * @example Africa/Lagos
       */
      readonly timezone: string;
    };
    readonly GoogleSignInDto: {
      /**
       * Format: uuid
       * @description The deviceId returned by an earlier sign-in on this device, to keep one device.
       */
      readonly deviceId?: string;
      /** @example Shop phone */
      readonly deviceLabel?: string;
      /** @description The ID token (credential) Google Identity Services gave the browser. It is checked against Google’s keys, this server’s client id and expiry, and must carry a verified email. */
      readonly idToken: string;
    };
    readonly InviteCreatedDto: {
      /** @description Shown once. Share it with the person (for example on WhatsApp). */
      readonly code: string;
      /** Format: date-time */
      readonly expiresAt: string;
      /** Format: uuid */
      readonly id: string;
      readonly inviteeName: string | null;
      /** @enum {string} */
      readonly role: 'manager' | 'attendant';
    };
    readonly InviteDto: {
      /** Format: date-time */
      readonly createdAt: string;
      /** Format: date-time */
      readonly expiresAt: string;
      /** Format: uuid */
      readonly id: string;
      readonly inviteeName: string | null;
      /** @enum {string} */
      readonly role: 'manager' | 'attendant';
      /** @enum {string} */
      readonly status: 'pending' | 'accepted' | 'revoked' | 'expired';
    };
    readonly LivenessDto: {
      /** @enum {string} */
      readonly status: 'ok';
    };
    readonly LoginDto: {
      /**
       * Format: uuid
       * @description The deviceId returned by an earlier sign-in on this device, to keep one device.
       */
      readonly deviceId?: string;
      /** @example Shop phone */
      readonly deviceLabel?: string;
      /**
       * @description Email address or phone number (E.164). Owners use email; staff may use either.
       * @example amaka@example.com
       */
      readonly identifier: string;
      /** Format: password */
      readonly password: string;
    };
    readonly MeDto: {
      readonly business: components['schemas']['BusinessDto'];
      /** @description What this role may do; use it to hide actions the person cannot use. */
      readonly permissions: readonly (
        | 'sale.record'
        | 'stock.in'
        | 'stock.spoilage'
        | 'stock.adjust'
        | 'count.enter'
        | 'count.request_review'
        | 'count.submit'
        | 'cost.view'
        | 'catalogue.write'
        | 'record.archive'
        | 'report.view'
        | 'data.export'
        | 'staff.manage_attendants'
        | 'staff.manage_managers'
        | 'business.settings'
      )[];
      readonly user: components['schemas']['MeUserDto'];
    };
    readonly MeUserDto: {
      readonly displayName: string;
      readonly email: string | null;
      /** Format: uuid */
      readonly id: string;
      /** @description D-073: true when the account was created by an owner or admin with a temporary password. Until the person changes it, every route except GET /me and POST /auth/change-password answers 403 password_change_required. */
      readonly mustChangePassword: boolean;
      readonly phone: string | null;
      /** @enum {string} */
      readonly role: 'owner' | 'manager' | 'attendant';
    };
    readonly OperatorChangePasswordDto: {
      /**
       * @description Required once an authenticator is enrolled (any active session): the current 6-digit code. Send this OR recoveryCode.
       * @example 123456
       */
      readonly code?: string;
      /** Format: password */
      readonly currentPassword: string;
      /**
       * Format: password
       * @description Same policy as business passwords.
       */
      readonly newPassword: string;
      /**
       * @description A one-time recovery code, instead of code.
       * @example a1b2-c3d4-e5f6
       */
      readonly recoveryCode?: string;
    };
    readonly OperatorEnrolmentConfirmedDto: {
      /**
       * Format: date-time
       * @description Hard end of the session.
       */
      readonly expiresAt: string;
      /**
       * Format: date-time
       * @description Ends sooner if the session is idle; each request extends it.
       */
      readonly idleExpiresAt: string;
      /** @description One-time recovery codes. Shown only now; store them safely. */
      readonly recoveryCodes: readonly string[];
      /** @description The new, fully authenticated session token. Replaces the pending token. */
      readonly sessionToken: string;
      /** @enum {string} */
      readonly status: 'active';
    };
    readonly OperatorLoginDto: {
      /** @example amaka@example.com */
      readonly email: string;
      /** Format: password */
      readonly password: string;
    };
    readonly OperatorLoginResponseDto: {
      /**
       * Format: date-time
       * @description This pending step must be finished before this time.
       */
      readonly expiresAt: string;
      /** @description Opaque bearer token (`ops.` + 43 characters). Send as `Authorization: Bearer <token>`. */
      readonly sessionToken: string;
      /**
       * @description What the operator must do next. The token only works for that step.
       * @enum {string}
       */
      readonly status: 'password_change_required' | 'mfa_enrolment_required' | 'mfa_required';
    };
    readonly OperatorMeDto: {
      readonly displayName: string;
      /** Format: date-time */
      readonly expiresAt: string;
      readonly handle: string;
      /** Format: date-time */
      readonly idleExpiresAt: string;
      /** Format: uuid */
      readonly operatorId: string;
      /** @enum {string} */
      readonly stage: 'password_change' | 'mfa_enrolment' | 'mfa_required' | 'active';
    };
    readonly OperatorMfaEnrolmentDto: {
      /** @description otpauth:// URI for an authenticator app or a QR code. Shown only now. */
      readonly otpauthUri: string;
      /** @description Base32 secret for manual entry. Shown only now. */
      readonly secret: string;
    };
    readonly OperatorMfaVerifyDto: {
      /**
       * @description The 6-digit code. Send this OR recoveryCode.
       * @example 123456
       */
      readonly code?: string;
      /**
       * @description One of the one-time recovery codes. Send this OR code.
       * @example a1b2-c3d4-e5f6
       */
      readonly recoveryCode?: string;
    };
    readonly OperatorMfaVerifyResponseDto: {
      /**
       * Format: date-time
       * @description Hard end of this session or step.
       */
      readonly expiresAt: string;
      /**
       * Format: date-time
       * @description Idle end (the same as expiresAt for a pending step).
       */
      readonly idleExpiresAt: string;
      /** @description The new session token. Replaces the pending token. */
      readonly sessionToken: string;
      /**
       * @description active after an authenticator code. mfa_enrolment_required after a RECOVERY code: the authenticator was discarded, so enrol a new one (POST /auth/mfa/enrol, then /auth/mfa/enrol/confirm) before using the dashboard.
       * @enum {string}
       */
      readonly status: 'active' | 'mfa_enrolment_required';
    };
    readonly OperatorTotpCodeDto: {
      /**
       * @description The 6-digit code from the authenticator app.
       * @example 123456
       */
      readonly code: string;
    };
    readonly ReadinessChecksDto: {
      /** @enum {string} */
      readonly database: 'up' | 'down';
      /** @enum {string} */
      readonly databaseRole: 'ok' | 'unsafe' | 'unknown';
      /** @enum {string} */
      readonly migrations: 'current' | 'pending' | 'unknown';
    };
    readonly ReadinessDto: {
      readonly checks: components['schemas']['ReadinessChecksDto'];
      /** @enum {string} */
      readonly status: 'ok' | 'unavailable';
    };
    readonly RefreshDto: {
      /** @description The refresh token from the last sign-in or refresh. */
      readonly refreshToken: string;
    };
    readonly RefreshResponseDto: {
      /** @description Short-lived JWT; send as `Authorization: Bearer <token>`. */
      readonly accessToken: string;
      /** Format: date-time */
      readonly accessTokenExpiresAt: string;
      /**
       * Format: uuid
       * @description Identifies this device. Store it and send it on the next sign-in.
       */
      readonly deviceId: string;
      /** @description What the current role may do (same list as GET /me). */
      readonly permissions: readonly (
        | 'sale.record'
        | 'stock.in'
        | 'stock.spoilage'
        | 'stock.adjust'
        | 'count.enter'
        | 'count.request_review'
        | 'count.submit'
        | 'cost.view'
        | 'catalogue.write'
        | 'record.archive'
        | 'report.view'
        | 'data.export'
        | 'staff.manage_attendants'
        | 'staff.manage_managers'
        | 'business.settings'
      )[];
      /** @description Single-use. Exchange it at POST /auth/refresh for a new pair; using it twice ends the session. */
      readonly refreshToken: string;
      /** Format: date-time */
      readonly refreshTokenExpiresAt: string;
      /** @enum {string} */
      readonly tokenType: 'Bearer';
      /** @description Who the person is now (role read at refresh). */
      readonly user: components['schemas']['SessionUserDto'];
    };
    readonly RegisterDto: {
      /** @example Mama Put Foods */
      readonly businessName: string;
      /** @enum {string} */
      readonly currency: 'NGN' | 'GHS' | 'GBP' | 'USD' | 'EUR';
      /**
       * Format: uuid
       * @description The deviceId returned by an earlier sign-in on this device, to keep one device.
       */
      readonly deviceId?: string;
      /** @example Shop phone */
      readonly deviceLabel?: string;
      /** @example amaka@example.com */
      readonly email: string;
      /** @example Amaka Obi */
      readonly ownerName: string;
      /**
       * Format: password
       * @description Not trimmed. Rejected if too short, too common or similar to the account.
       */
      readonly password: string;
      /** @description Optional (D-073: sign-up is open). A registration code issued by a platform operator is still accepted, checked and spent when given, so codes already handed out keep working. */
      readonly registrationCode?: string;
      /**
       * @description IANA zone; expiry and daily logic use it.
       * @example Africa/Lagos
       */
      readonly timezone: string;
    };
    readonly RegisterResponseDto: {
      /** @description Short-lived JWT; send as `Authorization: Bearer <token>`. */
      readonly accessToken: string;
      /** Format: date-time */
      readonly accessTokenExpiresAt: string;
      readonly business: components['schemas']['BusinessDto'];
      /**
       * Format: uuid
       * @description Identifies this device. Store it and send it on the next sign-in.
       */
      readonly deviceId: string;
      /** @description Single-use. Exchange it at POST /auth/refresh for a new pair; using it twice ends the session. */
      readonly refreshToken: string;
      /** Format: date-time */
      readonly refreshTokenExpiresAt: string;
      /** @enum {string} */
      readonly tokenType: 'Bearer';
      readonly user: components['schemas']['SessionUserDto'];
    };
    readonly RegistrationInviteDto: {
      /** Format: date-time */
      readonly createdAt: string;
      /** @description The only address that can register with this invitation. */
      readonly email: string;
      /** Format: date-time */
      readonly expiresAt: string;
      /** Format: uuid */
      readonly id: string;
      /** @description Handle of the operator who issued it. */
      readonly issuedBy: string;
      readonly note: string;
      /** Format: date-time */
      readonly revokedAt: Record<string, never> | null;
      /** @enum {string} */
      readonly status: 'UNUSED' | 'USED' | 'EXPIRED' | 'REVOKED';
      /** Format: date-time */
      readonly usedAt: Record<string, never> | null;
    };
    readonly RegistrationInvitePageDto: {
      readonly items: readonly components['schemas']['RegistrationInviteDto'][];
      readonly page: number;
      readonly pageSize: number;
      readonly total: number;
    };
    readonly ResetCodeDto: {
      /** @description Shown once. Give it to the person; they use it at POST /auth/reset-password. */
      readonly code: string;
      /** Format: date-time */
      readonly expiresAt: string;
    };
    readonly ResetPasswordDto: {
      /** @description The reset code an owner or manager gave you. */
      readonly code: string;
      /**
       * Format: password
       * @description Not trimmed. Rejected if too short, too common or similar to the account.
       */
      readonly newPassword: string;
    };
    readonly SessionResponseDto: {
      /** @description Short-lived JWT; send as `Authorization: Bearer <token>`. */
      readonly accessToken: string;
      /** Format: date-time */
      readonly accessTokenExpiresAt: string;
      /**
       * Format: uuid
       * @description Identifies this device. Store it and send it on the next sign-in.
       */
      readonly deviceId: string;
      /** @description Single-use. Exchange it at POST /auth/refresh for a new pair; using it twice ends the session. */
      readonly refreshToken: string;
      /** Format: date-time */
      readonly refreshTokenExpiresAt: string;
      /** @enum {string} */
      readonly tokenType: 'Bearer';
      readonly user: components['schemas']['SessionUserDto'];
    };
    readonly SessionUserDto: {
      readonly displayName: string;
      /** Format: uuid */
      readonly id: string;
      /** @enum {string} */
      readonly role: 'owner' | 'manager' | 'attendant';
    };
    readonly StaffMemberDto: {
      /** @description Created by an owner or admin and has not chosen their own sign-in yet (D-073). */
      readonly awaitingFirstSignIn: boolean;
      /** Format: date-time */
      readonly createdAt: string;
      /** Format: date-time */
      readonly deactivatedAt: string | null;
      readonly displayName: string;
      readonly email: string | null;
      /** Format: uuid */
      readonly id: string;
      readonly phone: string | null;
      /** @enum {string} */
      readonly role: 'owner' | 'manager' | 'attendant';
      /** @enum {string} */
      readonly status: 'active' | 'deactivated';
    };
    readonly UpdateStaffDto: {
      /** @example Amaka Obi */
      readonly displayName?: string;
      /**
       * @description Promote or demote. Owner only. The owner role cannot be assigned.
       * @enum {string}
       */
      readonly role?: 'manager' | 'attendant';
      /**
       * @description Deactivating ends all sessions at once; the history stays attributable.
       * @enum {string}
       */
      readonly status?: 'active' | 'deactivated';
    };
  };
  responses: never;
  parameters: never;
  requestBodies: never;
  headers: never;
  pathItems: never;
}
export type $defs = Record<string, never>;
export interface operations {
  readonly ReportsController_alerts: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly requestBody?: never;
    readonly responses: {
      /** @description Alert[] */
      readonly 200: {
        headers: {
          readonly [name: string]: unknown;
        };
        content?: never;
      };
      /** @description The request was not valid (see `code` and `details`). */
      readonly 400: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Missing, invalid or expired access token, or the session was ended. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly AlertsController_patch: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path: {
        readonly id: string;
      };
      readonly cookie?: never;
    };
    readonly requestBody: {
      readonly content: {
        readonly 'application/json': {
          readonly [key: string]: unknown;
        };
      };
    };
    readonly responses: {
      /** @description Alert */
      readonly 200: {
        headers: {
          readonly [name: string]: unknown;
        };
        content?: never;
      };
      /** @description The request was not valid (see `code` and `details`). */
      readonly 400: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Missing, invalid or expired access token, or the session was ended. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Not found (also returned for records that belong to another business). */
      readonly 404: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Conflicts with existing data. */
      readonly 409: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly AuditLogController_list: {
    readonly parameters: {
      readonly query?: {
        /** @description access: sign-ins, sign-outs, passwords and sessions; staff: people, roles, invites and the business itself; catalogue: products, units, suppliers, purchase orders; stock: counts, expired-stock approvals and sync decisions; other: alerts, notifications and exports. */
        readonly category?: 'access' | 'staff' | 'catalogue' | 'stock' | 'other';
        readonly page?: number;
        readonly pageSize?: number;
      };
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly requestBody?: never;
    readonly responses: {
      readonly 200: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['AuditPageDto'];
        };
      };
      /** @description The request was not valid (see `code` and `details`). */
      readonly 400: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /**
       * @description Not signed in, or the credentials are wrong.
       *
       *     Missing, invalid or expired access token, or the session was ended.
       */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /**
       * @description Not allowed.
       *
       *     Signed in, but the role does not allow this.
       */
      readonly 403: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly AuditLogController_record: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly requestBody: {
      readonly content: {
        readonly 'application/json': {
          readonly [key: string]: unknown;
        };
      };
    };
    readonly responses: {
      readonly 204: {
        headers: {
          readonly [name: string]: unknown;
        };
        content?: never;
      };
      /** @description The request was not valid (see `code` and `details`). */
      readonly 400: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Missing, invalid or expired access token, or the session was ended. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Not allowed. */
      readonly 403: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Conflicts with existing data. */
      readonly 409: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Error. */
      readonly 413: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Too many attempts. Wait and try again. */
      readonly 429: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly AuditLogController_discardDetails: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path: {
        readonly recordId: string;
      };
      readonly cookie?: never;
    };
    readonly requestBody?: never;
    readonly responses: {
      /** @description { recordId, receivedAt, expiresAt, actor, affected, deviceId, counts, items: { kind, id, productId?, currentName?, productName?, quantity?, unitId?, unitName?, occurredAt? }[] } */
      readonly 200: {
        headers: {
          readonly [name: string]: unknown;
        };
        content?: never;
      };
      /** @description The request was not valid (see `code` and `details`). */
      readonly 400: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /**
       * @description Not signed in, or the credentials are wrong.
       *
       *     Missing, invalid or expired access token, or the session was ended.
       */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /**
       * @description Not allowed.
       *
       *     Signed in, but the role does not allow this.
       */
      readonly 403: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Not found (also returned for records that belong to another business). */
      readonly 404: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly OnboardingController_acceptInvite: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly requestBody: {
      readonly content: {
        readonly 'application/json': components['schemas']['AcceptInviteDto'];
      };
    };
    readonly responses: {
      readonly 201: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['SessionResponseDto'];
        };
      };
      /** @description The request was not valid (see `code` and `details`). */
      readonly 400: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Conflicts with existing data. */
      readonly 409: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description The code has expired or was already used. */
      readonly 410: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Too many attempts. Wait and try again. */
      readonly 429: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly AuthController_changePassword: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly requestBody: {
      readonly content: {
        readonly 'application/json': components['schemas']['ChangePasswordDto'];
      };
    };
    readonly responses: {
      /** @description Password changed. */
      readonly 204: {
        headers: {
          readonly [name: string]: unknown;
        };
        content?: never;
      };
      /** @description The request was not valid (see `code` and `details`). */
      readonly 400: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /**
       * @description Not signed in, or the credentials are wrong.
       *
       *     Missing, invalid or expired access token, or the session was ended.
       */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Too many attempts. Wait and try again. */
      readonly 429: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly GoogleAuthController_signIn: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly requestBody: {
      readonly content: {
        readonly 'application/json': components['schemas']['GoogleSignInDto'];
      };
    };
    readonly responses: {
      readonly 200: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['SessionResponseDto'];
        };
      };
      /** @description The request was not valid (see `code` and `details`). */
      readonly 400: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Not signed in, or the credentials are wrong. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Not allowed. */
      readonly 403: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Not found (also returned for records that belong to another business). */
      readonly 404: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Too many attempts. Wait and try again. */
      readonly 429: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Error. */
      readonly 503: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly GoogleAuthController_register: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly requestBody: {
      readonly content: {
        readonly 'application/json': components['schemas']['GoogleRegisterDto'];
      };
    };
    readonly responses: {
      readonly 201: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['RegisterResponseDto'];
        };
      };
      /** @description The request was not valid (see `code` and `details`). */
      readonly 400: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Not signed in, or the credentials are wrong. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Conflicts with existing data. */
      readonly 409: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Too many attempts. Wait and try again. */
      readonly 429: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Error. */
      readonly 503: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly AuthController_login: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly requestBody: {
      readonly content: {
        readonly 'application/json': components['schemas']['LoginDto'];
      };
    };
    readonly responses: {
      readonly 200: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['SessionResponseDto'];
        };
      };
      /** @description The request was not valid (see `code` and `details`). */
      readonly 400: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Not signed in, or the credentials are wrong. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Not allowed. */
      readonly 403: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Too many attempts. Wait and try again. */
      readonly 429: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly AuthController_logout: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly requestBody: {
      readonly content: {
        readonly 'application/json': components['schemas']['RefreshDto'];
      };
    };
    readonly responses: {
      /** @description Signed out. Also returned for an unknown token. */
      readonly 204: {
        headers: {
          readonly [name: string]: unknown;
        };
        content?: never;
      };
      /** @description The request was not valid (see `code` and `details`). */
      readonly 400: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Too many attempts. Wait and try again. */
      readonly 429: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly AuthController_refresh: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly requestBody: {
      readonly content: {
        readonly 'application/json': components['schemas']['RefreshDto'];
      };
    };
    readonly responses: {
      readonly 200: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['RefreshResponseDto'];
        };
      };
      /** @description The request was not valid (see `code` and `details`). */
      readonly 400: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Not signed in, or the credentials are wrong. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Too many attempts. Wait and try again. */
      readonly 429: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly OnboardingController_register: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly requestBody: {
      readonly content: {
        readonly 'application/json': components['schemas']['RegisterDto'];
      };
    };
    readonly responses: {
      readonly 201: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['RegisterResponseDto'];
        };
      };
      /** @description The request was not valid (see `code` and `details`). */
      readonly 400: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Conflicts with existing data. */
      readonly 409: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description The code has expired or was already used. */
      readonly 410: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Too many attempts. Wait and try again. */
      readonly 429: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly AuthController_resetPassword: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly requestBody: {
      readonly content: {
        readonly 'application/json': components['schemas']['ResetPasswordDto'];
      };
    };
    readonly responses: {
      /** @description Password changed; sign in with it. */
      readonly 204: {
        headers: {
          readonly [name: string]: unknown;
        };
        content?: never;
      };
      /** @description The request was not valid (see `code` and `details`). */
      readonly 400: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Not allowed. */
      readonly 403: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description The code has expired or was already used. */
      readonly 410: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Too many attempts. Wait and try again. */
      readonly 429: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly SeedCatalogueController_list: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly requestBody?: never;
    readonly responses: {
      /** @description CatalogueTemplate[] with alreadyAdded */
      readonly 200: {
        headers: {
          readonly [name: string]: unknown;
        };
        content?: never;
      };
      /** @description The request was not valid (see `code` and `details`). */
      readonly 400: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Missing, invalid or expired access token, or the session was ended. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly CatalogueController_templates: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly requestBody?: never;
    readonly responses: {
      /** @description CatalogueTemplate[] */
      readonly 200: {
        headers: {
          readonly [name: string]: unknown;
        };
        content?: never;
      };
      /** @description Missing, invalid or expired access token, or the session was ended. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly CategoriesController_list: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly requestBody?: never;
    readonly responses: {
      /** @description Category[] */
      readonly 200: {
        headers: {
          readonly [name: string]: unknown;
        };
        content?: never;
      };
      /** @description Missing, invalid or expired access token, or the session was ended. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly CategoriesController_create: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly requestBody: {
      readonly content: {
        readonly 'application/json': {
          readonly [key: string]: unknown;
        };
      };
    };
    readonly responses: {
      /** @description Category */
      readonly 200: {
        headers: {
          readonly [name: string]: unknown;
        };
        content?: never;
      };
      /** @description The request was not valid (see `code` and `details`). */
      readonly 400: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Missing, invalid or expired access token, or the session was ended. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Signed in, but the role does not allow this. */
      readonly 403: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Conflicts with existing data. */
      readonly 409: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly CategoriesController_remove: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path: {
        readonly id: string;
      };
      readonly cookie?: never;
    };
    readonly requestBody?: never;
    readonly responses: {
      /** @description Deleted. */
      readonly 204: {
        headers: {
          readonly [name: string]: unknown;
        };
        content?: never;
      };
      /** @description The request was not valid (see `code` and `details`). */
      readonly 400: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Missing, invalid or expired access token, or the session was ended. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Signed in, but the role does not allow this. */
      readonly 403: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Not found (also returned for records that belong to another business). */
      readonly 404: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Conflicts with existing data. */
      readonly 409: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly CategoriesController_rename: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path: {
        readonly id: string;
      };
      readonly cookie?: never;
    };
    readonly requestBody: {
      readonly content: {
        readonly 'application/json': {
          readonly [key: string]: unknown;
        };
      };
    };
    readonly responses: {
      /** @description Category */
      readonly 200: {
        headers: {
          readonly [name: string]: unknown;
        };
        content?: never;
      };
      /** @description The request was not valid (see `code` and `details`). */
      readonly 400: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Missing, invalid or expired access token, or the session was ended. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Signed in, but the role does not allow this. */
      readonly 403: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Not found (also returned for records that belong to another business). */
      readonly 404: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Conflicts with existing data. */
      readonly 409: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly HealthController_liveness: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly requestBody?: never;
    readonly responses: {
      /** @description The process is running. Does not touch the database. */
      readonly 200: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['LivenessDto'];
        };
      };
    };
  };
  readonly MeController_me: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly requestBody?: never;
    readonly responses: {
      readonly 200: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['MeDto'];
        };
      };
      /** @description Missing, invalid or expired access token, or the session was ended. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly OperatorAuthController_login: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly requestBody: {
      readonly content: {
        readonly 'application/json': components['schemas']['OperatorLoginDto'];
      };
    };
    readonly responses: {
      readonly 200: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['OperatorLoginResponseDto'];
        };
      };
      /** @description The request was not valid (see `code` and `details`). */
      readonly 400: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Not signed in, or the credentials are wrong. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Not allowed. */
      readonly 403: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Too many attempts. Wait and try again. */
      readonly 429: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Error. */
      readonly 503: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly OperatorAuthController_logout: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly requestBody?: never;
    readonly responses: {
      /** @description Signed out. */
      readonly 204: {
        headers: {
          readonly [name: string]: unknown;
        };
        content?: never;
      };
      /** @description Not signed in, or the credentials are wrong. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly OperatorAuthController_startEnrolment: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly requestBody?: never;
    readonly responses: {
      readonly 200: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['OperatorMfaEnrolmentDto'];
        };
      };
      /** @description Not signed in, or the credentials are wrong. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Error. */
      readonly 503: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly OperatorAuthController_confirmEnrolment: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly requestBody: {
      readonly content: {
        readonly 'application/json': components['schemas']['OperatorTotpCodeDto'];
      };
    };
    readonly responses: {
      readonly 200: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['OperatorEnrolmentConfirmedDto'];
        };
      };
      /** @description The request was not valid (see `code` and `details`). */
      readonly 400: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Not signed in, or the credentials are wrong. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Conflicts with existing data. */
      readonly 409: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Too many attempts. Wait and try again. */
      readonly 429: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Error. */
      readonly 503: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly OperatorAuthController_verifyMfa: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly requestBody: {
      readonly content: {
        readonly 'application/json': components['schemas']['OperatorMfaVerifyDto'];
      };
    };
    readonly responses: {
      readonly 200: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['OperatorMfaVerifyResponseDto'];
        };
      };
      /** @description The request was not valid (see `code` and `details`). */
      readonly 400: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Not signed in, or the credentials are wrong. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Conflicts with existing data. */
      readonly 409: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Too many attempts. Wait and try again. */
      readonly 429: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Error. */
      readonly 503: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly OperatorAuthController_changePassword: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly requestBody: {
      readonly content: {
        readonly 'application/json': components['schemas']['OperatorChangePasswordDto'];
      };
    };
    readonly responses: {
      /** @description Changed; all sessions ended. */
      readonly 204: {
        headers: {
          readonly [name: string]: unknown;
        };
        content?: never;
      };
      /** @description The request was not valid (see `code` and `details`). */
      readonly 400: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Not signed in, or the credentials are wrong. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Too many attempts. Wait and try again. */
      readonly 429: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly OperatorAuthController_revokeAll: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly requestBody?: never;
    readonly responses: {
      /** @description All sessions ended. */
      readonly 204: {
        headers: {
          readonly [name: string]: unknown;
        };
        content?: never;
      };
      /** @description Not signed in, or the credentials are wrong. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly OperatorAuthController_me: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly requestBody?: never;
    readonly responses: {
      readonly 200: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['OperatorMeDto'];
        };
      };
      /** @description Not signed in, or the credentials are wrong. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly OperatorInvitesController_list: {
    readonly parameters: {
      readonly query?: {
        readonly page?: number;
        readonly pageSize?: number;
      };
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly requestBody?: never;
    readonly responses: {
      readonly 200: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['RegistrationInvitePageDto'];
        };
      };
      /** @description The request was not valid (see `code` and `details`). */
      readonly 400: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Not signed in, or the credentials are wrong. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly OperatorInvitesController_create: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly requestBody: {
      readonly content: {
        readonly 'application/json': components['schemas']['CreateRegistrationInviteDto'];
      };
    };
    readonly responses: {
      readonly 201: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['CreatedRegistrationInviteDto'];
        };
      };
      /** @description The request was not valid (see `code` and `details`). */
      readonly 400: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Not signed in, or the credentials are wrong. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Too many attempts. Wait and try again. */
      readonly 429: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly OperatorInvitesController_detail: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path: {
        readonly id: string;
      };
      readonly cookie?: never;
    };
    readonly requestBody?: never;
    readonly responses: {
      readonly 200: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['RegistrationInviteDto'];
        };
      };
      /** @description The request was not valid (see `code` and `details`). */
      readonly 400: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Not signed in, or the credentials are wrong. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Not found (also returned for records that belong to another business). */
      readonly 404: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly OperatorInvitesController_revoke: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path: {
        readonly id: string;
      };
      readonly cookie?: never;
    };
    readonly requestBody?: never;
    readonly responses: {
      readonly 200: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['RegistrationInviteDto'];
        };
      };
      /** @description The request was not valid (see `code` and `details`). */
      readonly 400: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Not signed in, or the credentials are wrong. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Not found (also returned for records that belong to another business). */
      readonly 404: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Conflicts with existing data. */
      readonly 409: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Too many attempts. Wait and try again. */
      readonly 429: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly ProductCatalogueController_list: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly requestBody?: never;
    readonly responses: {
      /** @description { items: Product[], nextCursor: string | null } */
      readonly 200: {
        headers: {
          readonly [name: string]: unknown;
        };
        content?: never;
      };
      /** @description The request was not valid (see `code` and `details`). */
      readonly 400: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Missing, invalid or expired access token, or the session was ended. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly ProductsController_create: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: {
        /** @description Client-generated id of this change. Sending it again does nothing. */
        readonly 'Idempotency-Key'?: string;
      };
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly requestBody: {
      readonly content: {
        readonly 'application/json': {
          readonly [key: string]: unknown;
        };
      };
    };
    readonly responses: {
      /** @description Created (or already existed). */
      readonly 204: {
        headers: {
          readonly [name: string]: unknown;
        };
        content?: never;
      };
      /** @description The request was not valid (see `code` and `details`). */
      readonly 400: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Missing, invalid or expired access token, or the session was ended. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Signed in, but the role does not allow this. */
      readonly 403: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Conflicts with existing data. */
      readonly 409: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Refers to something that does not exist, or breaks a rule. */
      readonly 422: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly ProductCatalogueController_get: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path: {
        readonly id: string;
      };
      readonly cookie?: never;
    };
    readonly requestBody?: never;
    readonly responses: {
      /** @description Product with units */
      readonly 200: {
        headers: {
          readonly [name: string]: unknown;
        };
        content?: never;
      };
      /** @description The request was not valid (see `code` and `details`). */
      readonly 400: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Missing, invalid or expired access token, or the session was ended. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Not found (also returned for records that belong to another business). */
      readonly 404: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly ProductsController_remove: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: {
        /** @description Client-generated id of this change. Sending it again does nothing. */
        readonly 'Idempotency-Key'?: string;
      };
      readonly path: {
        readonly id: string;
      };
      readonly cookie?: never;
    };
    readonly requestBody?: never;
    readonly responses: {
      /** @description Archived. */
      readonly 204: {
        headers: {
          readonly [name: string]: unknown;
        };
        content?: never;
      };
      /** @description The request was not valid (see `code` and `details`). */
      readonly 400: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Missing, invalid or expired access token, or the session was ended. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Signed in, but the role does not allow this. */
      readonly 403: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Not found (also returned for records that belong to another business). */
      readonly 404: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Conflicts with existing data. */
      readonly 409: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly ProductsController_update: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: {
        /** @description Client-generated id of this change. Sending it again does nothing. */
        readonly 'Idempotency-Key'?: string;
      };
      readonly path: {
        readonly id: string;
      };
      readonly cookie?: never;
    };
    readonly requestBody: {
      readonly content: {
        readonly 'application/json': {
          readonly [key: string]: unknown;
        };
      };
    };
    readonly responses: {
      /** @description Updated. */
      readonly 204: {
        headers: {
          readonly [name: string]: unknown;
        };
        content?: never;
      };
      /** @description The request was not valid (see `code` and `details`). */
      readonly 400: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Missing, invalid or expired access token, or the session was ended. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Signed in, but the role does not allow this. */
      readonly 403: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Not found (also returned for records that belong to another business). */
      readonly 404: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Conflicts with existing data. */
      readonly 409: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly ProductCatalogueController_convert: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path: {
        readonly id: string;
      };
      readonly cookie?: never;
    };
    readonly requestBody?: never;
    readonly responses: {
      /** @description Conversion */
      readonly 200: {
        headers: {
          readonly [name: string]: unknown;
        };
        content?: never;
      };
      /** @description The request was not valid (see `code` and `details`). */
      readonly 400: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Missing, invalid or expired access token, or the session was ended. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Not found (also returned for records that belong to another business). */
      readonly 404: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly ProductCatalogueController_getPhoto: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path: {
        readonly id: string;
      };
      readonly cookie?: never;
    };
    readonly requestBody?: never;
    readonly responses: {
      /** @description The image bytes */
      readonly 200: {
        headers: {
          readonly [name: string]: unknown;
        };
        content?: never;
      };
      /** @description The request was not valid (see `code` and `details`). */
      readonly 400: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'image/jpeg': components['schemas']['ErrorResponseDto'];
          readonly 'image/png': components['schemas']['ErrorResponseDto'];
          readonly 'image/webp': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Missing, invalid or expired access token, or the session was ended. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'image/jpeg': components['schemas']['ErrorResponseDto'];
          readonly 'image/png': components['schemas']['ErrorResponseDto'];
          readonly 'image/webp': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Not found (also returned for records that belong to another business). */
      readonly 404: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'image/jpeg': components['schemas']['ErrorResponseDto'];
          readonly 'image/png': components['schemas']['ErrorResponseDto'];
          readonly 'image/webp': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Error. */
      readonly 503: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'image/jpeg': components['schemas']['ErrorResponseDto'];
          readonly 'image/png': components['schemas']['ErrorResponseDto'];
          readonly 'image/webp': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly ProductCatalogueController_putPhoto: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path: {
        readonly id: string;
      };
      readonly cookie?: never;
    };
    readonly requestBody: {
      readonly content: {
        readonly 'image/jpeg': string;
        readonly 'image/png': string;
        readonly 'image/webp': string;
      };
    };
    readonly responses: {
      /** @description { path, bytes, contentType } */
      readonly 200: {
        headers: {
          readonly [name: string]: unknown;
        };
        content?: never;
      };
      /** @description The request was not valid (see `code` and `details`). */
      readonly 400: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Missing, invalid or expired access token, or the session was ended. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Signed in, but the role does not allow this. */
      readonly 403: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Not found (also returned for records that belong to another business). */
      readonly 404: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Error. */
      readonly 413: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Error. */
      readonly 415: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Error. */
      readonly 503: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly ProductCatalogueController_removePhoto: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path: {
        readonly id: string;
      };
      readonly cookie?: never;
    };
    readonly requestBody?: never;
    readonly responses: {
      /** @description Removed (or there was none). */
      readonly 204: {
        headers: {
          readonly [name: string]: unknown;
        };
        content?: never;
      };
      /** @description The request was not valid (see `code` and `details`). */
      readonly 400: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Missing, invalid or expired access token, or the session was ended. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Signed in, but the role does not allow this. */
      readonly 403: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Not found (also returned for records that belong to another business). */
      readonly 404: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Error. */
      readonly 503: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly ProductCatalogueController_restore: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path: {
        readonly id: string;
      };
      readonly cookie?: never;
    };
    readonly requestBody?: never;
    readonly responses: {
      /** @description Restored (or was not archived). */
      readonly 204: {
        headers: {
          readonly [name: string]: unknown;
        };
        content?: never;
      };
      /** @description The request was not valid (see `code` and `details`). */
      readonly 400: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Missing, invalid or expired access token, or the session was ended. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Signed in, but the role does not allow this. */
      readonly 403: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Not found (also returned for records that belong to another business). */
      readonly 404: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Conflicts with existing data. */
      readonly 409: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly ProductCatalogueController_units: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path: {
        readonly id: string;
      };
      readonly cookie?: never;
    };
    readonly requestBody?: never;
    readonly responses: {
      /** @description Unit[] (factor is an exact decimal string) */
      readonly 200: {
        headers: {
          readonly [name: string]: unknown;
        };
        content?: never;
      };
      /** @description The request was not valid (see `code` and `details`). */
      readonly 400: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Missing, invalid or expired access token, or the session was ended. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Not found (also returned for records that belong to another business). */
      readonly 404: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly ProductsController_units: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: {
        /** @description Client-generated id of this change. Sending it again does nothing. */
        readonly 'Idempotency-Key'?: string;
      };
      readonly path: {
        readonly id: string;
      };
      readonly cookie?: never;
    };
    readonly requestBody: {
      readonly content: {
        readonly 'application/json': readonly Record<string, never>[];
      };
    };
    readonly responses: {
      /** @description Replaced. */
      readonly 204: {
        headers: {
          readonly [name: string]: unknown;
        };
        content?: never;
      };
      /** @description The request was not valid (see `code` and `details`). */
      readonly 400: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Missing, invalid or expired access token, or the session was ended. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Signed in, but the role does not allow this. */
      readonly 403: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Not found (also returned for records that belong to another business). */
      readonly 404: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Conflicts with existing data. */
      readonly 409: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly ProductsController_createMany: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly requestBody: {
      readonly content: {
        readonly 'application/json': {
          readonly [key: string]: unknown;
        };
      };
    };
    readonly responses: {
      /** @description { created: id[], rejected: { id, code, message, existingProductId? }[] } */
      readonly 200: {
        headers: {
          readonly [name: string]: unknown;
        };
        content?: never;
      };
      /** @description The request was not valid (see `code` and `details`). */
      readonly 400: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Missing, invalid or expired access token, or the session was ended. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Signed in, but the role does not allow this. */
      readonly 403: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Conflicts with existing data. */
      readonly 409: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Refers to something that does not exist, or breaks a rule. */
      readonly 422: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly ProductCatalogueController_fromCatalogue: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly requestBody: {
      readonly content: {
        readonly 'application/json': {
          readonly [key: string]: unknown;
        };
      };
    };
    readonly responses: {
      /** @description { results: { templateKey, id, status, unitIds, existingProductId? }[] } */
      readonly 200: {
        headers: {
          readonly [name: string]: unknown;
        };
        content?: never;
      };
      /** @description The request was not valid (see `code` and `details`). */
      readonly 400: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Missing, invalid or expired access token, or the session was ended. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Signed in, but the role does not allow this. */
      readonly 403: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Conflicts with existing data. */
      readonly 409: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly SuppliersController_purchaseOrder: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: {
        /** @description Client-generated id of this change. Sending it again does nothing. */
        readonly 'Idempotency-Key'?: string;
      };
      readonly path: {
        readonly id: string;
      };
      readonly cookie?: never;
    };
    readonly requestBody: {
      readonly content: {
        readonly 'application/json': {
          readonly [key: string]: unknown;
        };
      };
    };
    readonly responses: {
      /** @description Saved. */
      readonly 204: {
        headers: {
          readonly [name: string]: unknown;
        };
        content?: never;
      };
      /** @description The request was not valid (see `code` and `details`). */
      readonly 400: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Missing, invalid or expired access token, or the session was ended. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Signed in, but the role does not allow this. */
      readonly 403: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Conflicts with existing data. */
      readonly 409: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Refers to something that does not exist, or breaks a rule. */
      readonly 422: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly PushSubscriptionsController_register: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly requestBody: {
      readonly content: {
        readonly 'application/json': {
          readonly [key: string]: unknown;
        };
      };
    };
    readonly responses: {
      /** @description PushSubscriptionView (id, status, timestamps) */
      readonly 201: {
        headers: {
          readonly [name: string]: unknown;
        };
        content?: never;
      };
      /** @description The request was not valid (see `code` and `details`). */
      readonly 400: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Missing, invalid or expired access token, or the session was ended. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly PushSubscriptionsController_revoke: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path: {
        readonly id: string;
      };
      readonly cookie?: never;
    };
    readonly requestBody?: never;
    readonly responses: {
      /** @description Revoked */
      readonly 204: {
        headers: {
          readonly [name: string]: unknown;
        };
        content?: never;
      };
      /** @description The request was not valid (see `code` and `details`). */
      readonly 400: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Missing, invalid or expired access token, or the session was ended. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Not found (also returned for records that belong to another business). */
      readonly 404: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly HealthController_ready: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly requestBody?: never;
    readonly responses: {
      /** @description Database reachable and migrations current. */
      readonly 200: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ReadinessDto'];
        };
      };
      /** @description Unexpected error. */
      readonly 500: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Not ready to take traffic. Body lists which check failed; no internal details. */
      readonly 503: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ReadinessDto'];
        };
      };
    };
  };
  readonly ReportsController_exportCsv: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly requestBody?: never;
    readonly responses: {
      /** @description CSV file */
      readonly 200: {
        headers: {
          readonly [name: string]: unknown;
        };
        content?: never;
      };
      /** @description The request was not valid (see `code` and `details`). */
      readonly 400: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'text/csv': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Missing, invalid or expired access token, or the session was ended. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'text/csv': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Signed in, but the role does not allow this. */
      readonly 403: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'text/csv': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly ReportsController_margin: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly requestBody?: never;
    readonly responses: {
      /** @description MarginReport */
      readonly 200: {
        headers: {
          readonly [name: string]: unknown;
        };
        content?: never;
      };
      /** @description The request was not valid (see `code` and `details`). */
      readonly 400: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Missing, invalid or expired access token, or the session was ended. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Signed in, but the role does not allow this. */
      readonly 403: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly ReportsController_movers: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly requestBody?: never;
    readonly responses: {
      /** @description MoversReport */
      readonly 200: {
        headers: {
          readonly [name: string]: unknown;
        };
        content?: never;
      };
      /** @description The request was not valid (see `code` and `details`). */
      readonly 400: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Missing, invalid or expired access token, or the session was ended. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Signed in, but the role does not allow this. */
      readonly 403: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly ReportsController_sales: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly requestBody?: never;
    readonly responses: {
      /** @description SalesReport */
      readonly 200: {
        headers: {
          readonly [name: string]: unknown;
        };
        content?: never;
      };
      /** @description The request was not valid (see `code` and `details`). */
      readonly 400: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Missing, invalid or expired access token, or the session was ended. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Signed in, but the role does not allow this. */
      readonly 403: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly ReportsController_stockValue: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly requestBody?: never;
    readonly responses: {
      /** @description StockValueReport */
      readonly 200: {
        headers: {
          readonly [name: string]: unknown;
        };
        content?: never;
      };
      /** @description Missing, invalid or expired access token, or the session was ended. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Signed in, but the role does not allow this. */
      readonly 403: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly ReportsController_summary: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly requestBody?: never;
    readonly responses: {
      /** @description ReportSummary */
      readonly 200: {
        headers: {
          readonly [name: string]: unknown;
        };
        content?: never;
      };
      /** @description The request was not valid (see `code` and `details`). */
      readonly 400: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Missing, invalid or expired access token, or the session was ended. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Signed in, but the role does not allow this. */
      readonly 403: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly ReportsController_waste: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly requestBody?: never;
    readonly responses: {
      /** @description WasteReport */
      readonly 200: {
        headers: {
          readonly [name: string]: unknown;
        };
        content?: never;
      };
      /** @description The request was not valid (see `code` and `details`). */
      readonly 400: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Missing, invalid or expired access token, or the session was ended. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Signed in, but the role does not allow this. */
      readonly 403: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly ReportsController_weekly: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly requestBody?: never;
    readonly responses: {
      /** @description WeeklySummary */
      readonly 200: {
        headers: {
          readonly [name: string]: unknown;
        };
        content?: never;
      };
      /** @description The request was not valid (see `code` and `details`). */
      readonly 400: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Missing, invalid or expired access token, or the session was ended. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Signed in, but the role does not allow this. */
      readonly 403: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly StaffController_list: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly requestBody?: never;
    readonly responses: {
      readonly 200: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': readonly components['schemas']['StaffMemberDto'][];
        };
      };
      /** @description Missing, invalid or expired access token, or the session was ended. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Signed in, but the role does not allow this. */
      readonly 403: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly StaffController_create: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly requestBody: {
      readonly content: {
        readonly 'application/json': components['schemas']['CreateStaffDto'];
      };
    };
    readonly responses: {
      readonly 201: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['StaffMemberDto'];
        };
      };
      /** @description The request was not valid (see `code` and `details`). */
      readonly 400: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Missing, invalid or expired access token, or the session was ended. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /**
       * @description Not allowed.
       *
       *     Signed in, but the role does not allow this.
       */
      readonly 403: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Conflicts with existing data. */
      readonly 409: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Too many attempts. Wait and try again. */
      readonly 429: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly StaffController_update: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path: {
        readonly id: string;
      };
      readonly cookie?: never;
    };
    readonly requestBody: {
      readonly content: {
        readonly 'application/json': components['schemas']['UpdateStaffDto'];
      };
    };
    readonly responses: {
      readonly 200: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['StaffMemberDto'];
        };
      };
      /** @description The request was not valid (see `code` and `details`). */
      readonly 400: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Missing, invalid or expired access token, or the session was ended. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /**
       * @description Not allowed.
       *
       *     Signed in, but the role does not allow this.
       */
      readonly 403: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Not found (also returned for records that belong to another business). */
      readonly 404: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly StaffController_resetCode: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path: {
        readonly id: string;
      };
      readonly cookie?: never;
    };
    readonly requestBody?: never;
    readonly responses: {
      readonly 201: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ResetCodeDto'];
        };
      };
      /** @description The request was not valid (see `code` and `details`). */
      readonly 400: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Missing, invalid or expired access token, or the session was ended. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /**
       * @description Not allowed.
       *
       *     Signed in, but the role does not allow this.
       */
      readonly 403: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Not found (also returned for records that belong to another business). */
      readonly 404: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly InviteController_list: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly requestBody?: never;
    readonly responses: {
      readonly 200: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': readonly components['schemas']['InviteDto'][];
        };
      };
      /** @description Missing, invalid or expired access token, or the session was ended. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Signed in, but the role does not allow this. */
      readonly 403: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly InviteController_create: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly requestBody: {
      readonly content: {
        readonly 'application/json': components['schemas']['CreateInviteDto'];
      };
    };
    readonly responses: {
      readonly 201: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['InviteCreatedDto'];
        };
      };
      /** @description The request was not valid (see `code` and `details`). */
      readonly 400: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Missing, invalid or expired access token, or the session was ended. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /**
       * @description Not allowed.
       *
       *     Signed in, but the role does not allow this.
       */
      readonly 403: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly InviteController_revoke: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path: {
        readonly id: string;
      };
      readonly cookie?: never;
    };
    readonly requestBody?: never;
    readonly responses: {
      /** @description Revoked (also when it already was). */
      readonly 204: {
        headers: {
          readonly [name: string]: unknown;
        };
        content?: never;
      };
      /** @description The request was not valid (see `code` and `details`). */
      readonly 400: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Missing, invalid or expired access token, or the session was ended. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /**
       * @description Not allowed.
       *
       *     Signed in, but the role does not allow this.
       */
      readonly 403: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Not found (also returned for records that belong to another business). */
      readonly 404: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description The code has expired or was already used. */
      readonly 410: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly StockController_list: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly requestBody?: never;
    readonly responses: {
      /** @description StockLevel[] (value and cost removed for roles without cost.view) */
      readonly 200: {
        headers: {
          readonly [name: string]: unknown;
        };
        content?: never;
      };
      /** @description Missing, invalid or expired access token, or the session was ended. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly StockController_batches: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path: {
        readonly productId: string;
      };
      readonly cookie?: never;
    };
    readonly requestBody?: never;
    readonly responses: {
      /** @description Batch[] (cost removed for roles without cost.view) */
      readonly 200: {
        headers: {
          readonly [name: string]: unknown;
        };
        content?: never;
      };
      /** @description The request was not valid (see `code` and `details`). */
      readonly 400: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Missing, invalid or expired access token, or the session was ended. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Not found (also returned for records that belong to another business). */
      readonly 404: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly StockController_approveExpired: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path: {
        readonly batchId: string;
        readonly productId: string;
      };
      readonly cookie?: never;
    };
    readonly requestBody: {
      readonly content: {
        readonly 'application/json': {
          readonly [key: string]: unknown;
        };
      };
    };
    readonly responses: {
      /** @description ExpiredStockApproval */
      readonly 200: {
        headers: {
          readonly [name: string]: unknown;
        };
        content?: never;
      };
      /** @description The request was not valid (see `code` and `details`). */
      readonly 400: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Missing, invalid or expired access token, or the session was ended. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Signed in, but the role does not allow this. */
      readonly 403: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Not found (also returned for records that belong to another business). */
      readonly 404: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Conflicts with existing data. */
      readonly 409: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly StockController_movements: {
    readonly parameters: {
      readonly query?: {
        /** @description eventId of a movement of this product */
        readonly before?: unknown;
        /** @description 1 to 500 */
        readonly limit?: unknown;
      };
      readonly header?: never;
      readonly path: {
        readonly productId: string;
      };
      readonly cookie?: never;
    };
    readonly requestBody?: never;
    readonly responses: {
      /** @description StockMovement[] */
      readonly 200: {
        headers: {
          readonly [name: string]: unknown;
        };
        content?: never;
      };
      /** @description The request was not valid (see `code` and `details`). */
      readonly 400: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Missing, invalid or expired access token, or the session was ended. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Not found (also returned for records that belong to another business). */
      readonly 404: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly StockController_listCounts: {
    readonly parameters: {
      readonly query?: {
        readonly status?: 'awaiting_confirmation' | 'confirmed' | 'returned';
      };
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly requestBody?: never;
    readonly responses: {
      /** @description CountReview[] */
      readonly 200: {
        headers: {
          readonly [name: string]: unknown;
        };
        content?: never;
      };
      /** @description The request was not valid (see `code` and `details`). */
      readonly 400: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Missing, invalid or expired access token, or the session was ended. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly StockController_submitCount: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: {
        /** @description Client-generated id of this change. Sending it again does nothing. */
        readonly 'Idempotency-Key'?: string;
      };
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly requestBody: {
      readonly content: {
        readonly 'application/json': {
          readonly [key: string]: unknown;
        };
      };
    };
    readonly responses: {
      /** @description CountReview */
      readonly 200: {
        headers: {
          readonly [name: string]: unknown;
        };
        content?: never;
      };
      /** @description The request was not valid (see `code` and `details`). */
      readonly 400: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Missing, invalid or expired access token, or the session was ended. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /**
       * @description Not allowed.
       *
       *     Signed in, but the role does not allow this.
       */
      readonly 403: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Conflicts with existing data. */
      readonly 409: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Refers to something that does not exist, or breaks a rule. */
      readonly 422: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly StockController_getCount: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path: {
        readonly id: string;
      };
      readonly cookie?: never;
    };
    readonly requestBody?: never;
    readonly responses: {
      /** @description CountReview */
      readonly 200: {
        headers: {
          readonly [name: string]: unknown;
        };
        content?: never;
      };
      /** @description The request was not valid (see `code` and `details`). */
      readonly 400: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Missing, invalid or expired access token, or the session was ended. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Not found (also returned for records that belong to another business). */
      readonly 404: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly StockController_confirmCount: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: {
        /** @description Client-generated id of this change. Sending it again does nothing. */
        readonly 'Idempotency-Key'?: string;
      };
      readonly path: {
        readonly id: string;
      };
      readonly cookie?: never;
    };
    readonly requestBody: {
      readonly content: {
        readonly 'application/json': {
          readonly [key: string]: unknown;
        };
      };
    };
    readonly responses: {
      /** @description CountReview */
      readonly 200: {
        headers: {
          readonly [name: string]: unknown;
        };
        content?: never;
      };
      /** @description The request was not valid (see `code` and `details`). */
      readonly 400: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Missing, invalid or expired access token, or the session was ended. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Signed in, but the role does not allow this. */
      readonly 403: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Not found (also returned for records that belong to another business). */
      readonly 404: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Conflicts with existing data. */
      readonly 409: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly StockController_returnCount: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path: {
        readonly id: string;
      };
      readonly cookie?: never;
    };
    readonly requestBody: {
      readonly content: {
        readonly 'application/json': {
          readonly [key: string]: unknown;
        };
      };
    };
    readonly responses: {
      /** @description CountReview */
      readonly 200: {
        headers: {
          readonly [name: string]: unknown;
        };
        content?: never;
      };
      /** @description The request was not valid (see `code` and `details`). */
      readonly 400: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Missing, invalid or expired access token, or the session was ended. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Signed in, but the role does not allow this. */
      readonly 403: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Not found (also returned for records that belong to another business). */
      readonly 404: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Conflicts with existing data. */
      readonly 409: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly StockController_countVariance: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path: {
        readonly sessionId: string;
      };
      readonly cookie?: never;
    };
    readonly requestBody?: never;
    readonly responses: {
      /** @description CountVarianceLine[] */
      readonly 200: {
        headers: {
          readonly [name: string]: unknown;
        };
        content?: never;
      };
      /** @description The request was not valid (see `code` and `details`). */
      readonly 400: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Missing, invalid or expired access token, or the session was ended. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /**
       * @description Not allowed.
       *
       *     Signed in, but the role does not allow this.
       */
      readonly 403: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Not found (also returned for records that belong to another business). */
      readonly 404: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly SuppliersController_supplier: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: {
        /** @description Client-generated id of this change. Sending it again does nothing. */
        readonly 'Idempotency-Key'?: string;
      };
      readonly path: {
        readonly id: string;
      };
      readonly cookie?: never;
    };
    readonly requestBody: {
      readonly content: {
        readonly 'application/json': {
          readonly [key: string]: unknown;
        };
      };
    };
    readonly responses: {
      /** @description Saved. */
      readonly 204: {
        headers: {
          readonly [name: string]: unknown;
        };
        content?: never;
      };
      /** @description The request was not valid (see `code` and `details`). */
      readonly 400: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Missing, invalid or expired access token, or the session was ended. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Signed in, but the role does not allow this. */
      readonly 403: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Conflicts with existing data. */
      readonly 409: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly SuppliersController_costHistory: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly requestBody?: never;
    readonly responses: {
      /** @description CostHistoryPoint[] */
      readonly 200: {
        headers: {
          readonly [name: string]: unknown;
        };
        content?: never;
      };
      /** @description Missing, invalid or expired access token, or the session was ended. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly SyncController_conflicts: {
    readonly parameters: {
      readonly query?: {
        readonly status?: 'open' | 'resolved';
      };
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly requestBody?: never;
    readonly responses: {
      /** @description Conflict[] */
      readonly 200: {
        headers: {
          readonly [name: string]: unknown;
        };
        content?: never;
      };
      /** @description The request was not valid (see `code` and `details`). */
      readonly 400: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Missing, invalid or expired access token, or the session was ended. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly SyncController_resolve: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path: {
        readonly id: string;
      };
      readonly cookie?: never;
    };
    readonly requestBody: {
      readonly content: {
        readonly 'application/json': {
          readonly [key: string]: unknown;
        };
      };
    };
    readonly responses: {
      /** @description The resolved conflict */
      readonly 200: {
        headers: {
          readonly [name: string]: unknown;
        };
        content?: never;
      };
      /** @description The request was not valid (see `code` and `details`). */
      readonly 400: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Missing, invalid or expired access token, or the session was ended. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Signed in, but the role does not allow this. */
      readonly 403: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Not found (also returned for records that belong to another business). */
      readonly 404: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Refers to something that does not exist, or breaks a rule. */
      readonly 422: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly SyncController_push: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly requestBody: {
      readonly content: {
        readonly 'application/json': {
          readonly [key: string]: unknown;
        };
      };
    };
    readonly responses: {
      /** @description { accepted, duplicates, rejected } */
      readonly 200: {
        headers: {
          readonly [name: string]: unknown;
        };
        content?: never;
      };
      /** @description The request was not valid (see `code` and `details`). */
      readonly 400: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Missing, invalid or expired access token, or the session was ended. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
  readonly SyncController_pull: {
    readonly parameters: {
      readonly query?: {
        /** @description changeCursor of an earlier pull */
        readonly since?: unknown;
      };
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly requestBody?: never;
    readonly responses: {
      /** @description PullResponse */
      readonly 200: {
        headers: {
          readonly [name: string]: unknown;
        };
        content?: never;
      };
      /** @description The request was not valid (see `code` and `details`). */
      readonly 400: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Missing, invalid or expired access token, or the session was ended. */
      readonly 401: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
    };
  };
}
