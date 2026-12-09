import {
  authorization,
  CARD_A,
  CARD_B,
  card,
  fee,
  order,
  topupRow,
  withdraw,
} from "@twofiat/client/fixtures";
import { eq } from "drizzle-orm";
import { type ClientResponse, hc } from "hono/client";
import type { SuccessStatusCode } from "hono/utils/http-status";
import { describe, expect, test } from "vitest";
import type { categoryRoutes } from "../src/api/categories.ts";
import { type App, createApp } from "../src/app.ts";
import { createUser, hashPassword } from "../src/auth.ts";
import { openDb } from "../src/db/db.ts";
import {
  accounts,
  activityAnnotations,
  cards as cardsTable,
  categoryRules,
  fxRates,
  sessions,
  syncs,
} from "../src/db/schema.ts";
import { markForRebuild } from "../src/ledger.ts";
import { reevaluate } from "../src/reevaluate.ts";
import { Secrets } from "../src/secrets.ts";
import { SyncRunner } from "../src/sync.ts";
import { fake2fiat } from "./fake-2fiat.ts";
import { scenario } from "./scenario.ts";

const APP_SECRET = Buffer.alloc(32, 7).toString("base64");
const TOKEN = "token1abc123";
const NEW_TOKEN = "token1def456";
const PASSWORD = "correct horse battery";

async function setup() {
  const db = openDb(":memory:");
  const secrets = new Secrets(APP_SECRET);
  const rows = scenario();
  // A purchase authorised long ago and never posted: stale by the 20th.
  const authOld = authorization({
    card: CARD_A,
    at: "2026-10-05T08:00:00.000Z",
    amount: "-2.00",
    description: "KIOSK SPRINGFIELD USA",
  });
  const twofiat = fake2fiat({
    cards: [card({ id: CARD_A, balance: 12.5 }), card({ id: CARD_B, balance: 100 })],
    transactions: [authOld, rows.authA, rows.feeA, rows.postA, rows.authB, rows.postB],
    orders: [rows.issue],
  });
  twofiat.state.validTokens = [TOKEN, NEW_TOKEN];
  const clock = { now: new Date("2026-10-20T12:00:00.000Z") };
  const session = { fetch: twofiat.fetch, sleep: async () => {} };
  const runner = new SyncRunner({ db, secrets, session, now: () => clock.now });
  const app = createApp({ db, secrets, runner, session, now: () => clock.now });
  const userId = createUser(db, "jesse", await hashPassword(PASSWORD));
  return { db, secrets, rows, authOld, twofiat, clock, runner, app, userId };
}

type OkBody<R> =
  R extends ClientResponse<infer T, infer U, "json"> ? (U extends SuccessStatusCode ? T : never) : never;

/** The body of a successful response, typed as such; anything else fails the test. */
async function ok<R extends ClientResponse<unknown, number, "json">>(res: Promise<R>): Promise<OkBody<R>> {
  const r = await res;
  if (!r.ok) throw new Error(`${r.status}: ${await r.text()}`);
  return (await r.json()) as OkBody<R>;
}

/** A typed client for the app, keeping cookies like a browser and sending its origin. */
function client(app: App) {
  const jar = new Map<string, string>();
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    headers.set("origin", "http://localhost");
    if (jar.size > 0) headers.set("cookie", [...jar].map(([k, v]) => `${k}=${v}`).join("; "));
    const res = await app.request(input, { ...init, headers });
    for (const cookie of res.headers.getSetCookie()) {
      const [name, value] = (cookie.split(";")[0] ?? "").split("=");
      if (!name) continue;
      if (!value || /Max-Age=0/i.test(cookie)) jar.delete(name);
      else jar.set(name, value);
    }
    return res;
  }) as typeof globalThis.fetch;
  return {
    api: hc<App>("http://localhost", { fetch }).api,
    jar,
    /** The category routes of one account, without repeating its id on every call. */
    inAccount: (accountId: number) =>
      hc<ReturnType<typeof categoryRoutes>>(`http://localhost/api/accounts/${accountId}`, { fetch }),
  };
}

async function loggedIn(s: Awaited<ReturnType<typeof setup>>) {
  const c = client(s.app);
  const res = await c.api.auth.login.$post({ json: { username: "jesse", password: PASSWORD } });
  expect(res.status).toBe(200);
  return c;
}

/** Logged in, with the account added and synced once. */
async function synced() {
  const s = await setup();
  const c = await loggedIn(s);
  const created = await c.api.accounts.$post({ json: { label: "main", token: TOKEN } });
  const accountId = ((await created.json()) as { id: number }).id;
  const res = await c.api.accounts[":accountId"].syncs.$post({ param: { accountId: String(accountId) } });
  expect(res.status).toBe(202);
  await s.runner.sync(accountId, "manual");
  const param = { accountId: String(accountId) };
  const account = c.api.accounts[":accountId"];
  const cardsByTwofiatId = async () =>
    new Map((await ok(account.cards.$get({ param }))).map((card) => [card.twofiatId, card]));
  return { ...s, ...c, accountId, param, account, cats: c.inAccount(accountId), cardsByTwofiatId };
}

describe("auth", () => {
  test("logs in with a session cookie, and out again", async () => {
    const s = await setup();
    const c = client(s.app);
    expect((await c.api.accounts.$get()).status).toBe(401);

    const res = await c.api.auth.login.$post({ json: { username: "jesse", password: PASSWORD } });
    expect(await res.json()).toEqual({ user: { id: s.userId, username: "jesse", displayCurrency: "USD" } });
    const cookie = res.headers.get("set-cookie") ?? "";
    expect(cookie).toMatch(/^session=[\w-]{43};/);
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/SameSite=Lax/);
    // Plain-http localhost: a Secure cookie would be dropped.
    expect(cookie).not.toMatch(/Secure/);
    // Only the token's hash is stored.
    expect(s.db.select().from(sessions).get()?.id).not.toBe(c.jar.get("session"));

    expect(await ok(c.api.auth.me.$get())).toEqual({
      user: { id: s.userId, username: "jesse", displayCurrency: "USD" },
    });
    expect((await c.api.auth.logout.$post()).status).toBe(204);
    expect(c.jar.has("session")).toBe(false);
    expect(s.db.select().from(sessions).all()).toEqual([]);
    expect((await c.api.auth.me.$get()).status).toBe(401);
  });

  test("refuses a wrong password and an unknown user alike", async () => {
    const s = await setup();
    const c = client(s.app);
    for (const json of [
      { username: "jesse", password: "wrong" },
      { username: "nobody", password: PASSWORD },
    ]) {
      const res = await c.api.auth.login.$post({ json });
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({
        error: "invalid_credentials",
        message: "wrong username or password",
      });
    }
    expect((await c.api.auth.login.$post({ json: { username: "", password: "" } })).status).toBe(400);
  });

  test("sessions slide forward on use, at most daily, and expire after 30 idle days", async () => {
    const s = await setup();
    const c = await loggedIn(s);
    const expiry = () => s.db.select().from(sessions).get()?.expiresAt;
    expect(expiry()).toBe("2026-11-19T12:00:00.000Z");

    s.clock.now = new Date("2026-10-20T20:00:00.000Z");
    const same = await c.api.auth.me.$get();
    expect(same.headers.get("set-cookie")).toBeNull();
    expect(expiry()).toBe("2026-11-19T12:00:00.000Z");

    s.clock.now = new Date("2026-10-22T12:00:00.000Z");
    const renewed = await c.api.auth.me.$get();
    expect(renewed.headers.get("set-cookie")).toMatch(/^session=/);
    expect(expiry()).toBe("2026-11-21T12:00:00.000Z");

    s.clock.now = new Date("2026-11-21T12:00:00.000Z");
    expect((await c.api.auth.me.$get()).status).toBe(401);
    expect(s.db.select().from(sessions).all()).toEqual([]);
  });

  test("rejects cross-origin form posts", async () => {
    const s = await setup();
    const res = await s.app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://evil.example" },
      body: "username=jesse&password=x",
    });
    expect(res.status).toBe(403);
  });
});

describe("display currency", () => {
  test("is USD by default, set from the whitelist only, and kept on the user", async () => {
    const s = await setup();
    const c = await loggedIn(s);
    expect((await ok(c.api.fx.$get())).currency).toBe("USD");

    const bad = await c.api.auth.me.$patch({ json: { displayCurrency: "SEK" as "GBP" } });
    expect(bad.status).toBe(400);
    expect(await ok(c.api.auth.me.$patch({ json: { displayCurrency: "GBP" } }))).toEqual({
      user: { id: s.userId, username: "jesse", displayCurrency: "GBP" },
    });
    expect((await ok(c.api.auth.me.$get())).user.displayCurrency).toBe("GBP");
    expect((await client(s.app).api.auth.me.$patch({ json: { displayCurrency: "EUR" } })).status).toBe(401);
  });

  test("serves the whitelist and the user's USD rates", async () => {
    const s = await setup();
    s.db
      .insert(fxRates)
      .values([
        { currency: "USD", day: "2026-10-23", perEur: 1.25 },
        { currency: "NZD", day: "2026-10-23", perEur: 2 },
      ])
      .run();
    const c = await loggedIn(s);
    await c.api.auth.me.$patch({ json: { displayCurrency: "NZD" } });
    expect(await ok(c.api.fx.$get())).toEqual({
      currencies: ["USD", "GBP", "EUR", "NZD", "AUD", "CAD", "CHF", "HKD", "JPY"],
      currency: "NZD",
      rates: [{ day: "2026-10-23", rate: 1.6 }],
      latestDay: "2026-10-23",
    });
    expect((await client(s.app).api.fx.$get()).status).toBe(401);
  });
});

