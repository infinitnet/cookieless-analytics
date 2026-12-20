/** Search data sources: the provider contract shared by Google and Bing. */
import type { KvLike } from "../core/crypto.js";
import type { Settings } from "../settings.js";

export const SOURCE_IDS = ["google", "bing"] as const;
export type SourceId = (typeof SOURCE_IDS)[number];

/** One `ca_search_daily` row without `site`, `source`, `day` and `provisional` (the store adds them). */
export interface SearchRow {
	page_key: string;
	query: string;
	country: string;
	device: string;
	clicks: number;
	impressions: number;
	pos_sum: number;
}

/** Outbound HTTP through the host (`ctx.http`): the declared `allowedHosts` is the contract. */
export interface Http {
	fetch(url: string, init?: RequestInit): Promise<Response>;
}

/**
 * One tick's request budget. A Worker invocation has two per-invocation limits the sync spends from: the
 * subrequest limit, which counts every outbound fetch (one provider call is `FETCH_SUBREQUESTS` of them: the
 * host's two DNS lookups plus the call), and D1's queries per invocation, which counts every database statement
 * and plugin storage call (storage lives in D1). The tick meters both (`countFetch()` and `count()`, done by the
 * wrappers of `runSearchTick`), each against `syncSubrequestBudget`, plus a 40 s clock. `spend()` checks room
 * for one provider call and counts it as a call; `need(n)` checks room for `n` more statements or storage calls
 * (a window's writes before they start), `needSubrequests(n)` for `n` more subrequests. All throw
 * `BudgetExhausted` instead of passing the limit.
 */
export interface Budget {
	spend(): void;
	need(n: number): void;
	needSubrequests(n: number): void;
	/** Counts `n` statements or storage calls. */
	count(n?: number): void;
	/** Counts one provider fetch at its subrequest cost. */
	countFetch(): void;
	/** Provider API calls made. */
	readonly calls: number;
	/** Statements and storage calls metered. */
	readonly used: number;
	/** Subrequests of the fetches metered. */
	readonly subrequests: number;
	/** Statements and storage calls still allowed before the end-of-tick reserve. */
	readonly left: number;
	/** Subrequests still allowed. */
	readonly subrequestsLeft: number;
	readonly limit: number;
}
export class BudgetExhausted extends Error {}

/** Provider error with the HTTP status; 401 and 403 are never retried, 429 and 503 back off to the next tick. */
export class SourceError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
	}
}

/** A provider that refuses this caller for now (Bing `ThrottleIP`, `ThrottleUser`, `ThrottleHost`): not a failure of the connection. */
export class ThrottledError extends SourceError {
	constructor(
		readonly code: string,
		message: string,
	) {
		super(429, message);
	}
}

export interface SourceCtx {
	http: Http;
	kv: KvLike;
	settings: Settings;
	budget: Budget;
	/** Waits before an in-tick retry; tests pass a no-op. Defaults to a timer. */
	sleep?(ms: number): Promise<void>;
	/** Milliseconds; defaults to the clock. */
	now?(): number;
}

/** What one site maps to at one provider, plus the page key normalizer of that site. */
export interface SiteTarget {
	site: string;
	/** `gscProperty` or `bingSiteUrl` of the site. */
	property: string;
	pageKey(url: string): string | null;
}

export interface SearchSource {
	id: SourceId;
	/** Credentials are present (the site mapping is checked separately). */
	configured(settings: Settings): boolean;
	/** One cheap authenticated call; resolves or throws `SourceError`. */
	test(ctx: SourceCtx, target: SiteTarget): Promise<unknown>;
	/** Every grain of one provider day, page keys normalized, rows of other hosts dropped. */
	fetchDay(ctx: SourceCtx, target: SiteTarget, day: string): Promise<SearchRow[]>;
	/**
	 * Providers with a date range (Google): every day from `from` to `to` in one pull per grain, keyed by
	 * day (each day of the range present, empty when the provider had nothing). `largest` is the row count
	 * of the biggest grain, which sizes the next window.
	 */
	fetchRange?(ctx: SourceCtx, target: SiteTarget, from: string, to: string): Promise<{ days: Map<string, SearchRow[]>; largest: number }>;
	/** Providers without a date range (Bing): every returned day in one pull; the sync stores each of them. */
	fetchWindow?(ctx: SourceCtx, target: SiteTarget): Promise<Map<string, SearchRow[]>>;
	/** Provider calls of one `fetchWindow` pull without retries, a sign-in included, so a tick starts it only with room for all of them. */
	windowCalls?(settings: Settings): number;
	/** Sign-in requests the next pull makes first (0 with a cached token), so a tick plans room for them. */
	signInCalls?(settings: Settings, now: number): Promise<number>;
}

/** Mapping field of each provider in settings and in a client site record. */
export const MAPPING_FIELD = { google: "gscProperty", bing: "bingSiteUrl" } as const satisfies Record<SourceId, keyof Settings>;
