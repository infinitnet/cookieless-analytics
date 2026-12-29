/** Shared report types and SQL building blocks. */
import type { Annotation as StoredAnnotation, AnnotationView } from "../../annotations/scope.js";
import { addDays, dayInZone } from "../../core/time.js";
import type { Db } from "../../db/adapter.js";
import { LINK_EVENTS } from "../../contract.js";
import { dayInt, docCount, visitDayKey } from "../../db/dialect.js";
import { MAX_COMPOUND_TERMS } from "../../db/compound.js";
import type { Param } from "../../db/sql.js";
import type { Settings } from "../../settings.js";
import { andFrags, type CompiledSearch, type CompiledTraffic, entriesOf, entryCols, type Frag, inList, TRUE } from "../compile.js";

export { entryCols, entriesOf };
import type { Filter, FunnelMode, FunnelStep, Goal, Query } from "../filters.js";

/** A normalized, matching annotation; the series reports embed these. */
export type Annotation = Pick<AnnotationView, "ts" | "kind" | "text"> & Partial<AnnotationView>;

export interface FunnelDef {
	name: string;
	steps: FunnelStep[];
	/** Absent: sequential. */
	mode?: FunnelMode | undefined;
}

/** Everything a report needs besides the query; built once per request by the route. */
export interface ReportCtx {
	db: Db;
	site: string;
	settings: Pick<Settings, "siteTimezone" | "engagedThresholdSeconds" | "realtimeWindowMinutes"> &
		Partial<Pick<Settings, "capacityProfile" | "longClickSeconds" | "badExperienceSeconds" | "satisfactionMinMeasured" | "searchMinImpressions" | "searchOverlapMinShare" | "searchBrandTerms">>;
	/** Epoch seconds. */
	now: number;
	goals: readonly Goal[];
	funnels: Readonly<Record<string, FunnelDef>>;
	annotations: readonly Annotation[];
	/** The site's `defaultCurrency`: revenue reports and `revenue` filters without a currency use it. */
	defaultCurrency?: string;
	/** Routable collections of the CMS for `collections`; null on a client site, which has none. */
	collections?: ReadonlyArray<{ slug: string; urlPattern: string | null }> | null;
	/** Site search parameter names of the site for `site_search`; empty is off. */
	siteSearchParams?: readonly string[];
	/** A shared page or an email: `site_search` omits terms of fewer than two sessions. */
	publicSurface?: boolean;
	/** First day of the raw window; traffic ranges starting earlier read the summaries. Absent: raw only. */
	rawFrom?: string;
	/** Last day whose summary rows are stored (the rollup watermark); later days are computed in memory. Absent: the last closed day. */
	summaryThrough?: string;
	/** Set by a summary answer: filtered dimensions whose rows in the range hold an `(other)` key (notice `summary_other:<dim>`). */
	folded?: Set<string>;
	/** Bing queries of one page key on demand (`search_page_queries`); absent when Bing is not connected or mapped. */
	bingPageQueries?: (page: string) => Promise<ReadonlyArray<{ query: string; day: string; clicks: number; impressions: number; pos_sum: number }>>;
	/** Bing pages of one query on demand (`search_cannibalization_query`); page keys already normalized. */
	bingQueryPages?: (query: string) => Promise<ReadonlyArray<{ page: string; day: string; clicks: number; impressions: number; pos_sum: number }>>;
	/** Search days that a backfill has not stored, read when a Search comparison needs them; absent: none. */
	searchHoles?: () => Promise<SearchHole[]>;
	/** Annotation lookups of the `impact` report; set by the route for that report only. */
	annotationStore?: AnnotationStore;
	/** Goal names by record id (`annotation_impacts`: a goal target names its goal by id). */
	goalNames?: ReadonlyMap<string, string>;
	/** The dispatcher itself, so `impact` runs its target report through the one compare path. */
	/** `sites_summary`: the sites to list, resolved by the route from the registry and the key's sites. */
	sites?: readonly string[];
	/** `sites_summary` with site routing: each site's database, a key equal for sites that share one, and its watermark. Absent: `db` holds every site. */
	sitesDb?: SitesDb;
	dispatch?: (req: { report: string; query: Query; params?: ReportParams; limit?: number; lean?: boolean }) => Promise<{ data: ReportData; notices: string[] }>;
}