describe("accounts", () => {
  test("adding an account checks the token with 2fiat and stores its sid, without syncing", async () => {
    const s = await setup();
    const c = await loggedIn(s);
    const res = await c.api.accounts.$post({ json: { label: " main ", token: TOKEN } });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body).toMatchObject({ label: "main", archivedAt: null, lastSync: null });
    expect(JSON.stringify(body)).not.toMatch(/token|sid/i);

    const stored = s.db.select().from(accounts).get();
    expect(s.secrets.decrypt(stored?.sidEnc as string)).toBe("sid-1");
    expect(stored?.sidExpiresAt).toBe("2026-11-03T12:00:00.000Z");
    expect(s.db.select().from(syncs).all()).toEqual([]);
    expect(await ok(c.api.accounts.$get())).toHaveLength(1);
  });

  test("adding an account stores its cards and 2fiat's balances, and the first sync still pulls their history", async () => {
    const s = await setup();
    const c = await loggedIn(s);
    const created = await ok(c.api.accounts.$post({ json: { label: "main", token: TOKEN } }));
    const param = { accountId: String(created.id) };
    const account = c.api.accounts[":accountId"];

    const cards = await ok(account.cards.$get({ param }));
    expect(
      cards.map((card) => [card.twofiatId, card.reported.cents, card.balance, card.missingSince]),
    ).toEqual([
      [CARD_A, 1250, null, null],
      [CARD_B, 10000, null, null],
    ]);
    expect((await ok(account["logical-cards"].$get({ param }))).map((l) => l.reportedCents)).toEqual([
      1250, 10000,
    ]);
    expect((await ok(account.activities.$get({ param, query: {} }))).items).toEqual([]);

    // Stored before any sync, the cards are still new to it: their whole history comes down.
    await s.runner.sync(created.id, "manual");
    const kinds = (await ok(account.activities.$get({ param, query: {} }))).items.map((a) => a.kind);
    expect(kinds).toContain("card_issue");
    expect(kinds).toHaveLength(5);
  });

  test("an account is added even if its cards can't be fetched yet; they come with the first sync", async () => {
    const s = await setup();
    const c = await loggedIn(s);
    const cards = s.twofiat.state.cards;
    s.twofiat.state.cards = null as never;
    const created = await ok(c.api.accounts.$post({ json: { label: "main", token: TOKEN } }));
    const param = { accountId: String(created.id) };
    expect(await ok(c.api.accounts[":accountId"].cards.$get({ param }))).toEqual([]);

    s.twofiat.state.cards = cards;
    await s.runner.sync(created.id, "manual");
    expect(await ok(c.api.accounts[":accountId"].cards.$get({ param }))).toHaveLength(2);
  });

  test("refuses malformed, rejected and duplicate tokens", async () => {
    const s = await setup();
    const c = await loggedIn(s);
    const add = (token: string) => c.api.accounts.$post({ json: { label: "x", token } });

    const malformed = await add("https://2fiat.com/login/token1abc");
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toMatchObject({ error: "invalid_request" });
    const rejected = await add("token1unknown");
    expect(rejected.status).toBe(422);
    expect(await rejected.json()).toMatchObject({ error: "token_rejected" });
    expect((await add(TOKEN)).status).toBe(201);
    const duplicate = await add(TOKEN);
    expect(duplicate.status).toBe(409);
    expect(await duplicate.json()).toMatchObject({ error: "duplicate_account" });
  });

  test("another user's account is not found", async () => {
    const s = await synced();
    createUser(s.db, "other", await hashPassword(PASSWORD));
    const other = client(s.app);
    await other.api.auth.login.$post({ json: { username: "other", password: PASSWORD } });
    const account = other.api.accounts[":accountId"];
    expect(await ok(other.api.accounts.$get())).toEqual([]);
    expect((await account.$get({ param: s.param })).status).toBe(404);
    expect((await account.cards.$get({ param: s.param })).status).toBe(404);
    expect((await account.syncs.$post({ param: s.param })).status).toBe(404);
    expect((await other.api.accounts[":accountId"].$get({ param: { accountId: "x" } })).status).toBe(404);
  });

  test("renames an account", async () => {
    const s = await synced();
    const res = await s.account.$patch({ param: s.param, json: { label: "Everyday" } });
    expect(await res.json()).toMatchObject({ id: s.accountId, label: "Everyday" });
  });

  test("replacing the token archives the account: it stays readable but never syncs", async () => {
    const s = await synced();
    const res = await s.account.replacement.$post({ param: s.param, json: { token: NEW_TOKEN } });
    expect(res.status).toBe(201);
    const replacement = (await res.json()) as { id: number; label: string };
    expect(replacement.label).toBe("main");

    const old = await ok(s.account.$get({ param: s.param }));
    expect(old).toMatchObject({
      replacedByAccountId: replacement.id,
      archivedAt: "2026-10-20T12:00:00.000Z",
    });
    const stored = s.db.select().from(accounts).where(eq(accounts.id, s.accountId)).get();
    expect(stored).toMatchObject({ tokenEnc: null, sidEnc: null, sidExpiresAt: null });

    expect((await ok(s.account.cards.$get({ param: s.param }))).length).toBe(2);
    const sync = await s.account.syncs.$post({ param: s.param });
    expect(sync.status).toBe(409);
    expect(await sync.json()).toMatchObject({ error: "account_archived" });
    const again = await s.account.replacement.$post({ param: s.param, json: { token: "token1zzz" } });
    expect(again.status).toBe(409);
  });

  test("replacing the token copies the categories and rules across, and nothing else", async () => {
    const s = await synced();
    const food = await ok(s.cats.categories.$post({ json: { name: "Food", color: "red" } }));
    const fun = await ok(s.cats.categories.$post({ json: { name: "Fun" } }));
    const rules = s.cats.categories.rules;
    await ok(rules.$post({ json: { categoryId: fun.id, match: "contains", pattern: "kiosk" } }));
    const shop = await ok(rules.$post({ json: { categoryId: food.id, match: "contains", pattern: "shop" } }));
    await ok(rules[":ruleId"].apply.$post({ param: { ruleId: String(shop.id) } }));

    const res = await s.account.replacement.$post({ param: s.param, json: { token: NEW_TOKEN } });
    const { id } = (await res.json()) as { id: number };
    const copy = s.inAccount(id).categories;
    const copied = await ok(copy.$get());
    expect(copied.map((c) => [c.name, c.color, c.activityCount, c.ruleCount])).toEqual([
      ["Food", "red", 0, 1],
      ["Fun", "blue", 0, 1],
    ]);
    const copiedFood = copied[0] as (typeof copied)[number];
    expect(copiedFood.id).not.toBe(food.id);
    const copiedRules = await ok(copy.rules.$get());
    expect(copiedRules.map((r) => [r.pattern, r.categoryId, r.activityCount])).toEqual([
      ["kiosk", copied[1]?.id, 0],
      ["shop", copiedFood.id, 0],
    ]);

    // The first sync's spending counts as new, so the copied rules categorise it.
    await s.runner.sync(id, "manual");
    const { items } = await ok(
      s.account.activities.$get({ param: { accountId: String(id) }, query: { kind: "purchase" } }),
    );
    const shopping = items.find((a) => a.description.includes("SHOP"));
    expect(shopping).toMatchObject({ categoryId: copiedFood.id, categoryRuleId: copiedRules[1]?.id });

    // No link is left: a change to the copy leaves the original alone.
    await ok(
      copy[":categoryId"].$patch({ param: { categoryId: String(copiedFood.id) }, json: { name: "Eats" } }),
    );
    expect((await ok(s.cats.categories.$get())).map((c) => c.name)).toEqual(["Food", "Fun"]);
  });
});

