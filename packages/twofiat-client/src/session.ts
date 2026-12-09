import { TwoFiatAuthError, TwoFiatError, TwoFiatRateLimitError } from "./errors.ts";

export const DEFAULT_BASE_URL = "https://2fiat.com/api/v1/";

// 2fiat has dropped connections from requests without a browser-like user agent.
const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0 Safari/537.36";

/**
 * How long to wait before each retry of a 429. 2fiat sends no `Retry-After` and no rate-limit headers, only
 * `{"error":"rate_limited"}`. Once limited it stays so for between 50 and 110 s (seen 2026-12-09), so shorter waits
 * only add refused requests. Four 429s in a row, about 4½ minutes, end the request and so the sync.
 */
export const DEFAULT_RATE_LIMIT_DELAYS_MS: readonly number[] = [60_000, 90_000, 120_000];

/** The longest `Retry-After` we'll honour, should 2fiat start sending one. */
const MAX_RETRY_AFTER_MS = 120_000;

/** A 429 from 2fiat: `waitMs` is how long the session will wait before retrying, or null when it's giving up. */
export interface RateLimitEvent {
  path: string;
  waitMs: number | null;
  /** All the time this session has waited out 429s so far, this wait included. */
  totalWaitMs: number;
}

export type Query = Record<string, string | number | undefined>;

export interface SessionOptions {
  /** The account secret: the `token1…` segment of the account's login link. */
  token: string;
  /** A previously issued `sid` cookie value, to skip the exchange while it's still valid. */
  sid?: string;
  /** Called whenever a new `sid` is issued, so the caller can persist it. */
  onSid?: (sid: string) => void;
  baseUrl?: string;
  userAgent?: string;
  /** Retries for network errors and 5xx responses. */
  maxRetries?: number;
  /**
   * The waits before each retry of a 429 response; its length is how many 429s in a row a request retries. A
   * request that gets through starts the next one afresh, so a long pull that keeps progressing never gives up.
   */
  rateLimitDelaysMs?: readonly number[];
  /** Called on every 429, before the wait or as the session gives up. */
  onRateLimit?: (event: RateLimitEvent) => void;
  /** The least time between the starts of two requests, so a long pull doesn't burst. Default 250 ms. */
  minIntervalMs?: number;
  /** The least time between requests for the rest of the session once 2fiat has sent a 429. Default 1500 ms. */
  rateLimitedIntervalMs?: number;
  now?: () => number;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * An authenticated connection to one 2fiat account. The API authenticates with an HttpOnly `sid` cookie,
 * which `POST auth/exchange` issues for the account token; on a 401 we exchange again and retry once.
 */
export class TwoFiatSession {
  readonly #token: string;
  readonly #onSid: ((sid: string) => void) | undefined;
  readonly #baseUrl: string;
  readonly #userAgent: string;
  readonly #maxRetries: number;
  readonly #rateLimitDelaysMs: readonly number[];
  readonly #onRateLimit: ((event: RateLimitEvent) => void) | undefined;
  #rateLimitWaitedMs = 0;
  readonly #rateLimitedIntervalMs: number;
  /** The current gap between requests: `minIntervalMs`, raised to `rateLimitedIntervalMs` by the first 429. */
  #intervalMs: number;
  readonly #now: () => number;
  #lastSentAt: number | undefined;
  readonly #fetch: typeof fetch;
  readonly #sleep: (ms: number) => Promise<void>;
  #sid: string | undefined;

  constructor(options: SessionOptions) {
    this.#token = options.token;
    this.#sid = options.sid;
    this.#onSid = options.onSid;
    this.#baseUrl = options.baseUrl ?? DEFAULT_BASE_URL;
    this.#userAgent = options.userAgent ?? DEFAULT_USER_AGENT;
    this.#maxRetries = options.maxRetries ?? 3;
    this.#rateLimitDelaysMs = options.rateLimitDelaysMs ?? DEFAULT_RATE_LIMIT_DELAYS_MS;
    this.#onRateLimit = options.onRateLimit;
    this.#intervalMs = options.minIntervalMs ?? 250;
    this.#rateLimitedIntervalMs = options.rateLimitedIntervalMs ?? 1500;
    this.#now = options.now ?? Date.now;
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  get sid(): string | undefined {
    return this.#sid;
  }

  async exchange(): Promise<string> {
    const res = await this.#send("auth/exchange", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: this.#token, nextPath: "/wallet/my-cards" }),
    });
    if (res.status === 429) throw rateLimited("auth/exchange");
    if (!res.ok) throw new TwoFiatAuthError(`token exchange failed with ${res.status}`, res.status);
    const sid = res.headers
      .getSetCookie()
      .map((c) => c.split(";")[0]?.trim() ?? "")
      .find((kv) => kv.startsWith("sid="))
      ?.slice("sid=".length);
    if (!sid) throw new TwoFiatAuthError("token exchange returned no sid cookie", res.status);
    this.#sid = sid;
    this.#onSid?.(sid);
    return sid;
  }