/** `rawFrom`: first day of that database's detailed window. */
export type SitesDb = (site: string) => Promise<{ key: string; db: Db; summaryThrough?: string | undefined; rawFrom?: string | undefined }>;

/** Normalized annotations of the site for `impact`. */
export interface AnnotationStore {
	/** One annotation by id, or the newest (optionally of one kind) for `"latest"`. */
	resolve(ref: string, kind?: string): Promise<StoredAnnotation | null>;
	/** Every annotation with its local day in `[from, to]`. */
	inRange(from: string, to: string): Promise<StoredAnnotation[]>;
}

/** Report-specific parameters (validated in `index.ts`). */
export interface ReportParams {
	withSearch?: boolean;
	withRevenue?: boolean;
	currency?: string;
	field?: "utm_source" | "utm_medium" | "utm_campaign" | "utm_term" | "utm_content";
	event?: string;
	funnel?: string;
	steps?: FunnelStep[];
	/** Mode of ad hoc `steps`; a stored funnel uses its own. */
	mode?: FunnelMode;
	source?: "all" | "google" | "bing";
	page?: string;
	dim?: string;
	prop?: string;
	prefix?: string;
	scope?: "traffic" | "search" | "none" | "annotation";
	direction?: "up" | "down";
	metric?: string;
	minImpressions?: number;
	minShare?: number;
	includeBrand?: boolean;
	list?: "matrix" | "up" | "down" | "new" | "lost";
	query?: string;
	annotation?: string;
	kind?: "manual" | "publish" | "update" | "release";
	at?: string;
	window?: number;
	report?: string;
	key?: string;
	goal?: string;
	path?: string;
	context?: boolean;
	scopeKind?: "site" | "host" | "path" | "query";
	q?: string;
	entry?: string;
	by?: string;
	slug?: string;
	rank?: "best" | "worst";
}

/** One run of a report over one range (the dispatcher runs it again for the compare range). */
export interface RunInput {
	from: string;
	to: string;
	filters: readonly Filter[];
	granularity: "auto" | "hour" | "day" | "week";
	params: ReportParams;
	limit: number;
	offset: number;
	/** Present for traffic reports. */
	traffic?: CompiledTraffic;
	/** Present for search reports. */
	search?: CompiledSearch;
	/** True for the compare run (realtime is skipped there). */
	isCompare: boolean;
	/** Answered from the summaries (set by the dispatcher's routing rule). */
	summary?: boolean;
	/** Compare run of a range that includes today: epoch seconds its last day is cut at (`comparePeriod`). */
	until?: number;
	/** With `until`: the filters of the visits without the cut (`traffic.session` holds it), for order rows, which are cut by their own time. */
	visits?: Frag;
	/** Set by a reader that could not apply `until`: the last day counts whole (notice `compare_full_day`). */
	fullDay?: boolean;
	/** Compare run: the last comparable Search day (`searchPeriod`); absent: `to`. */
	searchEnd?: SearchEnd;
	/** Compare run: the row keys of the current answer; per key work for any other row is wasted. */
	only?: ReadonlySet<string>;
	/** An impact measurement reads only the figures: no realtime count and no first-run lookup (D1 query budget). */
	lean?: boolean;
}

/** Days of a Search source that an unfinished or canceled backfill has not reached. */
export interface SearchHole {
	source: string;
	from: string;
	to: string;
}

/** Newest comparable Search day, and the sources that end earlier (`to` null: no comparable day). */
export interface SearchEnd {
	to: string;
	trims: ReadonlyArray<{ source: string; to: string | null }>;
}