describe("syncs", () => {
  test("a triggered sync returns at once, and its status can be polled", async () => {
    const s = await setup();
    const c = await loggedIn(s);
    const created = await c.api.accounts.$post({ json: { label: "main", token: TOKEN } });
    const param = { accountId: String(((await created.json()) as { id: number }).id) };
    const syncsApi = c.api.accounts[":accountId"].syncs;

    const started = await syncsApi.$post({ param });
    expect(started.status).toBe(202);
    const sync = (await started.json()) as { id: number; status: string };
    expect(sync.status).toBe("running");
    // A second trigger joins it.
    expect(((await ok(syncsApi.$post({ param }))) as { id: number }).id).toBe(sync.id);

    await s.runner.sync(Number(param.accountId), "manual");
    const polled = await syncsApi[":syncId"].$get({ param: { ...param, syncId: String(sync.id) } });
    expect(await polled.json()).toMatchObject({ id: sync.id, status: "ok", rowsNew: 7 });
    expect(await ok(syncsApi.$get({ param, query: {} }))).toHaveLength(1);
    expect(await ok(c.api.accounts.$get())).toMatchObject([{ lastSync: { id: sync.id, status: "ok" } }]);
    expect((await syncsApi[":syncId"].$get({ param: { ...param, syncId: "999" } })).status).toBe(404);
  });
});

describe("cards and balances", () => {
  test("a live refresh shows the balance now beside the synced one, until a sync catches up", async () => {
    const s = await synced();
    const logical = async () =>
      (await ok(s.account["logical-cards"].$get({ param: s.param }))).toSorted((x, y) => x.id - y.id);
    expect((await s.cardsByTwofiatId()).get(CARD_A)?.live).toBeNull();
    expect((await logical()).map((l) => l.live)).toEqual([null, null]);

    s.twofiat.state.cards = [card({ id: CARD_A, balance: 10 }), card({ id: CARD_B, balance: 100 })];
    s.clock.now = new Date("2026-10-20T12:05:00.000Z");
    const res = await s.account.balances.$post({ param: s.param });
    expect(res.status).toBe(204);

    const a = (await s.cardsByTwofiatId()).get(CARD_A);
    expect(a).toMatchObject({
      reported: { cents: 1250 },
      live: { cents: 1000, asOf: "2026-10-20T12:05:00.000Z" },
      // Never reconciled: the gap is still the sync's.
      balance: { reportedCents: 1250, gapCents: 0 },
    });
    const ofA = (await logical()).find((l) => l.cardIds.includes(a?.id as number));
    expect(ofA).toMatchObject({
      reportedCents: 1250,
      live: { cents: 1000, asOf: "2026-10-20T12:05:00.000Z", sinceSyncCents: -250 },
    });

    s.clock.now = new Date("2026-10-20T12:10:00.000Z");
    await s.runner.sync(s.accountId, "manual");
    expect((await s.cardsByTwofiatId()).get(CARD_A)).toMatchObject({ reported: { cents: 1000 }, live: null });
  });

  test("lists physical cards with their latest balance and opening balance", async () => {
    const s = await synced();
    const cards = await s.cardsByTwofiatId();
    expect(cards.get(CARD_A)).toMatchObject({
      balance: { reportedCents: 1250, ledgerCents: 1250, gapCents: 0, transient: false },
      openingBalance: null,
    });
    expect(cards.get(CARD_B)).toMatchObject({
      balance: { reportedCents: 10_000, ledgerCents: 10_000, gapCents: 0 },
      openingBalance: { cents: 12_000, source: "inferred" },
    });
    const one = await s.account.cards[":cardId"].$get({
      param: { ...s.param, cardId: String(cards.get(CARD_A)?.id) },
    });
    expect(await one.json()).toMatchObject({ twofiatId: CARD_A });
  });

  test("an entered opening balance re-evaluates without a sync; deleting it infers it again", async () => {
    const s = await synced();
    const b = (await s.cardsByTwofiatId()).get(CARD_B);
    const param = { ...s.param, cardId: String(b?.id) };
    const opening = s.account.cards[":cardId"]["opening-balance"];
    s.twofiat.calls.length = 0;

    const entered = await ok(opening.$put({ param, json: { cents: 11_000 } }));
    expect(entered).toMatchObject({
      openingBalance: { cents: 11_000, source: "entered" },
      balance: { reportedCents: 10_000, ledgerCents: 9000, gapCents: 1000 },
    });
    expect(s.twofiat.calls).toEqual([]);

    const snapshots = await ok(s.account.snapshots.$get({ param: s.param, query: { cardId: param.cardId } }));
    expect(snapshots.map((x) => x.gapCents)).toEqual([0, 1000]);

    const reset = await ok(opening.$delete({ param }));
    expect(reset).toMatchObject({
      openingBalance: { cents: 11_000 + 1000, source: "inferred" },
      balance: { gapCents: 0 },
    });
  });

  test("groups a physical card into another logical card, and splits it out again", async () => {
    const s = await synced();
    const cards = await s.cardsByTwofiatId();
    const [a, b] = [cards.get(CARD_A), cards.get(CARD_B)];
    const move = (logicalCardId: number | null) =>
      s.account.cards[":cardId"].$patch({
        param: { ...s.param, cardId: String(b?.id) },
        json: { logicalCardId },
      });

    expect((await ok(move(a?.logicalCardId ?? 0))) as { logicalCardId: number }).toMatchObject({
      logicalCardId: a?.logicalCardId,
    });
    const merged = await ok(s.account["logical-cards"].$get({ param: s.param }));
    expect(merged).toMatchObject([
      { id: a?.logicalCardId, cardIds: [a?.id, b?.id], balance: { reportedCents: 11_250, gapCents: 0 } },
    ]);

    const split = (await ok(move(null))) as { logicalCardId: number };
    expect(split.logicalCardId).not.toBe(a?.logicalCardId);
    const renamed = await s.account["logical-cards"][":logicalCardId"].$patch({
      param: { ...s.param, logicalCardId: String(split.logicalCardId) },
      json: { name: "Everyday" },
    });
    expect(await renamed.json()).toMatchObject({ name: "Everyday", cardIds: [b?.id] });
    expect((await move(999)).status).toBe(404);
  });

  test("a logical card's balance runs over all its cards, from their opening balances", async () => {
    const s = await synced();
    const cards = await s.cardsByTwofiatId();
    const [a, b] = [cards.get(CARD_A), cards.get(CARD_B)];
    // B (inherited, opening $120) becomes part of A's logical card.
    await ok(
      s.account.cards[":cardId"].$patch({
        param: { ...s.param, cardId: String(b?.id) },
        json: { logicalCardId: a?.logicalCardId ?? 0 },
      }),
    );
    const param = { ...s.param, logicalCardId: String(a?.logicalCardId) };
    const history = await ok(s.account["logical-cards"][":logicalCardId"]["balance-history"].$get({ param }));

    const at = history.points.map((p) => p.at);
    expect(at).toEqual([...at].sort());
    // It ends at the two ledgers' sum: A's $12.50 and B's $100.
    expect(history.points.at(-1)?.cents).toBe(11_250);
    // B's opening balance comes in just before B's first activity.
    const opening = history.points.findIndex((p) => p.openingCardId === b?.id);
    expect(history.points[opening]).toMatchObject({
      cents: (history.points[opening - 1]?.cents ?? 0) + 12_000,
    });
    expect(history.points[opening + 1]?.activity).toMatchObject({ cardId: b?.id, amountCents: -2000 });
    expect(history.points.filter((p) => p.openingCardId !== null)).toHaveLength(1);
    expect(history.reported).toEqual([{ at: "2026-10-20T12:00:00.000Z", cents: 11_250 }]);

    // The logical card's findings, snapshots and adjustments span both cards.
    const query = { logicalCardId: param.logicalCardId };
    const snapshots = await ok(s.account.snapshots.$get({ param: s.param, query }));
    expect(new Set(snapshots.map((x) => x.cardId))).toEqual(new Set([a?.id, b?.id]));
    const findings = await ok(s.account.findings.$get({ param: s.param, query }));
    expect(findings.map((f) => f.kind)).toContain("stale-authorization");
    await ok(
      s.account.adjustments.$post({
        param: s.param,
        json: { cardId: b?.id ?? 0, cents: 100, occurredAt: "2026-10-20T13:00:00.000Z", note: "x" },
      }),
    );
    expect((await ok(s.account.adjustments.$get({ param: s.param, query }))).map((x) => x.cardId)).toEqual([
      b?.id,
    ]);
    const other = await ok(
      s.account.findings.$get({
        param: s.param,
        query: { logicalCardId: String((a?.logicalCardId ?? 0) + 99) },
      }),
    );
    expect(other).toEqual([]);

    expect(
      (
        await s.account["logical-cards"][":logicalCardId"]["balance-history"].$get({
          param: { ...s.param, logicalCardId: "999" },
        })
      ).status,
    ).toBe(404);
  });

  test("a logical card's cash flow is its money in and out, without transfers between its own cards", async () => {
    const s = await synced();
    // $10 moves from A to B: a withdrawal on A, and a top-up on B a second later.
    s.twofiat.state.transactions.push(
      withdraw({ card: CARD_A, at: "2026-10-18T09:00:00.000Z", amount: "10.00" }),
      topupRow({ card: CARD_B, at: "2026-10-18T09:00:01.000Z", amount: "+10.00" }),
    );
    s.twofiat.state.cards = [card({ id: CARD_A, balance: 2.5 }), card({ id: CARD_B, balance: 110 })];
    await s.runner.sync(s.accountId, "manual");
    const cards = await s.cardsByTwofiatId();
    const [a, b] = [cards.get(CARD_A), cards.get(CARD_B)];
    const flows = async (logicalCardId: number | undefined) =>
      (
        await ok(
          s.account["logical-cards"][":logicalCardId"]["cash-flow"].$get({
            param: { ...s.param, logicalCardId: String(logicalCardId) },
          }),
        )
      ).activities;

    // Apart, the transfer is money out of one and into the other.
    const ofA = await flows(a?.logicalCardId);
    expect(ofA.map((f) => [f.kind, f.amountCents])).toContainEqual(["transfer_out", -1000]);
    expect(ofA.every((f) => f.amountCents !== 0 && f.cardId === a?.id)).toBe(true);
    expect(ofA.map((f) => f.at)).toEqual(ofA.map((f) => f.at).sort());
    expect((await flows(b?.logicalCardId)).map((f) => [f.kind, f.amountCents])).toContainEqual([
      "transfer_in",
      1000,
    ]);

    // Together, it only moved money within the card.
    await ok(
      s.account.cards[":cardId"].$patch({
        param: { ...s.param, cardId: String(b?.id) },
        json: { logicalCardId: a?.logicalCardId ?? 0 },
      }),
    );
    const merged = await flows(a?.logicalCardId);
    expect(merged.some((f) => f.kind === "transfer_in" || f.kind === "transfer_out")).toBe(false);
    expect(merged.map((f) => f.description)).toContain("CAFE SPRINGFIELD USA");
    expect(
      (
        await s.account["logical-cards"][":logicalCardId"]["cash-flow"].$get({
          param: { ...s.param, logicalCardId: "999" },
        })
      ).status,
    ).toBe(404);
  });

  test("keeps exactly one current card per logical card", async () => {
    const s = await synced();
    // B replaces A: issued later.
    s.db
      .update(cardsTable)
      .set({ issuedAt: "2026-09-01T00:00:00.000Z" })
      .where(eq(cardsTable.twofiatId, CARD_B))
      .run();
    const cards = await s.cardsByTwofiatId();
    const [a, b] = [cards.get(CARD_A), cards.get(CARD_B)];
    expect([a?.isCurrent, b?.isCurrent]).toEqual([true, true]);
    const move = (id: number | undefined, logicalCardId: number | null) =>
      ok(
        s.account.cards[":cardId"].$patch({
          param: { ...s.param, cardId: String(id) },
          json: { logicalCardId },
        }),
      );
    const logical = async () => {
      const all = await ok(s.account["logical-cards"].$get({ param: s.param }));
      return all.map((l) => ({ cardIds: l.cardIds, currentCardId: l.currentCardId }));
    };
    const setCurrent = (logicalCardId: number | undefined, currentCardId: number | undefined) =>
      s.account["logical-cards"][":logicalCardId"].$patch({
        param: { ...s.param, logicalCardId: String(logicalCardId) },
        json: { currentCardId },
      });

    // The later-issued card moving in becomes current.
    await move(b?.id, a?.logicalCardId ?? 0);
    expect(await logical()).toEqual([{ cardIds: [a?.id, b?.id], currentCardId: b?.id }]);

    // The user can override it, but only with a member.
    expect((await setCurrent(a?.logicalCardId, a?.id)).status).toBe(200);
    expect(await logical()).toEqual([{ cardIds: [a?.id, b?.id], currentCardId: a?.id }]);

    // Moving the current card out leaves the other one current; it's current in its own logical card.
    const split = await move(a?.id, null);
    expect(await logical()).toEqual([
      { cardIds: [b?.id], currentCardId: b?.id },
      { cardIds: [a?.id], currentCardId: a?.id },
    ]);
    expect((await setCurrent(split.logicalCardId, b?.id)).status).toBe(400);

    // An earlier-issued card moving in doesn't take over.
    await move(a?.id, a?.logicalCardId ?? 0);
    expect(await logical()).toEqual([{ cardIds: [a?.id, b?.id], currentCardId: b?.id }]);
  });
});

