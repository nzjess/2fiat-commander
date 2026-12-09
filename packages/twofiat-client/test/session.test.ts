import { describe, expect, test } from "vitest";
import { TwoFiatAuthError, TwoFiatError, TwoFiatRateLimitError, TwoFiatSession } from "../src/index.ts";
import { fakeFetch, json, requireSid, routes, sidCookie } from "./fake-fetch.ts";

const TOKEN = "token1testtoken";
const noSleep = async () => {};

/** A clock that only moves when slept on or advanced, recording each sleep. */
const fakeClock = () => {
  let t = 1_000_000;
  const delays: number[] = [];
  return {
    delays,
    now: () => t,
    sleep: async (ms: number) => {
      delays.push(ms);
      t += ms;
    },
    advance: (ms: number) => {
      t += ms;
    },
  };
};

const exchangeIssuing = (...sids: string[]) => {
  let i = 0;
  return () =>
    json({ ok: true, redirectPath: "/wallet/my-cards" }, { headers: sidCookie(sids[i++] ?? "spent") });
};

describe("TwoFiatSession", () => {
  test("exchanges the token for a sid before the first request", async () => {
    const { fetch, calls } = fakeFetch(
      routes({
        "POST auth/exchange": exchangeIssuing("s1"),
        "GET cards": requireSid("s1", () => json([])),
      }),
    );
    const issued: string[] = [];
    const session = new TwoFiatSession({ token: TOKEN, fetch, onSid: (s) => issued.push(s) });

    expect(await session.get("cards")).toEqual([]);
    expect(calls[0]?.body).toEqual({ token: TOKEN, nextPath: "/wallet/my-cards" });
    expect(calls[1]?.headers["user-agent"]).toMatch(/Mozilla/);
    expect(issued).toEqual(["s1"]);
  });

  test("reuses a given sid and re-exchanges once on 401", async () => {
    const { fetch, calls } = fakeFetch(
      routes({
        "POST auth/exchange": exchangeIssuing("fresh"),
        "GET cards": requireSid("fresh", () => json([])),
      }),
    );
    const session = new TwoFiatSession({ token: TOKEN, sid: "expired", fetch });

    await session.get("cards");
    expect(calls.map((c) => `${c.method} ${c.url.pathname}`)).toEqual([
      "GET /api/v1/cards",
      "POST /api/v1/auth/exchange",
      "GET /api/v1/cards",
    ]);
    expect(session.sid).toBe("fresh");
  });

  test("gives up when a fresh sid is still rejected", async () => {
    const { fetch } = fakeFetch(
      routes({
        "POST auth/exchange": exchangeIssuing("s1", "s2"),
        "GET cards": requireSid("never", () => json([])),
      }),
    );
    const session = new TwoFiatSession({ token: TOKEN, fetch });
    await expect(session.get("cards")).rejects.toMatchObject({ status: 401 });
  });

  test("a rejected token is an auth error", async () => {
    const { fetch } = fakeFetch(
      routes({ "POST auth/exchange": () => json({ error: "bad" }, { status: 400 }) }),
    );
    const session = new TwoFiatSession({ token: TOKEN, fetch });
    await expect(session.get("cards")).rejects.toBeInstanceOf(TwoFiatAuthError);
  });

  test("an exchange without a sid cookie is an auth error", async () => {
    const { fetch } = fakeFetch(routes({ "POST auth/exchange": () => json({ ok: true }) }));
    await expect(new TwoFiatSession({ token: TOKEN, fetch }).exchange()).rejects.toBeInstanceOf(
      TwoFiatAuthError,
    );
  });

  test("retries 5xx and network errors with backoff", async () => {
    let n = 0;
    const { fetch } = fakeFetch(
      routes({
        "GET cards": () => {
          n++;
          if (n === 1) throw new TypeError("fetch failed");
          if (n === 2) return json({}, { status: 503 });
          return json([]);
        },
      }),
    );
    const delays: number[] = [];
    const session = new TwoFiatSession({
      token: TOKEN,
      sid: "s",
      fetch,
      sleep: async (ms) => void delays.push(ms),
      minIntervalMs: 0,
    });

    expect(await session.get("cards")).toEqual([]);
    expect(delays).toEqual([500, 1000]);
  });

  test("retries 429s on their own, longer schedule", async () => {
    const rateLimited = () => json({ error: "rate_limited" }, { status: 429 });
    let n = 0;
    const { fetch } = fakeFetch(
      routes({
        "GET cards": () => {
          n++;
          if (n <= 2) return rateLimited();
          if (n === 3) return json({}, { status: 503 });
          return json([]);
        },
      }),
    );
    const clock = fakeClock();
    const session = new TwoFiatSession({
      token: TOKEN,
      sid: "s",
      fetch,
      ...clock,
      minIntervalMs: 0,
      rateLimitedIntervalMs: 0,
    });

    expect(await session.get("cards")).toEqual([]);
    expect(clock.delays).toEqual([60_000, 90_000, 500]);
  });

  test("honours a Retry-After header, capped at two minutes", async () => {
    let n = 0;
    const { fetch } = fakeFetch(
      routes({
        "GET cards": () => {
          n++;
          if (n === 1) return json({}, { status: 429, headers: { "retry-after": "7" } });
          if (n === 2) return json({}, { status: 429, headers: { "retry-after": "3600" } });
          return json([]);
        },
      }),
    );
    const clock = fakeClock();
    const session = new TwoFiatSession({ token: TOKEN, sid: "s", fetch, ...clock, minIntervalMs: 0 });

    await session.get("cards");
    expect(clock.delays).toEqual([7_000, 120_000]);
  });

  test("gives up on 429 with a rate-limit error once the schedule runs out", async () => {
    const { fetch, calls } = fakeFetch(routes({ "GET cards": () => json({}, { status: 429 }) }));
    const session = new TwoFiatSession({
      token: TOKEN,
      sid: "s",
      fetch,
      ...fakeClock(),
      rateLimitDelaysMs: [1, 2],
    });

    const result = session.get("cards");
    await expect(result).rejects.toBeInstanceOf(TwoFiatRateLimitError);
    await expect(result).rejects.toMatchObject({ status: 429 });
    expect(calls).toHaveLength(3);
  });

  test("reports each 429's wait, and the give-up, to onRateLimit", async () => {
    const { fetch } = fakeFetch(routes({ "GET cards": () => json({}, { status: 429 }) }));
    const events: unknown[] = [];
    const session = new TwoFiatSession({
      token: TOKEN,
      sid: "s",
      fetch,
      ...fakeClock(),
      rateLimitDelaysMs: [5_000, 15_000],
      onRateLimit: (e) => void events.push(e),
    });

    await expect(session.get("cards")).rejects.toBeInstanceOf(TwoFiatRateLimitError);
    expect(events).toEqual([
      { path: "/api/v1/cards", waitMs: 5_000, totalWaitMs: 5_000 },
      { path: "/api/v1/cards", waitMs: 15_000, totalWaitMs: 20_000 },
      { path: "/api/v1/cards", waitMs: null, totalWaitMs: 20_000 },
    ]);
  });

  test("keeps going through any number of 429s, as long as requests keep getting through", async () => {
    let n = 0;
    const { fetch, calls } = fakeFetch(
      routes({ "GET cards": () => (++n % 2 === 1 ? json({}, { status: 429 }) : json([])) }),
    );
    const clock = fakeClock();
    const session = new TwoFiatSession({
      token: TOKEN,
      sid: "s",
      fetch,
      ...clock,
      rateLimitDelaysMs: [5_000],
    });

    for (let i = 0; i < 10; i++) await session.get("cards");
    expect(calls).toHaveLength(20);
  });

  test("slows every later request once 2fiat has sent a 429", async () => {
    let n = 0;
    const { fetch } = fakeFetch(
      routes({ "GET cards": () => (++n === 2 ? json({}, { status: 429 }) : json([])) }),
    );
    const clock = fakeClock();
    const session = new TwoFiatSession({
      token: TOKEN,
      sid: "s",
      fetch,
      ...clock,
      minIntervalMs: 250,
      rateLimitedIntervalMs: 1_500,
      rateLimitDelaysMs: [5_000],
    });

    await session.get("cards");
    await session.get("cards"); // 250 ms pacing, a 429, the 5 s wait, then the retry gets through
    await session.get("cards");
    await session.get("cards");
    expect(clock.delays).toEqual([250, 5_000, 1_500, 1_500]);
  });

  test("a rate-limited exchange is not reported as a rejected token", async () => {
    const { fetch } = fakeFetch(routes({ "POST auth/exchange": () => json({}, { status: 429 }) }));
    const session = new TwoFiatSession({ token: TOKEN, fetch, ...fakeClock(), rateLimitDelaysMs: [] });

    const result = session.exchange();
    await expect(result).rejects.toBeInstanceOf(TwoFiatRateLimitError);
    await expect(result).rejects.not.toBeInstanceOf(TwoFiatAuthError);
  });

  test("spaces requests at least minIntervalMs apart", async () => {
    const { fetch } = fakeFetch(routes({ "GET cards": () => json([]) }));
    const clock = fakeClock();
    const session = new TwoFiatSession({ token: TOKEN, sid: "s", fetch, ...clock, minIntervalMs: 250 });

    await session.get("cards");
    clock.advance(100);
    await session.get("cards");
    await session.get("cards");
    clock.advance(400);
    await session.get("cards");
    expect(clock.delays).toEqual([150, 250]);
  });

  test("stops retrying after maxRetries", async () => {
    const { fetch, calls } = fakeFetch(routes({ "GET cards": () => json({}, { status: 503 }) }));
    const session = new TwoFiatSession({ token: TOKEN, sid: "s", fetch, sleep: noSleep, maxRetries: 2 });

    const result = session.get("cards");
    await expect(result).rejects.toBeInstanceOf(TwoFiatError);
    await expect(result).rejects.toMatchObject({ status: 503 });
    expect(calls).toHaveLength(3);
  });

  test("encodes query parameters and skips undefined ones", async () => {
    const { fetch, calls } = fakeFetch(routes({ "GET vccTransactions": () => json({}) }));
    const session = new TwoFiatSession({ token: TOKEN, sid: "s", fetch });

    await session.get("vccTransactions", { skip: 0, take: 500, cardId: undefined, dateFrom: "2026-10-01" });
    expect(Object.fromEntries(calls[0]?.url.searchParams ?? [])).toEqual({
      skip: "0",
      take: "500",
      dateFrom: "2026-10-01",
    });
  });
});