export type Metrics = Record<string, number | null>;
export interface Row extends Record<string, unknown> {
	key: string;
}
export interface Point extends Record<string, unknown> {
	t: string;
}

export interface ReportData {
	/** Figures of the whole range; Search Satisfaction adds the flag `low_sample`. */
	totals?: Record<string, number | boolean | null>;
	rows?: Row[];
	series?: Point[];
	/** More rows exist beyond `limit`. */
	truncated?: boolean;
	/** Set on a compare run: `rows` leaves out rows by a rule of this period (a floor, a cap per group), so a key it lacks may have figures. */
	partial?: boolean;
	notices?: string[];
	[extra: string]: unknown;
}

export const num = (v: unknown): number => {
	const n = typeof v === "number" ? v : typeof v === "bigint" ? Number(v) : typeof v === "string" ? Number(v) : 0;
	return Number.isFinite(n) ? n : 0;
};
export const ratio = (a: number, b: number): number | null => (b > 0 ? a / b : null);
export const round = (v: number | null, digits = 4): number | null => (v === null ? null : Math.round(v * 10 ** digits) / 10 ** digits);

/** Session duration: wall clock between first and last pageview, or the visible time when longer. */
export const DURATION_MS = "CASE WHEN (s.last_seen - s.started) * 1000 > s.visible_ms THEN (s.last_seen - s.started) * 1000 ELSE s.visible_ms END";

/**
 * Day semantics. A fact belongs to the day of the row that stores it: page views and events are entries of
 * the visit document and count on the day the visit started (`ca_sessions.day`), also when the visit runs
 * past midnight; orders and server-reported events (`ca_events`) and error pages (`ca_srv`) count on their
 * own day. Every range is therefore a key range of one table: `(site, day, ...)`. An hour chart of orders
 * uses the order's own time. Totals over a range only differ at its ends (docs/limits.md).
 */
export const visitDays = (site: string, from: string, to: string): Frag => ({ sql: "s.site = ? AND s.day BETWEEN ? AND ?", params: [site, visitDayKey(from), visitDayKey(to)] });

/**
 * Visits active in the realtime window: a visit lasts at most a day, so it started today or yesterday (two
 * key ranges, never a scan of older days).
 */
export function liveVisits(rc: Pick<ReportCtx, "site" | "now" | "settings">): Frag {
	const today = dayInZone(rc.now, rc.settings.siteTimezone);
	return {
		sql: "s.site = ? AND s.day IN (?, ?) AND s.last_seen > ? AND s.pageviews > 0",
		params: [rc.site, visitDayKey(today), visitDayKey(addDays(today, -1)), rc.now - rc.settings.realtimeWindowMinutes * 60],
	};
}

/**
 * Engaged sessions over `ca_sessions s`: active time at or above the threshold (its one parameter, in ms), two
 * or more pageviews, or any event. A bounce is a session that is not engaged (the GA4 meaning). The bounce rate is
 * derived from the engaged rate on read (`bounceRate`), so summary rows written under the older bounce rule and
 * satellites on an older version read the same way.
 */
export const ENGAGED_SQL = "SUM(CASE WHEN s.engaged_ms >= ? OR s.pageviews > 1 OR s.events > 0 THEN 1 ELSE 0 END) AS engaged";

/** Base predicate: sessions of the site in range with at least one pageview, plus filters. */
export function sessionWhere(site: string, from: string, to: string, filters: Frag): Frag {
	return andFrags([visitDays(site, from, to), { sql: "s.pageviews > 0", params: [] }, filters]);
}

/** An epoch second as an SQL integer literal: statements repeat it, and a literal keeps the parameter order as it is. */
const instant = (ts: number): string => String(Math.trunc(ts));

/** Visits that started by `until`. */
export const startedBy = (until: number): string => `s.started <= ${instant(until)}`;