describe("activities", () => {
  test("pages newest first with a cursor, and filters", async () => {
    const s = await synced();
    const activities = s.account.activities;
    const all = await ok(activities.$get({ param: s.param, query: {} }));
    expect(all.nextCursor).toBeNull();
    expect(all.items.map((a) => a.kind)).toEqual(["purchase", "fee", "purchase", "purchase", "card_issue"]);

    const seen: number[] = [];
    let cursor: string | undefined;
    do {
      const page = await ok(activities.$get({ param: s.param, query: { limit: "2", cursor } }));
      seen.push(...page.items.map((a) => a.id));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(seen).toEqual(all.items.map((a) => a.id));

    const query = async (q: Record<string, string>) =>
      (await ok(activities.$get({ param: s.param, query: q }))).items.map((a) => a.description);
    expect(await query({ kind: "fee,card_issue" })).toHaveLength(2);
    expect(await query({ excludeKind: "fee" })).toHaveLength(all.items.length - 1);
    expect(await query({ kind: "fee,card_issue", excludeKind: "fee" })).toHaveLength(1);
    expect(await query({ q: "cafe" })).toEqual(["CAFE SPRINGFIELD USA"]);
    expect(await query({ q: "%" })).toEqual([]);
    // A stale hold is its own status: pending means the rest, and the statuses chosen combine.
    expect(await query({ status: "stale" })).toEqual(["KIOSK SPRINGFIELD USA"]);
    // The only pending row is the stale one.
    expect(await query({ status: "pending" })).toEqual([]);
    expect(await query({ status: "pending,stale" })).toEqual(["KIOSK SPRINGFIELD USA"]);
    expect(await query({ status: "settled,stale" })).toEqual(
      all.items.filter((a) => a.status === "settled" || a.stale).map((a) => a.description),
    );
    expect(await query({ from: "2026-10-10T00:00:00.000Z", to: "2026-10-12T00:00:00.000Z" })).toHaveLength(2);
    const b = (await s.cardsByTwofiatId()).get(CARD_B);
    expect(await query({ cardId: String(b?.id) })).toEqual(["CAFE SPRINGFIELD USA"]);
    expect(await query({ logicalCardId: String(b?.logicalCardId) })).toEqual(["CAFE SPRINGFIELD USA"]);
    expect((await activities.$get({ param: s.param, query: { cursor: "junk" } })).status).toBe(400);

    const findings = await ok(s.account.findings.$get({ param: s.param, query: {} }));
    const staleFinding = findings.find((f) => f.kind === "stale-authorization");
    expect(await query({ findingId: String(staleFinding?.id) })).toEqual(["KIOSK SPRINGFIELD USA"]);
    expect(await query({ findingId: "999" })).toEqual([]);
  });

  test("one activity comes with 2fiat's rows behind it and the findings that point at it", async () => {
    const s = await synced();
    const list = await ok(s.account.activities.$get({ param: s.param, query: { status: "stale" } }));
    const stale = list.items[0];
    const res = await s.account.activities[":activityId"].$get({
      param: { ...s.param, activityId: String(stale?.id) },
    });
    const detail = await res.json();
    expect(detail).toMatchObject({ stale: true, status: "pending" });
    expect(detail.sources.transactions.map((t) => t.twofiatId)).toEqual([s.authOld.id]);
    expect(detail.sources.orders).toEqual([]);
    const findings = await ok(s.account.findings.$get({ param: s.param, query: {} }));
    expect(findings.filter((f) => detail.findingIds.includes(f.id)).map((f) => f.kind)).toEqual([
      "stale-authorization",
    ]);
    expect(
      (await s.account.activities[":activityId"].$get({ param: { ...s.param, activityId: "999" } })).status,
    ).toBe(404);
  });
});

describe("categories and notes", () => {
  test("an account has its own categories, with colours, usage counts and unique names", async () => {
    const s = await synced();
    const cats = s.cats.categories;
    const groceries = await ok(cats.$post({ json: { name: "Groceries" } }));
    const travel = await ok(cats.$post({ json: { name: "  Travel " } }));
    const eating = await ok(cats.$post({ json: { name: "eating out", color: "blue" } }));
    // Each takes the palette's least-used colour, unless one is given.
    expect([groceries.color, travel.color, eating.color]).toEqual(["blue", "orange", "blue"]);
    expect(travel.name).toBe("Travel");
    expect((await ok(cats.$post({ json: { name: "Fun" } }))).color).toBe("aqua");
    expect((await cats.$post({ json: { name: "groceries" } })).status).toBe(409);
    expect((await cats.$post({ json: { name: "X", color: "teal" as never } })).status).toBe(400);
    expect((await cats.$post({ json: { name: " " } })).status).toBe(400);

    const one = cats[":categoryId"];
    const param = (c: { id: number }) => ({ param: { categoryId: String(c.id) } });
    expect((await one.$patch({ ...param(travel), json: { name: "GROCERIES" } })).status).toBe(409);
    expect(await ok(one.$patch({ ...param(travel), json: { name: "Trips", color: "red" } }))).toMatchObject({
      name: "Trips",
      color: "red",
    });
    // Renaming to itself in another case is fine.
    expect((await ok(one.$patch({ ...param(groceries), json: { name: "groceries" } }))).name).toBe(
      "groceries",
    );
    expect((await ok(cats.$get())).map((c) => c.name)).toEqual(["eating out", "Fun", "groceries", "Trips"]);

    // Another user can't see or change them.
    await createUser(s.db, "other", await hashPassword(PASSWORD));
    const other = client(s.app);
    await other.api.auth.login.$post({ json: { username: "other", password: PASSWORD } });
    const theirs = other.inAccount(s.accountId).categories;
    expect((await theirs.$get()).status).toBe(404);
    expect((await theirs[":categoryId"].$delete(param(travel))).status).toBe(404);
    expect((await client(s.app).inAccount(s.accountId).categories.$get()).status).toBe(401);
  });

  test("two accounts of one user don't share categories", async () => {
    const s = await synced();
    const groceries = await ok(s.cats.categories.$post({ json: { name: "Groceries" } }));
    const second = await ok(s.api.accounts.$post({ json: { label: "second", token: NEW_TOKEN } }));
    await s.runner.sync(second.id, "manual");
    const cats = s.inAccount(second.id).categories;
    expect(await ok(cats.$get())).toEqual([]);

    // The same name is free there, and takes the palette's first colour afresh.
    expect(await ok(cats.$post({ json: { name: "Groceries" } }))).toMatchObject({ color: "blue" });
    // The first account's category can't be reached through the second.
    const param = { param: { categoryId: String(groceries.id) } };
    expect((await cats[":categoryId"].$patch({ ...param, json: { name: "X" } })).status).toBe(404);
    expect((await cats[":categoryId"].$delete(param)).status).toBe(404);

    // Nor set on the second's activities, one at a time or in bulk.
    const accountParam = { accountId: String(second.id) };
    const { items } = await ok(
      s.account.activities.$get({ param: accountParam, query: { kind: "purchase" } }),
    );
    const activity = items[0] as (typeof items)[number];
    const one = s.account.activities[":activityId"].annotation.$patch({
      param: { ...accountParam, activityId: String(activity.id) },
      json: { categoryId: groceries.id },
    });
    expect((await one).status).toBe(400);
    const bulk = s.account.activities.categorize.$post({
      param: accountParam,
      json: { activityIds: [activity.id], categoryId: groceries.id },
    });
    expect((await bulk).status).toBe(400);
  });

  test("spending takes a category, anything takes a note, and both filter and search", async () => {
    const s = await synced();
    const groceries = await ok(s.cats.categories.$post({ json: { name: "Groceries" } }));
    const activities = s.account.activities;
    const all = (await ok(activities.$get({ param: s.param, query: {} }))).items;
    const byDescription = (d: string) => all.find((a) => a.description === d) as (typeof all)[number];
    const shop = byDescription("SHOP SPRINGFIELD USA");
    const fee = all.find((a) => a.kind === "fee") as (typeof all)[number];
    expect(shop).toMatchObject({ categorizable: true, categoryId: null, note: null });
    expect(fee.categorizable).toBe(false);

    const annotate = (a: { id: number }, json: { categoryId?: number | null; note?: string | null }) =>
      activities[":activityId"].annotation.$patch({ param: { ...s.param, activityId: String(a.id) }, json });
    expect(await ok(annotate(shop, { categoryId: groceries.id }))).toMatchObject({
      categoryId: groceries.id,
    });
    // Each change leaves the other field alone.
    expect(await ok(annotate(shop, { note: "  milk and eggs " }))).toMatchObject({
      categoryId: groceries.id,
      note: "milk and eggs",
    });
    expect((await annotate(fee, { categoryId: groceries.id })).status).toBe(400);
    expect(await ok(annotate(fee, { note: "every purchase has one" }))).toMatchObject({
      note: "every purchase has one",
    });
    // The list shows a note on an activity with no category too.
    expect(
      (await ok(activities.$get({ param: s.param, query: { kind: "fee" } }))).items.find(
        (a) => a.id === fee.id,
      ),
    ).toMatchObject({ categoryId: null, note: "every purchase has one" });
    expect((await annotate(shop, { categoryId: 999 })).status).toBe(400);
    expect((await annotate(shop, { note: "x".repeat(2001) })).status).toBe(400);

    const query = async (q: Record<string, string>) =>
      (await ok(activities.$get({ param: s.param, query: q }))).items.map((a) => a.description);
    expect(await query({ category: String(groceries.id) })).toEqual(["SHOP SPRINGFIELD USA"]);
    // Uncategorised means spending only: the fee and the card issue aren't in it.
    expect(await query({ category: "none" })).toEqual(["CAFE SPRINGFIELD USA", "KIOSK SPRINGFIELD USA"]);
    expect(await query({ category: `none,${groceries.id}` })).toHaveLength(3);
    expect((await activities.$get({ param: s.param, query: { category: "abc" } })).status).toBe(400);
    expect(await query({ q: "eggs" })).toEqual(["SHOP SPRINGFIELD USA"]);
    const detail = await ok(
      activities[":activityId"].$get({ param: { ...s.param, activityId: String(shop.id) } }),
    );
    expect(detail).toMatchObject({ categoryId: groceries.id, note: "milk and eggs" });
    expect((await ok(s.cats.categories.$get()))[0]?.activityCount).toBe(1);

    // Clearing both deletes the annotation; a full rebuild keeps them.
    await ok(annotate(fee, { note: null }));
    expect(s.db.select().from(activityAnnotations).all()).toHaveLength(1);
    markForRebuild(s.db, s.accountId);
    await s.runner.sync(s.accountId, "manual");
    expect(await query({ category: String(groceries.id) })).toEqual(["SHOP SPRINGFIELD USA"]);

    // Deleting the category makes its activities uncategorised, and keeps their notes.
    expect(
      (await s.cats.categories[":categoryId"].$delete({ param: { categoryId: String(groceries.id) } }))
        .status,
    ).toBe(204);
    expect(
      await ok(activities[":activityId"].$get({ param: { ...s.param, activityId: String(shop.id) } })),
    ).toMatchObject({
      categoryId: null,
      note: "milk and eggs",
    });
  });

  test("a category can be set on the other uncategorised purchases from the same merchant", async () => {
    const s = await synced();
    s.twofiat.state.transactions.push(
      authorization({
        card: CARD_B,
        at: "2026-10-18T08:00:00.000Z",
        amount: "-3.00",
        description: "SHOP SPRINGFIELD USA",
      }),
      authorization({
        card: CARD_A,
        at: "2026-10-18T09:00:00.000Z",
        amount: "-4.00",
        description: "SHOP 0042 SPRINGFIELD USA",
      }),
      authorization({
        card: CARD_A,
        at: "2026-10-18T10:00:00.000Z",
        amount: "-5.00",
        description: "SHOPPING SPRINGFIELD USA",
      }),
    );
    await s.runner.sync(s.accountId, "manual");
    const groceries = await ok(s.cats.categories.$post({ json: { name: "Groceries" } }));
    const activities = s.account.activities;
    const all = (await ok(activities.$get({ param: s.param, query: {} }))).items;
    const shops = all.filter((a) => a.description.startsWith("SHOP "));
    const first = shops.at(-1) as (typeof all)[number];
    const same = async () =>
      (
        await ok(
          activities[":activityId"]["same-merchant"].$get({
            param: { ...s.param, activityId: String(first.id) },
          }),
        )
      ).activityIds;
    // Across cards, newest first, with references left out of the match, and never itself.
    expect(await same()).toEqual(shops.slice(0, -1).map((a) => a.id));

    const categorize = (json: { activityIds: number[]; categoryId: number }) =>
      activities.categorize.$post({ param: s.param, json });
    const fee = all.find((a) => a.kind === "fee") as (typeof all)[number];
    expect((await categorize({ activityIds: [fee.id], categoryId: groceries.id })).status).toBe(400);
    expect((await categorize({ activityIds: [999], categoryId: groceries.id })).status).toBe(400);
    expect(await ok(categorize({ activityIds: await same(), categoryId: groceries.id }))).toEqual({
      count: 2,
    });
    // Categorised ones are no longer offered.
    expect(await same()).toEqual([]);
  });
});

describe("category rules", () => {
  const rulesApi = (s: Awaited<ReturnType<typeof synced>>) => s.cats.categories.rules;
  const purchases = async (s: Awaited<ReturnType<typeof synced>>) =>
    (await ok(s.account.activities.$get({ param: s.param, query: { kind: "purchase,refund" } }))).items;

  test("are kept per account, in order, with their patterns stored as matched", async () => {
    const s = await synced();
    const groceries = await ok(s.cats.categories.$post({ json: { name: "Groceries" } }));
    const rules = rulesApi(s);
    const merchant = await ok(
      rules.$post({
        json: { categoryId: groceries.id, match: "merchant", pattern: "SHOP 0042 SPRINGFIELD USA" },
      }),
    );
    expect(merchant).toMatchObject({
      match: "merchant",
      pattern: "shop springfield",
      position: 0,
      activityCount: 0,
    });
    const contains = await ok(
      rules.$post({ json: { categoryId: groceries.id, match: "contains", pattern: " CAFE " } }),
    );
    expect(contains).toMatchObject({ pattern: "cafe", position: 1 });
    expect(
      (await rules.$post({ json: { categoryId: groceries.id, match: "contains", pattern: "Cafe" } })).status,
    ).toBe(409);
    expect(
      (await rules.$post({ json: { categoryId: groceries.id, match: "merchant", pattern: "1234" } })).status,
    ).toBe(400);
    expect((await rules.$post({ json: { categoryId: 999, match: "contains", pattern: "x" } })).status).toBe(
      400,
    );

    // Uncategorised spending they'd match: SHOP, and CAFE (in its description or posted one).
    expect(await ok(rules.preview.$get({ query: { match: "contains", pattern: "springfield" } }))).toEqual({
      count: 3,
    });
    expect(
      await ok(rules.preview.$get({ query: { match: "merchant", pattern: "CAFE SPRINGFIELD USA" } })),
    ).toEqual({
      count: 1,
    });

    expect((await rules.order.$put({ json: { ids: [contains.id] } })).status).toBe(400);
    expect((await rules.order.$put({ json: { ids: [contains.id, merchant.id] } })).status).toBe(204);
    expect((await ok(rules.$get())).map((r) => r.id)).toEqual([contains.id, merchant.id]);

    await createUser(s.db, "other", await hashPassword(PASSWORD));
    const other = client(s.app);
    await other.api.auth.login.$post({ json: { username: "other", password: PASSWORD } });
    const theirs = other.inAccount(s.accountId).categories.rules;
    expect((await theirs.$get()).status).toBe(404);
    expect(
      (await theirs[":ruleId"].$delete({ param: { ruleId: String(merchant.id) }, query: {} })).status,
    ).toBe(404);
  });

  test("only touch their own account, even for the same owner and the same spending", async () => {
    const s = await synced();
    const second = await ok(s.api.accounts.$post({ json: { label: "second", token: NEW_TOKEN } }));
    await s.runner.sync(second.id, "manual");
    const food = await ok(s.cats.categories.$post({ json: { name: "Food" } }));
    const rule = await ok(
      s.cats.categories.rules.$post({ json: { categoryId: food.id, match: "contains", pattern: "shop" } }),
    );
    const param = { param: { ruleId: String(rule.id) } };

    // The second account's matching spending isn't counted, and stays uncategorised when the rule is applied.
    expect(await ok(s.cats.categories.rules[":ruleId"].matches.$get(param))).toEqual({ count: 1 });
    expect(await ok(s.cats.categories.rules[":ruleId"].apply.$post(param))).toEqual({ count: 1 });
    const { items } = await ok(
      s.account.activities.$get({ param: { accountId: String(second.id) }, query: { kind: "purchase" } }),
    );
    expect(items.filter((a) => a.categoryId !== null)).toEqual([]);

    // The database refuses a rule whose category is another account's, whatever the API does.
    expect(() =>
      s.db
        .insert(categoryRules)
        .values({ accountId: second.id, categoryId: food.id, match: "contains", pattern: "y", position: 0 })
        .run(),
    ).toThrow(/FOREIGN KEY/);

    // A rule can't take another account's category, or be reached through another account.
    const rules = s.inAccount(second.id).categories.rules;
    expect(
      (await rules.$post({ json: { categoryId: food.id, match: "contains", pattern: "x" } })).status,
    ).toBe(400);
    expect((await rules[":ruleId"].apply.$post(param)).status).toBe(404);
  });

  test("categorise a sync's new spending only, the first match winning, and never what's categorised", async () => {
    const s = await synced();
    const food = await ok(s.cats.categories.$post({ json: { name: "Food" } }));
    const fun = await ok(s.cats.categories.$post({ json: { name: "Fun" } }));
    const rules = rulesApi(s);
    await ok(
      rules.$post({ json: { categoryId: food.id, match: "merchant", pattern: "SHOP SPRINGFIELD USA" } }),
    );
    await ok(rules.$post({ json: { categoryId: fun.id, match: "contains", pattern: "shop" } }));

    s.twofiat.state.transactions.push(
      authorization({
        card: CARD_A,
        at: "2026-10-19T08:00:00.000Z",
        amount: "-3.00",
        description: "SHOP SPRINGFIELD USA",
      }),
      authorization({
        card: CARD_B,
        at: "2026-10-19T09:00:00.000Z",
        amount: "-4.00",
        description: "GIFT SHOP SHELBYVILLE USA",
      }),
    );
    await s.runner.sync(s.accountId, "manual");
    const items = await purchases(s);
    const category = (description: string, at?: string) =>
      items.find((a) => a.description === description && (at === undefined || a.occurredAt === at));
    // The new SHOP matches both: the merchant rule comes first. The new GIFT SHOP only contains "shop".
    expect(category("SHOP SPRINGFIELD USA", "2026-10-19T08:00:00.000Z")).toMatchObject({
      categoryId: food.id,
    });
    expect(category("GIFT SHOP SHELBYVILLE USA")).toMatchObject({ categoryId: fun.id });
    expect(category("SHOP SPRINGFIELD USA", "2026-10-19T08:00:00.000Z")?.categoryRuleId).not.toBeNull();
    // The SHOP from the first sync was there before the rules: left alone.
    const old = items.find(
      (a) => a.description === "SHOP SPRINGFIELD USA" && a.occurredAt !== "2026-10-19T08:00:00.000Z",
    );
    expect(old).toMatchObject({ categoryId: null, categoryRuleId: null });

    // A manual change takes the activity off the rule.
    const tagged = category("GIFT SHOP SHELBYVILLE USA") as (typeof items)[number];
    const changed = await ok(
      s.account.activities[":activityId"].annotation.$patch({
        param: { ...s.param, activityId: String(tagged.id) },
        json: { categoryId: food.id },
      }),
    );
    expect(changed).toMatchObject({ categoryId: food.id, categoryRuleId: null });
  });

  test("apply to existing spending on request, and on change or deletion keep, move or clear what they set", async () => {
    const s = await synced();
    const food = await ok(s.cats.categories.$post({ json: { name: "Food" } }));
    const treats = await ok(s.cats.categories.$post({ json: { name: "Treats" } }));
    const rules = rulesApi(s);
    const rule = await ok(
      rules.$post({ json: { categoryId: food.id, match: "contains", pattern: "springfield" } }),
    );
    const one = rules[":ruleId"];
    const param = { param: { ruleId: String(rule.id) } };

    // The kiosk was categorised by hand first, so the rule leaves it.
    const kiosk = (await purchases(s)).find((a) => a.description === "KIOSK SPRINGFIELD USA");
    if (!kiosk) throw new Error("no kiosk purchase");
    await ok(
      s.account.activities[":activityId"].annotation.$patch({
        param: { ...s.param, activityId: String(kiosk.id) },
        json: { categoryId: treats.id },
      }),
    );
    expect(await ok(one.matches.$get(param))).toEqual({ count: 2 });
    expect(await ok(one.apply.$post(param))).toEqual({ count: 2 });
    expect(await ok(one.matches.$get(param))).toEqual({ count: 0 });
    expect((await ok(rules.$get()))[0]?.activityCount).toBe(2);
    expect((await purchases(s)).find((a) => a.id === kiosk.id)?.categoryId).toBe(treats.id);

    // Moving: what it set follows it to the new category.
    await ok(one.$patch({ ...param, json: { categoryId: treats.id, move: true } }));
    expect((await purchases(s)).filter((a) => a.categoryRuleId === rule.id).map((a) => a.categoryId)).toEqual(
      [treats.id, treats.id],
    );
    // Not moving: they keep their category, no longer as the rule's.
    await ok(one.$patch({ ...param, json: { categoryId: food.id } }));
    expect((await purchases(s)).filter((a) => a.categoryRuleId === rule.id)).toEqual([]);
    expect((await purchases(s)).filter((a) => a.categoryId === treats.id)).toHaveLength(3);

    // Deleting with clear: what it set goes back to uncategorised; what the user set stays.
    const shop = (await purchases(s)).find((a) => a.description === "SHOP SPRINGFIELD USA");
    if (!shop) throw new Error("no shop purchase");
    await ok(
      s.account.activities[":activityId"].annotation.$patch({
        param: { ...s.param, activityId: String(shop.id) },
        json: { categoryId: null, note: "weekly" },
      }),
    );
    expect(await ok(one.apply.$post(param))).toEqual({ count: 1 });
    expect((await one.$delete({ ...param, query: { clear: "true" } })).status).toBe(204);
    const cleared = await purchases(s);
    expect(cleared.find((a) => a.id === shop.id)).toMatchObject({ categoryId: null, note: "weekly" });
    expect(cleared.filter((a) => a.categoryId === treats.id)).toHaveLength(2);
    // Without clear, what it set stays, untagged.
    const again = await ok(
      rules.$post({ json: { categoryId: food.id, match: "merchant", pattern: "SHOP SPRINGFIELD USA" } }),
    );
    const againParam = { param: { ruleId: String(again.id) } };
    expect(await ok(rules[":ruleId"].apply.$post(againParam))).toEqual({ count: 1 });
    expect((await rules[":ruleId"].$delete({ ...againParam, query: {} })).status).toBe(204);
    expect((await purchases(s)).find((a) => a.id === shop.id)).toMatchObject({
      categoryId: food.id,
      categoryRuleId: null,
    });
  });
  test("go with their category: deleting it deletes them, and what they set becomes uncategorised", async () => {
    const s = await synced();
    const food = await ok(s.cats.categories.$post({ json: { name: "Food" } }));
    const fun = await ok(s.cats.categories.$post({ json: { name: "Fun" } }));
    const rules = rulesApi(s);
    const shop = await ok(rules.$post({ json: { categoryId: food.id, match: "contains", pattern: "shop" } }));
    await ok(rules.$post({ json: { categoryId: food.id, match: "contains", pattern: "cafe" } }));
    const kiosk = await ok(
      rules.$post({ json: { categoryId: fun.id, match: "contains", pattern: "kiosk" } }),
    );
    await ok(rules[":ruleId"].apply.$post({ param: { ruleId: String(shop.id) } }));
    expect((await ok(s.cats.categories.$get())).map((c) => [c.name, c.activityCount, c.ruleCount])).toEqual([
      ["Food", 1, 2],
      ["Fun", 0, 1],
    ]);

    expect(
      (await s.cats.categories[":categoryId"].$delete({ param: { categoryId: String(food.id) } })).status,
    ).toBe(204);
    expect((await ok(rules.$get())).map((r) => r.id)).toEqual([kiosk.id]);
    const set = (await purchases(s)).filter((a) => a.categoryId !== null || a.categoryRuleId !== null);
    expect(set).toEqual([]);
    expect(s.db.select().from(activityAnnotations).all()).toEqual([]);
  });
});

describe("adjustments", () => {
  test("an adjustment closes a gap without a sync, and survives a full rebuild", async () => {
    const s = await synced();
    // 2fiat's support credits card A $5 by hand: no row says so.
    s.twofiat.state.cards[0] = card({ id: CARD_A, balance: 17.5 });
    s.clock.now = new Date("2026-10-21T12:00:00.000Z");
    await s.runner.sync(s.accountId, "manual");
    const cardA = async () => (await s.cardsByTwofiatId()).get(CARD_A);
    const a = await cardA();
    expect(a?.balance?.gapCents).toBe(500);
    s.twofiat.calls.length = 0;

    const adjustments = s.account.adjustments;
    const created = await ok(
      adjustments.$post({
        param: s.param,
        json: {
          cardId: a?.id ?? 0,
          cents: 500,
          occurredAt: "2026-10-21T09:00:00.000Z",
          note: "Support credit",
        },
      }),
    );
    expect(created).toMatchObject({ cardId: a?.id, cents: 500, occurredAt: "2026-10-21T09:00:00.000Z" });
    expect(s.twofiat.calls).toEqual([]);
    expect((await cardA())?.balance).toMatchObject({ ledgerCents: 1750, gapCents: 0 });
    expect(await ok(s.account.findings.$get({ param: s.param, query: { kind: "balance-gap" } }))).toEqual([]);

    const adjustmentActivities = async () =>
      (await ok(s.account.activities.$get({ param: s.param, query: { kind: "adjustment" } }))).items;
    expect(await adjustmentActivities()).toMatchObject([
      { id: created.activityId, amountCents: 500, status: "settled", description: "Support credit" },
    ]);
    const activityParam = { ...s.param, activityId: String(created.activityId) };
    const detail = await ok(s.account.activities[":activityId"].$get({ param: activityParam }));
    expect(detail.sources).toMatchObject({ transactions: [], orders: [], adjustment: { id: created.id } });

    // A full rebuild re-normalises every raw row, and leaves the adjustment's activity as it was.
    markForRebuild(s.db, s.accountId);
    reevaluate(s.db, s.accountId, s.clock.now);
    expect((await adjustmentActivities()).map((x) => x.id)).toEqual([created.activityId]);
    expect((await cardA())?.balance?.gapCents).toBe(0);

    const param = { ...s.param, adjustmentId: String(created.id) };
    await ok(adjustments[":adjustmentId"].$patch({ param, json: { cents: 300 } }));
    expect((await cardA())?.balance?.gapCents).toBe(200);
    expect((await adjustments[":adjustmentId"].$delete({ param })).status).toBe(204);
    expect((await cardA())?.balance?.gapCents).toBe(500);
    expect((await s.account.activities[":activityId"].$get({ param: activityParam })).status).toBe(404);
    expect(await ok(adjustments.$get({ param: s.param, query: {} }))).toEqual([]);

    expect(
      (
        await adjustments.$post({
          param: s.param,
          json: { cardId: a?.id ?? 0, cents: 0, occurredAt: created.occurredAt, note: "x" },
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await adjustments.$post({
          param: s.param,
          json: { cardId: 999, cents: 1, occurredAt: created.occurredAt, note: "x" },
        })
      ).status,
    ).toBe(404);
    expect((await adjustments[":adjustmentId"].$delete({ param })).status).toBe(404);
  });

  test("one that completes a short top-up settles both the gap and the shortfall", async () => {
    const s = await synced();
    // A $100 top-up paid short, so 2fiat credited a cent; support credited the rest by hand, with no row.
    const short = order({ card: CARD_A, at: "2026-10-15T10:00:00.000Z", amount: 100, credited: "0.01" });
    s.twofiat.state.orders.push(short);
    s.twofiat.state.cards[0] = card({ id: CARD_A, balance: 112.5 });
    await s.runner.sync(s.accountId, "manual");
    const open = async () =>
      (
        await ok(s.account.findings.$get({ param: s.param, query: { kind: "balance-gap,credit-shortfall" } }))
      ).map((f) => [f.kind, f.cents]);
    expect(await open()).toEqual(
      expect.arrayContaining([
        ["balance-gap", 9999],
        ["credit-shortfall", -9999],
      ]),
    );
    const shortfall = (
      await ok(s.account.findings.$get({ param: s.param, query: { kind: "credit-shortfall" } }))
    )[0];
    const a = (await s.cardsByTwofiatId()).get(CARD_A);
    const fields = { cardId: a?.id ?? 0, occurredAt: "2026-10-16T09:00:00.000Z", note: "Support made it up" };

    // Naming a top-up that isn't one is refused.
    const notTopup = (await ok(s.account.activities.$get({ param: s.param, query: { kind: "purchase" } })))
      .items[0];
    expect(
      (
        await s.account.adjustments.$post({
          param: s.param,
          json: { ...fields, cents: 9999, topupActivityId: notTopup?.id ?? 0 },
        })
      ).status,
    ).toBe(404);

    const created = await ok(
      s.account.adjustments.$post({
        param: s.param,
        json: { ...fields, cents: 9999, topupActivityId: shortfall?.activityIds[0] ?? 0 },
      }),
    );
    expect(created.order).toMatchObject({ twofiatId: short.id });
    expect(await open()).toEqual([]);
    expect((await s.cardsByTwofiatId()).get(CARD_A)?.balance?.gapCents).toBe(0);
  });

  test("one from before an inferred opening balance moves the opening, not the gap", async () => {
    // Card B's opening balance was inferred as $120 at the first sync, on the 20th at noon.
    const s = await synced();
    const cardB = async () => (await s.cardsByTwofiatId()).get(CARD_B);
    const b = await cardB();
    const add = (cents: number, occurredAt: string) =>
      ok(
        s.account.adjustments.$post({
          param: s.param,
          json: { cardId: b?.id ?? 0, cents, occurredAt, note: "x" },
        }),
      );

    // Money moved before the inference was already in the inferred opening: it moves out of it.
    const early = await add(2000, "2026-10-01T00:00:00.000Z");
    expect(await cardB()).toMatchObject({
      openingBalance: { cents: 10_000, source: "inferred" },
      balance: { ledgerCents: 10_000, gapCents: 0 },
    });
    // Money moved after it is new: it shows in the gap.
    await add(-1000, "2026-10-20T13:00:00.000Z");
    expect(await cardB()).toMatchObject({ openingBalance: { cents: 10_000 }, balance: { gapCents: 1000 } });
    // Moving the early one past the inference gives its money back to the opening.
    await ok(
      s.account.adjustments[":adjustmentId"].$patch({
        param: { ...s.param, adjustmentId: String(early.id) },
        json: { occurredAt: "2026-10-20T14:00:00.000Z" },
      }),
    );
    expect(await cardB()).toMatchObject({ openingBalance: { cents: 12_000 }, balance: { gapCents: -1000 } });

    // An opening balance the user entered is theirs: adjustments never move it.
    await ok(
      s.account.cards[":cardId"]["opening-balance"].$put({
        param: { ...s.param, cardId: String(b?.id) },
        json: { cents: 12_000 },
      }),
    );
    await add(500, "2026-10-01T00:00:00.000Z");
    expect((await cardB())?.openingBalance).toMatchObject({ cents: 12_000, source: "entered" });
  });
});

describe("findings", () => {
  test("lists open findings, marks one explained, and shows resolved ones", async () => {
    const s = await synced();
    const findings = s.account.findings;
    const open = await ok(findings.$get({ param: s.param, query: {} }));
    const stale = open.find((f) => f.kind === "stale-authorization");
    expect(stale).toMatchObject({
      firstSeenAt: "2026-10-20T12:00:00.000Z",
      resolvedAt: null,
      explainedAt: null,
    });

    const param = { ...s.param, findingId: String(stale?.id) };
    const explained = await (
      await findings[":findingId"].$patch({ param, json: { explanation: "a kiosk hold" } })
    ).json();
    expect(explained).toMatchObject({ explanation: "a kiosk hold", explainedAt: "2026-10-20T12:00:00.000Z" });
    // Explained findings leave the open list for their own, until the data resolves them.
    const ids = async (status?: "explained") =>
      (await ok(findings.$get({ param: s.param, query: status ? { status } : {} }))).map((f) => f.id);
    expect(await ids()).not.toContain(stale?.id);
    expect(await ids("explained")).toEqual([stale?.id]);
    const unexplained = await (
      await findings[":findingId"].$patch({ param, json: { explanation: null } })
    ).json();
    expect(unexplained).toMatchObject({ explanation: null, explainedAt: null });

    // Card A's balance drops with no row to explain it, then comes back: the gap opens and resolves.
    const syncWithBalance = async (balance: number, at: string) => {
      s.twofiat.state.cards[0] = card({ id: CARD_A, balance });
      s.clock.now = new Date(at);
      await s.runner.sync(s.accountId, "manual");
    };
    await syncWithBalance(11.5, "2026-10-21T12:00:00.000Z");
    const gap = (await ok(findings.$get({ param: s.param, query: { kind: "balance-gap" } })))[0];
    expect(gap).toMatchObject({ cents: -100, firstSeenAt: "2026-10-21T12:00:00.000Z" });
    await syncWithBalance(12.5, "2026-10-22T12:00:00.000Z");
    const resolved = await ok(findings.$get({ param: s.param, query: { status: "resolved" } }));
    expect(resolved).toMatchObject([{ id: gap?.id, resolvedAt: "2026-10-22T12:00:00.000Z" }]);
    const all = await ok(findings.$get({ param: s.param, query: { status: "all" } }));
    expect(all).toHaveLength(open.length + 1);
  });
});

describe("fee schedules", () => {
  test("accepting 2fiat's fees stops the advertised finding, and a month off the schedule is found", async () => {
    const s = await synced();
    // Four fees too many on card A: $2.50 charged for an authorisation and a posting.
    for (const at of ["10:00", "12:00", "14:00", "16:00"]) {
      s.twofiat.state.transactions.push(fee({ card: CARD_A, at: `2026-10-14T${at}:01.000Z` }));
    }
    await s.runner.sync(s.accountId, "manual");
    const openKinds = async () =>
      (await ok(s.account.findings.$get({ param: s.param, query: {} }))).map((f) => [f.kind, f.cents]);
    expect(await openKinds()).toContainEqual(["fees-above-advertised", -200]);

    const a = (await s.cardsByTwofiatId()).get(CARD_A);
    const schedules = s.account["fee-schedules"];
    const suggestion = await ok(
      schedules.suggestion.$get({ param: s.param, query: { cardId: String(a?.id), kind: "transaction" } }),
    );
    if (suggestion.kind !== "transaction") throw new Error("not a transaction suggestion");
    expect(suggestion).toEqual({
      product: a?.product,
      kind: "transaction",
      effectiveFrom: s.rows.feeA.createdAt,
      authorizationFeeCents: 50,
      postingFeeCents: 50,
    });

    const created = await schedules.$post({
      param: s.param,
      json: { ...suggestion, note: "2fiat charges postings too" },
    });
    expect(created.status).toBe(201);
    const schedule = (await created.json()) as { id: number };
    // The advert no longer applies; October is off the accepted schedule by the four extra fees, less one allowed.
    expect(await openKinds()).not.toContainEqual(expect.arrayContaining(["fees-above-advertised"]));
    expect(await openKinds()).toContainEqual(["transaction-fees-off-schedule", -150]);
    const month = (
      await ok(s.account.findings.$get({ param: s.param, query: { kind: "transaction-fees-off-schedule" } }))
    )[0];
    expect(month).toMatchObject({ scope: "2026-10", message: expect.stringMatching(/^In October 2026, /) });
    expect(
      (await ok(s.account.findings.$get({ param: s.param, query: {} }))).find(
        (f) => f.kind === "stale-authorization",
      )?.scope,
    ).toBeNull();
    expect((await schedules.$post({ param: s.param, json: { ...suggestion, note: "again" } })).status).toBe(
      409,
    );

    // $2.00 an authorisation matches what was charged.
    const param = { ...s.param, scheduleId: String(schedule.id) };
    expect((await schedules[":scheduleId"].$patch({ param, json: { rateBps: 600 } })).status).toBe(400);
    await ok(schedules[":scheduleId"].$patch({ param, json: { authorizationFeeCents: 200 } }));
    expect(await openKinds()).not.toContainEqual(expect.arrayContaining(["transaction-fees-off-schedule"]));
    const fees = await ok(
      s.account["logical-cards"][":logicalCardId"].fees.$get({
        param: { ...s.param, logicalCardId: String(a?.logicalCardId) },
      }),
    );
    expect(fees.cards.map((c) => c.transaction)).toEqual([
      {
        chargedCents: 250,
        advertisedCents: 50,
        accepted: { since: s.rows.feeA.createdAt, chargedCents: 250, expectedCents: 250 },
      },
    ]);
    expect(
      (await ok(schedules.$get({ param: s.param, query: {} }))).map((x) => x.authorizationFeeCents),
    ).toEqual([200]);

    // Without it, the advert applies again.
    expect((await schedules[":scheduleId"].$delete({ param })).status).toBe(204);
    expect(await openKinds()).toContainEqual(["fees-above-advertised", -200]);
  });

  test("rejects a schedule for a product the account has no card of", async () => {
    const s = await synced();
    const res = await s.account["fee-schedules"].$post({
      param: s.param,
      json: {
        kind: "topup",
        product: "Nope",
        effectiveFrom: "2026-10-01T00:00:00.000Z",
        note: "x",
        rateBps: 650,
      },
    });
    expect(res.status).toBe(400);
  });
});

describe("missing cards", () => {
  test("a card 2fiat stops listing is marked missing and raises a finding, until it's listed again", async () => {
    const s = await synced();
    const listed = s.twofiat.state.cards;
    s.twofiat.state.cards = listed.filter((c) => c.id !== CARD_B);
    s.clock.now = new Date("2026-10-21T12:00:00.000Z");
    await s.runner.sync(s.accountId, "manual");

    const b = (await s.cardsByTwofiatId()).get(CARD_B);
    expect(b?.missingSince).toBe("2026-10-21T12:00:00.000Z");
    expect(b?.reported.cents).toBe(10000);
    const logical = await ok(s.account["logical-cards"].$get({ param: s.param }));
    expect(logical.find((l) => l.id === b?.logicalCardId)?.reportedCents).toBe(0);
    const missing = async () =>
      (
        await ok(s.account.findings.$get({ param: s.param, query: { status: "all", kind: "card-missing" } }))
      ).map((f) => [f.cardId, f.cents, f.resolvedAt !== null]);
    expect(await missing()).toEqual([[b?.id, -10000, false]]);
    const message = (
      await ok(s.account.findings.$get({ param: s.param, query: { kind: "card-missing" } }))
    )[0]?.message;
    expect(message).toBe(
      "2fiat no longer lists this card, since 21 October 2026. Its last reported balance was $100.00.",
    );

    // Back again: no longer missing, and the finding resolves.
    s.twofiat.state.cards = listed;
    s.clock.now = new Date("2026-10-22T12:00:00.000Z");
    await s.runner.sync(s.accountId, "manual");
    expect((await s.cardsByTwofiatId()).get(CARD_B)?.missingSince).toBeNull();
    expect(await missing()).toEqual([[b?.id, -10000, true]]);
  });
});