  /** GET a JSON endpoint, path relative to the API base (e.g. `cards`). */
  async get(path: string, query: Query = {}): Promise<unknown> {
    const url = new URL(path, this.#baseUrl);
    for (const [k, v] of Object.entries(query)) if (v !== undefined) url.searchParams.set(k, String(v));

    let reauthed = false;
    if (!this.#sid) {
      await this.exchange();
      reauthed = true;
    }
    for (;;) {
      const res = await this.#send(url, { headers: { cookie: `sid=${this.#sid}` } });
      if (res.status === 401 && !reauthed) {
        await this.exchange();
        reauthed = true;
        continue;
      }
      if (res.status === 429) throw rateLimited(`GET ${path}`);
      if (!res.ok) throw new TwoFiatError(`GET ${path} failed with ${res.status}`, res.status);
      return res.json();
    }
  }

  /**
   * Sends one request, paced. Network errors and 5xx responses are retried `maxRetries` times with a short backoff;
   * 429s are retried on their own, longer schedule, and slow every later request. The last response is returned as is.
   */
  async #send(url: string | URL, init: RequestInit): Promise<Response> {
    const target = typeof url === "string" ? new URL(url, this.#baseUrl) : url;
    const headers = { "user-agent": this.#userAgent, accept: "application/json", ...init.headers };
    let failures = 0;
    let rateLimits = 0;
    for (;;) {
      let wait: number;
      try {
        await this.#pace();
        const res = await this.#fetch(target, { ...init, headers });
        if (res.status === 429) {
          this.#intervalMs = Math.max(this.#intervalMs, this.#rateLimitedIntervalMs);
          const scheduled = this.#rateLimitDelaysMs[rateLimits];
          if (scheduled === undefined) {
            this.#onRateLimit?.({
              path: target.pathname,
              waitMs: null,
              totalWaitMs: this.#rateLimitWaitedMs,
            });
            return res;
          }
          wait = retryAfterMs(res, this.#now()) ?? scheduled;
          rateLimits++;
          this.#rateLimitWaitedMs += wait;
          this.#onRateLimit?.({ path: target.pathname, waitMs: wait, totalWaitMs: this.#rateLimitWaitedMs });
        } else {
          if (res.status < 500 || failures >= this.#maxRetries) return res;
          wait = 500 * 2 ** failures++;
        }
      } catch (err) {
        if (failures >= this.#maxRetries)
          throw new TwoFiatError(`request to ${target.pathname} failed`, undefined, { cause: err });
        wait = 500 * 2 ** failures++;
      }
      await this.#sleep(wait);
    }
  }

  /** Waits until the current interval has passed since the last request started, then marks this one as started. */
  async #pace(): Promise<void> {
    if (this.#lastSentAt !== undefined) {
      const wait = this.#lastSentAt + this.#intervalMs - this.#now();
      if (wait > 0) await this.#sleep(wait);
    }
    this.#lastSentAt = this.#now();
  }
}

const rateLimited = (what: string) =>
  new TwoFiatRateLimitError(
    `2fiat rate limited ${what} and kept doing so after every retry; try again in a few minutes`,
  );

/** A `Retry-After` header (seconds or an HTTP date) in ms, capped; undefined when absent or unreadable. */
function retryAfterMs(res: Response, now: number): number | undefined {
  const value = res.headers.get("retry-after")?.trim();
  if (!value) return undefined;
  const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now;
  return Number.isNaN(ms) ? undefined : Math.min(Math.max(ms, 0), MAX_RETRY_AFTER_MS);
}