/** The cut of page view and event entries (alias `h`) of a compare run, by their own time. */
export const entryCut = (rc: Pick<ReportCtx, "db">, input: RunInput): Frag => (input.until === undefined ? TRUE : { sql: `${entryCols(rc.db.dialect).ts} <= ${instant(input.until)}`, params: [] });

/**
 * Cut the detailed rows of a compare run at `input.until`: visits by their start, page view and event entries by their
 * own time. A visit that runs across the cut keeps its duration and its engagement (bounce rate, Search Satisfaction).
 */
export function cutTraffic(rc: Pick<ReportCtx, "db">, input: RunInput): void {
	if (input.until === undefined || !input.traffic) return;
	const t = input.traffic;
	const entry = entryCut(rc, input);
	input.visits = t.session;
	input.traffic = { ...t, session: andFrags([t.session, { sql: startedBy(input.until), params: [] }]), pv: andFrags([t.pv, entry]), ev: andFrags([t.ev, entry]) };
}

/** Page views or events of the visit `s`; with `until`, a visit that runs across it counts its entries up to then. */
export function entryCount(dialect: Db["dialect"], kind: "pageviews" | "events", until: number | undefined): string {
	if (until === undefined) return `s.${kind}`;
	const x = entryCols(dialect, "x");
	const own = kind === "pageviews" ? x.pv : `${x.ev} AND ${x.name} <> '${LINK_EVENTS.view}'`;
	return `CASE WHEN s.last_seen > ${instant(until)} THEN (SELECT COUNT(*) FROM ${entriesOf(dialect, "x")} WHERE ${own} AND ${x.ts} <= ${instant(until)}) ELSE s.${kind} END`;
}

/** The exit page of the visit `s`; with `until`, the page a visit that runs across it was on then. */
export function exitPath(dialect: Db["dialect"], until: number | undefined): string {
	if (until === undefined) return "s.exit_path";
	const x = entryCols(dialect, "x");
	return `CASE WHEN s.last_seen > ${instant(until)} THEN COALESCE((SELECT ${x.path} FROM ${entriesOf(dialect, "x")} WHERE ${x.pv} AND ${x.ts} <= ${instant(until)} ORDER BY ${x.at} DESC, ${x.id} DESC LIMIT 1), s.entry_path) ELSE s.exit_path END`;
}

/** The visit filters for rows of `ca_events`, without the cut of `cutTraffic`. */
export const orderVisits = (input: RunInput): Frag => input.visits ?? input.traffic?.session ?? TRUE;
/** The cut of `ca_events h` rows, by their own time. */
export const orderCut = (input: RunInput): Frag => (input.until === undefined || input.summary ? TRUE : { sql: `h.ts <= ${instant(input.until)}`, params: [] });

/**
 * Passive entries (link impressions, `isPassiveEvent`) of the visit document `s.hits`: stored entries that `events`
 * does not count. The write guard and the storage estimate add them (`src/query/storage.ts`).
 */
export const passiveEntries = (dialect: Db["dialect"], column = "s.hits"): string => docCount(dialect, column, "n", LINK_EVENTS.view);

/**
 * Session metrics per key and day, summed per key in the outer query. Visitors are distinct `vkey`
 * per day, summed. `keyExpr` null gives one totals row. With `passive`, also `passive`: the passive entries of the sessions.
 */
