import type {
  ActivityFlag,
  ActivityKind,
  ActivityStatus,
  FindingKind,
  RawCard,
  RawCardDetails,
  RawOrder,
  RawTransaction,
} from "@twofiat/client";
import { sql } from "drizzle-orm";
import {
  type AnySQLiteColumn,
  check,
  foreignKey,
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  unique,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import type { Role } from "../access.ts";
import type { CategoryColor, RuleMatch } from "../categories.ts";

// Conventions: our own integer primary keys everywhere, 2fiat's ids in `twofiat_id` columns (unique per account).
// Times are ISO-8601 UTC text from `toISOString()` (raw rows' `created_at` too), so they sort and compare as
// strings. Money is integer cents. Accounts are hard boundaries: nothing references across two accounts.

const now = () => new Date().toISOString();
const createdAt = () =>
  text("created_at")
    .notNull()
    .$defaultFn(() => now());

export const users = sqliteTable(
  "users",
  {
    id: integer().primaryKey({ autoIncrement: true }),
    /** As first typed, but unique and matched ignoring case: compare it through `usernameIs` in `auth.ts`. */
    username: text().notNull(),
    /** Null for someone invited who hasn't set a password yet, who can't log in. */
    passwordHash: text("password_hash"),
    /** The currency amounts are shown in: one of `CURRENCIES` in `fx.ts`. Display only; money is stored in USD. */
    displayCurrency: text("display_currency").notNull().default("USD"),
    createdAt: createdAt(),
  },
  () => [
    uniqueIndex("users_username_nocase").on(sql`username COLLATE NOCASE`),
    // NOCASE only folds ASCII, so this is what makes matching ignore case for every name. See `USERNAME_PATTERN`.
    check("users_username_chars", sql`length(username) > 0 AND username NOT GLOB '*[^A-Za-z0-9._-]*'`),
  ],
);

/** The ECB's daily euro reference rates, mirrored from `FX_FROM` (see `fx.ts`). Working days only. */
export const fxRates = sqliteTable(
  "fx_rates",
  {
    currency: text().notNull(),
    day: text().notNull(),
    /** Units of `currency` per euro, as the ECB publishes it. */
    perEur: real("per_eur").notNull(),
  },
  (t) => [primaryKey({ columns: [t.currency, t.day] })],
);

export const sessions = sqliteTable(
  "sessions",
  {
    /** SHA-256 of the cookie token, so a leaked database can't be replayed. */
    id: text().primaryKey(),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    createdAt: createdAt(),
    expiresAt: text("expires_at").notNull(),
  },
  (t) => [index("sessions_user").on(t.userId)],
);

/** The link that lets a user without a password set one: one per user, gone once used. */
export const invites = sqliteTable("invites", {
  userId: integer("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  /** SHA-256 of the token in the link, so a leaked database can't be used to accept an invite. */
  tokenHash: text("token_hash").notNull().unique(),
  expiresAt: text("expires_at").notNull(),
  createdAt: createdAt(),
});

/** One 2fiat secret token. */
export const accounts = sqliteTable("accounts", {
  id: integer().primaryKey({ autoIncrement: true }),
  label: text().notNull(),
  /** Null once the account is archived. */
  tokenEnc: text("token_enc"),
  /**
   * HMAC of the token: encryption uses a random IV, so this is what detects a token added twice. Unique across all
   * users: one 2fiat account is one account here, and others join it as members.
   */
  tokenHash: text("token_hash").notNull().unique(),
  sidEnc: text("sid_enc"),
  sidExpiresAt: text("sid_expires_at"),
  /**
   * Raw rows from this time onwards may not be normalised yet: every raw row either belongs to an activity or is
   * at or after it. Null when the ledger is up to date, "" when the whole ledger needs rebuilding.
   */
  ledgerDirtyFrom: text("ledger_dirty_from"),
  /** An archived account stays viewable but never syncs again, e.g. after 2fiat replaced its token. */
  archivedAt: text("archived_at"),
  replacedByAccountId: integer("replaced_by_account_id").references((): AnySQLiteColumn => accounts.id, {
    onDelete: "set null",
  }),
  createdAt: createdAt(),
});

/** What the user thinks of as "my card": one or more physical cards, e.g. a card and its replacement. */
export const logicalCards = sqliteTable(
  "logical_cards",
  {
    id: integer().primaryKey({ autoIncrement: true }),
    accountId: integer("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    name: text().notNull(),
    createdAt: createdAt(),
  },
  // The target of cards' composite foreign key, which keeps a card and its logical card in the same account.
  (t) => [unique("logical_cards_id_account").on(t.id, t.accountId)],
);

/**
 * A user's role on the whole account (`logical_card_id` null) or on one of its logical cards. A user can hold one on
 * the account and one on each card, and what they may do is the union. Roles are defined in `access.ts`, with no
 * CHECK on their names: adding one needs no table rebuild, and one the code doesn't know grants nothing. Owner only
 * means the whole account. An account can have several owners; the API keeps at least one.
 */
export const grants = sqliteTable(
  "grants",
  {
    id: integer().primaryKey({ autoIncrement: true }),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    accountId: integer("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    logicalCardId: integer("logical_card_id"),
    role: text().$type<Role>().notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    // Keeps a card's grant in the card's account. A null logical_card_id isn't checked.
    foreignKey({
      columns: [t.logicalCardId, t.accountId],
      foreignColumns: [logicalCards.id, logicalCards.accountId],
    }).onDelete("cascade"),
    uniqueIndex("grants_one_on_account").on(t.userId, t.accountId).where(sql`logical_card_id IS NULL`),
    uniqueIndex("grants_one_on_card").on(t.userId, t.logicalCardId).where(sql`logical_card_id IS NOT NULL`),
    index("grants_user_account").on(t.userId, t.accountId),
    check("grants_owner_on_account", sql`${t.role} <> 'owner' OR ${t.logicalCardId} IS NULL`),
  ],
);

/**
 * A physical card: one 2fiat card. Balances, rows and reconciliation all live at this level. Exactly one card of
 * each logical card is its current card (the index allows at most one; the API keeps one).
 */
export const cards = sqliteTable(
  "cards",
  {
    id: integer().primaryKey({ autoIncrement: true }),
    accountId: integer("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    logicalCardId: integer("logical_card_id").notNull(),
    isCurrent: integer("is_current", { mode: "boolean" }).notNull(),
    twofiatId: text("twofiat_id").notNull(),
    alias: text().notNull(),
    maskedNumber: text("masked_number").notNull(),
    currency: text().notNull(),
    product: text().notNull(),
    /** Only the card details endpoint reports these. */
    status: text(),
    issuedAt: text("issued_at"),
    expiresAt: text("expires_at"),
    raw: text({ mode: "json" }).$type<RawCard | RawCardDetails>().notNull(),
    /**
     * When a sync's card list first left this card out (e.g. 2fiat cancelled it, or a hiccup); null while 2fiat lists
     * it. Cleared when it's listed again.
     */
    missingSince: text("missing_since"),
    /**
     * The balance 2fiat's card list showed at the latest live refresh, and when. Shown only: never reconciled, since
     * the rows behind it may not be synced yet. Null before the first refresh that listed the card.
     */
    liveCents: integer("live_cents"),
    liveAt: text("live_at"),
    firstSeenAt: text("first_seen_at")
      .notNull()
      .$defaultFn(() => now()),
    updatedAt: text("updated_at")
      .notNull()
      .$defaultFn(() => now()),
  },
  (t) => [
    unique("cards_account_twofiat").on(t.accountId, t.twofiatId),
    foreignKey({
      columns: [t.logicalCardId, t.accountId],
      foreignColumns: [logicalCards.id, logicalCards.accountId],
    }),
    index("cards_logical_card").on(t.logicalCardId),
    uniqueIndex("cards_one_current").on(t.logicalCardId).where(sql`is_current = 1`),
  ],
);

/** 2fiat's transaction rows, untouched apart from dropped PII. */
export const rawTransactions = sqliteTable(
  "raw_transactions",
  {
    id: integer().primaryKey({ autoIncrement: true }),
    accountId: integer("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    cardId: integer("card_id")
      .notNull()
      .references(() => cards.id, { onDelete: "cascade" }),
    twofiatId: text("twofiat_id").notNull(),
    createdAt: text("created_at").notNull(),
    raw: text({ mode: "json" }).$type<RawTransaction>().notNull(),
    firstSeenAt: text("first_seen_at").notNull(),
    lastSeenAt: text("last_seen_at").notNull(),
  },
  (t) => [
    unique("raw_transactions_account_twofiat").on(t.accountId, t.twofiatId),
    index("raw_transactions_account_created").on(t.accountId, t.createdAt),
    index("raw_transactions_card_created").on(t.cardId, t.createdAt),
  ],
);

/** 2fiat's orders (top-ups and card issues), untouched apart from dropped PII. */
export const rawOrders = sqliteTable(
  "raw_orders",
  {
    id: integer().primaryKey({ autoIncrement: true }),
    accountId: integer("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    cardId: integer("card_id").references(() => cards.id, { onDelete: "cascade" }),
    twofiatId: text("twofiat_id").notNull(),
    createdAt: text("created_at").notNull(),
    raw: text({ mode: "json" }).$type<RawOrder>().notNull(),
    firstSeenAt: text("first_seen_at").notNull(),
    lastSeenAt: text("last_seen_at").notNull(),
  },
  (t) => [
    unique("raw_orders_account_twofiat").on(t.accountId, t.twofiatId),
    index("raw_orders_account_created").on(t.accountId, t.createdAt),
  ],
);

/** The normalised ledger. Ids are stable across re-normalisation: see `ledger.ts`. */
export const activities = sqliteTable(
  "activities",
  {
    id: integer().primaryKey({ autoIncrement: true }),
    accountId: integer("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    cardId: integer("card_id")
      .notNull()
      .references(() => cards.id, { onDelete: "cascade" }),
    /** The normaliser's `<kind>:<anchor id>`. It can change when re-matching picks another anchor; the id doesn't. */
    key: text().notNull(),
    kind: text().$type<ActivityKind>().notNull(),
    status: text().$type<ActivityStatus>().notNull(),
    amountCents: integer("amount_cents").notNull(),
    authorizedAmountCents: integer("authorized_amount_cents"),
    attemptedAmountCents: integer("attempted_amount_cents"),
    requestedAmountCents: integer("requested_amount_cents"),
    feeCents: integer("fee_cents"),
    currency: text().notNull(),
    occurredAt: text("occurred_at").notNull(),
    settledAt: text("settled_at"),
    description: text().notNull(),
    postedDescription: text("posted_description"),
    orderTwofiatId: text("order_twofiat_id"),
    transferId: text("transfer_id"),
    counterpartCardId: integer("counterpart_card_id").references(() => cards.id, { onDelete: "set null" }),
    flags: text({ mode: "json" }).$type<ActivityFlag[]>().notNull(),
    normalizerVersion: integer("normalizer_version").notNull(),
  },
  (t) => [
    unique("activities_account_key").on(t.accountId, t.key),
    index("activities_account_occurred").on(t.accountId, t.occurredAt),
    index("activities_card_occurred").on(t.cardId, t.occurredAt),
    index("activities_account_kind_occurred").on(t.accountId, t.kind, t.occurredAt),
  ],
);

/**
 * Money 2fiat moved without a row, entered by the user: e.g. a balance support credited by hand. Each one is the
 * source of one `adjustment` activity, so the ledger and analytics include it like any other activity. 2fiat's raw
 * tables never hold these.
 */
export const adjustments = sqliteTable(
  "adjustments",
  {
    id: integer().primaryKey({ autoIncrement: true }),
    accountId: integer("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    cardId: integer("card_id")
      .notNull()
      .references(() => cards.id, { onDelete: "cascade" }),
    /** Signed: positive is money added to the card. */
    cents: integer().notNull(),
    /** When the money moved, as the user says. */
    occurredAt: text("occurred_at").notNull(),
    note: text().notNull(),
    /** The order this credit completes (e.g. a top-up paid short and made up by support), if any. */
    rawOrderId: integer("raw_order_id").references(() => rawOrders.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    updatedAt: text("updated_at")
      .notNull()
      .$defaultFn(() => now()),
  },
  (t) => [index("adjustments_card").on(t.cardId)],
);

/**
 * Fees the user accepted as 2fiat's practice, for a card product in an account: a top-up rate, or a fee per
 * authorisation and per posting. From `effective_from` on, fees are checked against the schedule in force rather than
 * the advert, so the known difference stops being a finding but a change in 2fiat's charges still shows up. A new
 * row starts a new schedule; the old ones stay as history.
 */
export const feeSchedules = sqliteTable(
  "fee_schedules",
  {
    id: integer().primaryKey({ autoIncrement: true }),
    accountId: integer("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    /** As in `cards.product`. */
    product: text().notNull(),
    kind: text().$type<"topup" | "transaction">().notNull(),
    effectiveFrom: text("effective_from").notNull(),
    /** Top-ups: basis points, so 650 is 6.5%. */
    rateBps: integer("rate_bps"),
    /** Transaction fees, per authorisation attempt and per posting. */
    authorizationFeeCents: integer("authorization_fee_cents"),
    postingFeeCents: integer("posting_fee_cents"),
    note: text().notNull(),
    createdAt: createdAt(),
    updatedAt: text("updated_at")
      .notNull()
      .$defaultFn(() => now()),
  },
  (t) => [
    unique("fee_schedules_start").on(t.accountId, t.product, t.kind, t.effectiveFrom),
    check(
      "fee_schedules_values",
      sql`(${t.kind} = 'topup' AND ${t.rateBps} IS NOT NULL AND ${t.authorizationFeeCents} IS NULL AND ${t.postingFeeCents} IS NULL) OR (${t.kind} = 'transaction' AND ${t.rateBps} IS NULL AND ${t.authorizationFeeCents} IS NOT NULL AND ${t.postingFeeCents} IS NOT NULL)`,
    ),
  ],
);

/**
 * What makes up each activity: raw rows, or the user's adjustment. Every raw row belongs to exactly one activity.
 */
export const activitySources = sqliteTable(
  "activity_sources",
  {
    id: integer().primaryKey({ autoIncrement: true }),
    activityId: integer("activity_id")
      .notNull()
      .references(() => activities.id, { onDelete: "cascade" }),
    rawTransactionId: integer("raw_transaction_id")
      .unique()
      .references(() => rawTransactions.id, { onDelete: "cascade" }),
    rawOrderId: integer("raw_order_id")
      .unique()
      .references(() => rawOrders.id, { onDelete: "cascade" }),
    adjustmentId: integer("adjustment_id")
      .unique()
      .references(() => adjustments.id, { onDelete: "cascade" }),
  },
  (t) => [
    index("activity_sources_activity").on(t.activityId),
    check(
      "activity_sources_one_source",
      sql`(${t.rawTransactionId} IS NOT NULL) + (${t.rawOrderId} IS NOT NULL) + (${t.adjustmentId} IS NOT NULL) = 1`,
    ),
  ],
);

/** An account's own categories: two accounts never share one, even with the same owner. */
export const categories = sqliteTable(
  "categories",
  {
    id: integer().primaryKey({ autoIncrement: true }),
    accountId: integer("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    name: text().notNull(),
    /** A key into the web app's category palette (`CATEGORY_COLORS`), not a colour value. */
    color: text().$type<CategoryColor>().notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique("categories_account_name").on(t.accountId, t.name),
    // The target of rules' composite foreign key, which keeps a rule and its category in the same account.
    unique("categories_id_account").on(t.id, t.accountId),
  ],
);

/**
 * An account's rules for categorising new spending, in their order (the first match wins). A rule only ever fills
 * an uncategorised activity; see `categories.ts`.
 */
export const categoryRules = sqliteTable(
  "category_rules",
  {
    id: integer().primaryKey({ autoIncrement: true }),
    accountId: integer("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    categoryId: integer("category_id").notNull(),
    /** `merchant`: the pattern is a `merchantKey`. `contains`: text in the description or the posted one. */
    match: text().$type<RuleMatch>().notNull(),
    pattern: text().notNull(),
    position: integer().notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique("category_rules_account_match_pattern").on(t.accountId, t.match, t.pattern),
    foreignKey({
      columns: [t.categoryId, t.accountId],
      foreignColumns: [categories.id, categories.accountId],
    }).onDelete("cascade"),
  ],
);

/** The user's own fields on an activity. Kept apart from `activities`, so re-normalisation never touches them. */
export const activityAnnotations = sqliteTable(
  "activity_annotations",
  {
    activityId: integer("activity_id")
      .primaryKey()
      .references(() => activities.id, { onDelete: "cascade" }),
    /** Only on kinds that are spending (`CATEGORY_KINDS`); the API enforces it. */
    categoryId: integer("category_id").references(() => categories.id, { onDelete: "set null" }),
    /** The rule that set the category, if one did; a change by the user clears it. */
    categoryRuleId: integer("category_rule_id").references(() => categoryRules.id, { onDelete: "set null" }),
    /** No length CHECK: merging two activities joins their notes. The API limits what the user enters. */
    note: text(),
    updatedAt: text("updated_at")
      .notNull()
      .$defaultFn(() => now()),
  },
  (t) => [
    index("activity_annotations_category").on(t.categoryId),
    index("activity_annotations_rule").on(t.categoryRuleId),
  ],
);

/** One pull from 2fiat, and the normalisation and evaluation that follow it. */
export const syncs = sqliteTable(
  "syncs",
  {
    id: integer().primaryKey({ autoIncrement: true }),
    accountId: integer("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    trigger: text().$type<"manual" | "scheduled">().notNull(),
    startedAt: text("started_at")
      .notNull()
      .$defaultFn(() => now()),
    finishedAt: text("finished_at"),
    status: text().$type<"running" | "ok" | "failed">().notNull(),
    /** Where a failed sync stopped. Raw rows are kept when only normalisation or evaluation failed. */
    failedStage: text("failed_stage").$type<SyncStage>(),
    error: text(),
    /** When the raw rows were written. */
    ingestedAt: text("ingested_at"),
    rowsNew: integer("rows_new").notNull().default(0),
    rowsUpdated: integer("rows_updated").notNull().default(0),
    /** Stored rows inside the fetched windows that 2fiat no longer returned. They're kept. */
    rowsMissing: integer("rows_missing").notNull().default(0),
    /** The transaction window pulled from 2fiat (UTC days, inclusive). */
    windowFrom: text("window_from"),
    windowTo: text("window_to"),
    /** Orders were fetched back to this time; null when all were fetched. */
    ordersFrom: text("orders_from"),
    /** Where re-normalisation started from, when it ran. */
    normalizedFrom: text("normalized_from"),
  },
  (t) => [
    index("syncs_account_started").on(t.accountId, t.startedAt),
    // One running sync per account, across processes too.
    uniqueIndex("syncs_one_running").on(t.accountId).where(sql`status = 'running'`),
  ],
);

export type SyncStage = "fetch" | "ingest" | "normalize" | "evaluate";

/** Each card's balance as 2fiat reported it at a sync: raw data, written with the raw rows. */
export const balanceObservations = sqliteTable(
  "balance_observations",
  {
    cardId: integer("card_id")
      .notNull()
      .references(() => cards.id, { onDelete: "cascade" }),
    syncId: integer("sync_id")
      .notNull()
      .references(() => syncs.id, { onDelete: "cascade" }),
    reportedCents: integer("reported_cents").notNull(),
    observedAt: text("observed_at").notNull(),
    /** The balance changed while the sync was fetching, so it may not match the rows fetched with it. */
    transient: integer({ mode: "boolean" }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.cardId, t.syncId] })],
);

/** One run of reconciliation over an account's ledger: after a sync, or on its own (e.g. an opening balance edit). */
export const evaluations = sqliteTable(
  "evaluations",
  {
    id: integer().primaryKey({ autoIncrement: true }),
    accountId: integer("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    syncId: integer("sync_id").references(() => syncs.id, { onDelete: "set null" }),
    /** "Now" for the reconciliation, e.g. for staleness. */
    asOf: text("as_of").notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("evaluations_account").on(t.accountId, t.id)],
);

/** Each card's reported and ledger balance at every evaluation, for charting when a gap appeared. */
export const balanceSnapshots = sqliteTable(
  "balance_snapshots",
  {
    cardId: integer("card_id")
      .notNull()
      .references(() => cards.id, { onDelete: "cascade" }),
    evaluationId: integer("evaluation_id")
      .notNull()
      .references(() => evaluations.id, { onDelete: "cascade" }),
    /** The sync whose balance observation this compares against. */
    observedSyncId: integer("observed_sync_id")
      .notNull()
      .references(() => syncs.id, { onDelete: "cascade" }),
    reportedCents: integer("reported_cents").notNull(),
    ledgerCents: integer("ledger_cents").notNull(),
    holdsCents: integer("holds_cents").notNull(),
    gapCents: integer("gap_cents").notNull(),
    /** Copied from the observation: the gap may be an artefact of the balance moving mid-sync. */
    transient: integer({ mode: "boolean" }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.cardId, t.evaluationId] })],
);

/** A card's balance before its first visible row, for cards whose history starts mid-life. */
export const openingBalances = sqliteTable("opening_balances", {
  cardId: integer("card_id")
    .primaryKey()
    .references(() => cards.id, { onDelete: "cascade" }),
  cents: integer().notNull(),
  source: text().$type<"inferred" | "entered">().notNull(),
  setAt: text("set_at")
    .notNull()
    .$defaultFn(() => now()),
  setByEvaluationId: integer("set_by_evaluation_id").references(() => evaluations.id, {
    onDelete: "set null",
  }),
});

/** One row per finding identity, tracked across evaluations: see `findings.ts`. */
export const findings = sqliteTable(
  "findings",
  {
    id: integer().primaryKey({ autoIncrement: true }),
    cardId: integer("card_id")
      .notNull()
      .references(() => cards.id, { onDelete: "cascade" }),
    kind: text().$type<FindingKind>().notNull(),
    fingerprint: text().notNull(),
    /** As of the last evaluation that saw it. */
    cents: integer(),
    message: text().notNull(),
    activityIds: text("activity_ids", { mode: "json" }).$type<number[]>().notNull(),
    firstSeenEvaluationId: integer("first_seen_evaluation_id")
      .notNull()
      .references(() => evaluations.id, { onDelete: "cascade" }),
    lastSeenEvaluationId: integer("last_seen_evaluation_id")
      .notNull()
      .references(() => evaluations.id, { onDelete: "cascade" }),
    /** The first evaluation that no longer saw it; cleared if it comes back. */
    resolvedEvaluationId: integer("resolved_evaluation_id").references(() => evaluations.id, {
      onDelete: "set null",
    }),
    explainedAt: text("explained_at"),
    explanation: text(),
  },
  (t) => [unique("findings_card_fingerprint").on(t.cardId, t.fingerprint)],
);