export function sessionAggSql(rc: ReportCtx, input: RunInput, keyExpr: string | null, extra: Frag = TRUE, passive = false): Frag {
	const where = andFrags([sessionWhere(rc.site, input.from, input.to, input.traffic?.session ?? TRUE), extra]);
	const k = keyExpr ? `${keyExpr} AS key, ` : "";
	const g = keyExpr ? `${keyExpr}, ` : "";
	const inner = `SELECT ${k}s.day AS day, COUNT(*) AS sessions, SUM(${entryCount(rc.db.dialect, "pageviews", input.until)}) AS pageviews, COUNT(DISTINCT s.vkey) AS visitors, SUM(${entryCount(rc.db.dialect, "events", input.until)}) AS events,
${ENGAGED_SQL},
SUM(${DURATION_MS}) AS duration_ms${passive ? `, SUM(${passiveEntries(rc.db.dialect)}) AS passive` : ""}
FROM ca_sessions s WHERE ${where.sql} GROUP BY ${g}s.day`;
	const sums = `SUM(t.sessions) AS sessions, SUM(t.events) AS events, SUM(t.pageviews) AS pageviews, SUM(t.visitors) AS visitors, SUM(t.sessions) - SUM(t.engaged) AS bounces, SUM(t.engaged) AS engaged, SUM(t.duration_ms) AS duration_ms${passive ? ", SUM(t.passive) AS passive" : ""}`;
	return {
		sql: keyExpr ? `SELECT t.key AS key, ${sums} FROM (${inner}) t GROUP BY t.key` : `SELECT ${sums} FROM (${inner}) t`,
		params: [rc.settings.engagedThresholdSeconds * 1000, ...where.params],
	};
}

/** Bounce rate from the rounded engaged rate, so the two rounded rates always sum to 1. */
export const bounceRate = (engagedRate: number | null): number | null => (engagedRate === null ? null : round(1 - engagedRate));

/** Derived session metrics from raw sums. */
export function sessionMetrics(r: Record<string, unknown>): Metrics {
	const sessions = num(r.sessions);
	const pageviews = num(r.pageviews);
	const engaged_rate = round(ratio(num(r.engaged), sessions));
	return {
		visitors: num(r.visitors),
		sessions,
		pageviews,
		views_per_session: round(ratio(pageviews, sessions)),
		bounce_rate: bounceRate(engaged_rate),
		engaged_rate,
		avg_duration: round(ratio(num(r.duration_ms) / 1000, sessions), 1),
	};
}

/** Breakdown of filtered sessions by a session column expression. */
export async function sessionBreakdown(rc: ReportCtx, input: RunInput, keyExpr: string, extra: Frag = TRUE): Promise<ReportData> {
	const q = sessionAggSql(rc, input, keyExpr, extra);
	const rows = await rc.db.all(`${q.sql} ORDER BY sessions DESC, key LIMIT ? OFFSET ?`, [...q.params, input.limit + 1, input.offset]);
	return {
		rows: rows.slice(0, input.limit).map((r) => ({ key: String(r.key), ...sessionMetrics(r) })),
		truncated: rows.length > input.limit,
	};
}

/** Filtered session totals (also the denominator of goal and event rates). */
export async function sessionTotals(rc: ReportCtx, input: RunInput): Promise<Metrics> {
	const q = sessionAggSql(rc, input, null);
	const [r] = await rc.db.all(q.sql, q.params);
	return sessionMetrics(r ?? {});
}

/**
 * Page view or event entries of the filtered sessions in range: `FROM ca_sessions s, json_each(s.hits) h`, one
 * key range of `ca_sessions`. Entry fields are expressions, see `entryCols` (`h.path` becomes `entryCols(d).path`).
 */
export function hitJoin(rc: ReportCtx, input: RunInput, kind: "pv" | "ev", extra: Frag = TRUE): Frag {
	const own = kind === "pv" ? input.traffic?.pv : input.traffic?.ev;
	const where = andFrags([sessionWhere(rc.site, input.from, input.to, input.traffic?.session ?? TRUE), { sql: entryCols(rc.db.dialect)[kind], params: [] }, own ?? TRUE, extra]);
	return { sql: `FROM ca_sessions s CROSS JOIN ${entriesOf(rc.db.dialect)} WHERE ${where.sql}`, params: where.params };
}

/**
 * Orders of the range with their visit: `ca_events h` (one row per order, whatever its origin) by
 * the order's own day, LEFT JOIN the visit by its key `(site, sday, sid)`, so an order without a visit (or
 * with a visit of no pageview) stays in the totals as `(not set)`; under a session filter only orders of a
 * counted visit remain. The column names of `h` are those the reports used before (`path`, `name`, `props`,
 * `val`, `cur`, `sid`, `ts`); `h.day` is yyyymmdd.
 */
export function revenueWhere(site: string, from: string, to: string, session: Frag, extra: Frag = TRUE): Frag {
	const where = andFrags([
		{ sql: "h.site = ? AND h.day BETWEEN ? AND ? AND h.val IS NOT NULL", params: [site, dayInt(from), dayInt(to)] },
		session.sql === TRUE.sql ? TRUE : andFrags([{ sql: "s.pageviews > 0", params: [] }, session]),
		extra,
	]);
	return { sql: `FROM ca_events h LEFT JOIN ca_sessions s ON s.site = h.site AND s.day = h.sday AND s.sid = h.sid WHERE ${where.sql}`, params: where.params };
}

/** `revenueWhere` of a run: its range, its visit filters and, on a compare run, its cut. */
export const revenueRows = (rc: Pick<ReportCtx, "site">, input: RunInput, extra: Frag = TRUE): Frag =>
	revenueWhere(rc.site, input.from, input.to, orderVisits(input), input.until === undefined ? extra : andFrags([orderCut(input), extra]));

/**
 * Goals per goal statement (`UNION ALL`), in the closed-day writer and the detailed Goals report: D1's limit of terms
 * in one compound SELECT. The statements are built by `unionAllChunked` (`db/compound.ts`), which also keeps each within
 * the bound parameter limit.
 */
export const GOALS_PER_STATEMENT = MAX_COMPOUND_TERMS;

/**
 * Order sums over `ca_events h`: a refund is a row with a negative `val` (agent events, docs/revenue.md), so
 * orders, gross revenue and paying sessions count rows with `val >= 0` only and `refunds` is the refunded amount.
 * Paying sessions are counted by the visit key, visit day plus sid, like every other session count.
 */
export const ORDER_SUMS =
	"SUM(CASE WHEN h.val >= 0 THEN 1 ELSE 0 END) AS orders, SUM(CASE WHEN h.val >= 0 THEN h.val ELSE 0 END) AS revenue, SUM(CASE WHEN h.val < 0 THEN -h.val ELSE 0 END) AS refunds, COUNT(DISTINCT CASE WHEN h.val >= 0 THEN h.sday || '|' || h.sid END) AS sessions";
/** The `ca_revenue_daily` dim of the refund rows of `dim`: `revenue` holds the refunded amount, `orders` and `sessions` 0. */
export const refundDim = (dim: string) => `refund.${dim}`;

/** Last Search day of a run: a compare run reads as many days as the sources delivered for the current range (`searchPeriod`). */
export const searchTo = (input: RunInput): string => input.searchEnd?.to ?? input.to;
/** The sources of `ca_search_daily d` that end before `searchTo` on a compare run. */
export const searchTrims = (input: RunInput): Frag =>
	andFrags((input.searchEnd?.trims ?? []).map((t): Frag => (t.to === null ? { sql: "d.source <> ?", params: [t.source] } : { sql: "NOT (d.source = ? AND d.day > ?)", params: [t.source, t.to] })));

/** `col IN (...)` over the keys of the current page of rows: one JSON parameter, so 10 000 export keys still fit. */
export const keysIn = (rc: ReportCtx, col: string, keys: readonly string[]): Frag => inList(rc.db.dialect, col, keys, false, Number.MAX_SAFE_INTEGER);

/** Annotations whose local day lies in the range. */
export function annotationsIn(rc: ReportCtx, from: string, to: string): Annotation[] {
	return rc.annotations
		.filter((a) => {
			const d = dayInZone(a.ts, rc.settings.siteTimezone);
			return d >= from && d <= to;
		})
		.sort((a, b) => a.ts - b.ts);
}

export type { Param };
