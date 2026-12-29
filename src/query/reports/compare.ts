/**
 * The comparison period of a report: how much of the earlier range is comparable with the current one, and the merge
 * of the two answers.
 *
 * Today is not over: when the range includes today, the comparison ends on today's counterpart day at the same local
 * clock time. Search data arrives days late: each source is compared over as many days as it delivered for the
 * current range. A range that starts on or before the first stored day has no complete earlier period: no change.
 */
import { addDays, clockText, dayInZone, daysBetween, type DayRange, previousPeriod, samePeriodLastYear, sameClockOn } from "../../core/time.js";
import { isoDay } from "../../db/dialect.js";
import type { Dialect } from "../../db/adapter.js";
import { OTHER } from "../rollup.js";
import type { Point, ReportCtx, ReportData, Row, SearchEnd, SearchHole } from "./base.js";

/** Rows the comparison side reads, so a row that ranked lower then still finds its earlier figures. */
export const COMPARE_ROWS = 1000;

/** The range a result was compared with; `until` (`HH:MM`, site time): its last day counts up to this time only. */
export interface CompareRange extends DayRange {
	until?: string;
}

export interface ComparePeriod {
	/** The comparable days. */
	range: DayRange;
	/** Whole days of the same length as the current range (charts draw these). */
	full: DayRange;
	/** Epoch seconds the last day of `range` is cut at, and the same as a local clock time. Absent: whole days. */
	until?: number;
	clock?: string;
}

/** The comparison period of `r`; a range that includes today is cut at the same local clock time. */
export function comparePeriod(r: DayRange, compare: "previous" | "year", now: number, tz: string): ComparePeriod {
	const shift = (x: DayRange): DayRange => {
		if (compare === "year") return samePeriodLastYear(x);
		const days = daysBetween(r.from, r.to);
		return { from: addDays(x.from, -days), to: addDays(x.to, -days) };
	};
	const full = compare === "year" ? samePeriodLastYear(r) : previousPeriod(r);
	const today = dayInZone(now, tz);
	if (today < r.from || today > r.to) return { range: full, full };
	const to = shift({ from: today, to: today }).to;
	return { range: { from: full.from, to }, full, until: sameClockOn(to, now, tz), clock: clockText(now, tz) };
}

// ── first stored day, Search coverage ────────────────────────────────────────

const TTL_MS = 60_000;
const MAX_CACHED = 100;
const bounds = new Map<string, { at: number; value: Promise<unknown> }>();

export function clearCompareBounds(): void {
	bounds.clear();
}

/** One lookup per key and minute in this isolate: the tiles of a dashboard share it. */
function cached<T>(key: string, load: () => Promise<T>): Promise<T> {
	const now = Date.now();
	const hit = bounds.get(key);
	if (hit && now - hit.at < TTL_MS) return hit.value as Promise<T>;
	const value = load();
	bounds.delete(key);
	if (bounds.size >= MAX_CACHED) bounds.delete(bounds.keys().next().value as string);
	bounds.set(key, { at: now, value });
	value.catch(() => bounds.get(key)?.value === value && bounds.delete(key));
	return value;
}

const earliest = (r: Record<string, unknown> | undefined): string | null =>
	[r?.a, r?.b]
		.filter((d) => d != null)
		.map(isoDay)
		.sort()[0] ?? null;

/** First day with stored visits, detailed or summarized; null without any. One statement, one row per table. */
export const firstDay = (rc: Pick<ReportCtx, "db" | "site">): Promise<string | null> =>
	cached(JSON.stringify(["first", rc.site]), async () => {
		const rows = await rc.db.all(
			"SELECT (SELECT MIN(day) FROM ca_sessions WHERE site = ?) AS a, (SELECT MIN(day) FROM ca_rollup WHERE site = ? AND dim = 'all' AND seg = '') AS b",
			[rc.site, rc.site],
		);
		return earliest(rows[0]);
	});

const siteList = (d: Dialect) => (d === "postgres" ? "jsonb_array_elements_text(CAST(? AS jsonb)) AS v(value)" : "json_each(?) AS v");

/** `firstDay` of several sites of one database, in one statement. */
export async function firstDays(rc: Pick<ReportCtx, "db">, sites: readonly string[]): Promise<Map<string, string>> {
	const rows = await rc.db.all(
		`SELECT v.value AS site, (SELECT MIN(s.day) FROM ca_sessions s WHERE s.site = v.value) AS a, (SELECT MIN(r.day) FROM ca_rollup r WHERE r.site = v.value AND r.dim = 'all' AND r.seg = '') AS b FROM ${siteList(rc.db.dialect)}`,
		[JSON.stringify(sites)],
	);
	const out = new Map<string, string>();
	for (const r of rows) {
		const d = earliest(r);
		if (d) out.set(String(r.site), d);
	}
	return out;
}

const SOURCES = ["google", "bing"] as const;
type Coverage = Array<{ source: string; first: string; last: string }>;

/** First and newest stored day per Search source: one statement of four key lookups. */
const searchCoverage = (rc: Pick<ReportCtx, "db" | "site">): Promise<Coverage> =>
	cached(JSON.stringify(["search", rc.site]), async () => {
		const cols = SOURCES.flatMap((s) => ["MIN", "MAX"].map((f) => `(SELECT ${f}(day) FROM ca_search_daily WHERE site = ? AND source = '${s}') AS ${s}_${f.toLowerCase()}`));
		const [r] = await rc.db.all(`SELECT ${cols.join(", ")}`, cols.map(() => rc.site));
		return SOURCES.flatMap((source) => (r?.[`${source}_min`] == null ? [] : [{ source, first: isoDay(r[`${source}_min`]), last: isoDay(r[`${source}_max`]) }]));
	});

/**
 * Search days a backfill has not stored (`searchHoles`), up to the first stored day after them: the daily pull keeps the
 * newest days while a backfill walks up from the oldest. One key lookup per range that is not stored, none otherwise. A gap
 * check over the rows alone would take days without an impression for missing ones.
 */
const searchGaps = (rc: Pick<ReportCtx, "db" | "site" | "searchHoles">): Promise<SearchHole[]> =>
	cached(JSON.stringify(["gaps", rc.site]), async () => {
		const out: SearchHole[] = [];
		for (const h of (await rc.searchHoles?.()) ?? []) {
			const [r] = await rc.db.all("SELECT MIN(day) AS day FROM ca_search_daily WHERE site = ? AND source = ? AND day >= ?", [rc.site, h.source, h.from]);
			const stored = r?.day == null ? null : isoDay(r.day);
			const to = stored && stored <= h.to ? addDays(stored, -1) : h.to;
			if (h.from <= to) out.push({ ...h, to });
		}
		return out;
	});

const ofSource = <T extends { source: string }>(list: readonly T[], source: string | undefined): T[] => list.filter((c) => !source || source === "all" || c.source === source);

/** Whether an unfinished backfill leaves days of one of `ranges` out. */
export async function searchDaysMissing(rc: Pick<ReportCtx, "db" | "site" | "searchHoles">, ranges: readonly DayRange[], source: string | undefined): Promise<boolean> {
	return ofSource(await searchGaps(rc), source).some((g) => ranges.some((r) => g.from <= r.to && g.to >= r.from));
}

/**
 * The comparable Search days of `full` for the current range `r`: per source as many days as it delivered for `r`,
 * counted from the start, so weekdays keep their place. `reason` when nothing is comparable.
 */
export async function searchPeriod(rc: Pick<ReportCtx, "db" | "site" | "searchHoles">, r: DayRange, full: DayRange, compare: "previous" | "year", source: string | undefined): Promise<{ end: SearchEnd } | { reason: string }> {
	const all = ofSource(await searchCoverage(rc), source);
	const ends = new Map<string, string>();
	for (const c of all) {
		const last = c.last < r.to ? c.last : r.to;
		// Nothing delivered for the current range: the source has no comparable day.
		if (last < r.from) continue;
		const to = compare === "year" ? samePeriodLastYear({ from: last, to: last }).to : addDays(full.from, daysBetween(r.from, last) - 1);
		if (await searchDaysMissing(rc, [{ from: r.from, to: last }, { from: full.from, to }], c.source)) return { reason: "search_loading" };
		if (c.first >= full.from) return { reason: `search_start:${c.first}` };
		ends.set(c.source, to);
	}
	const to = [...ends.values()].sort().at(-1);
	if (!to) return { reason: "not_delivered" };
	return { end: { to, trims: all.filter((c) => ends.get(c.source) !== to).map((c) => ({ source: c.source, to: ends.get(c.source) ?? null })) } };
}

// ── merge ────────────────────────────────────────────────────────────────────

const DELTA_SKIP = new Set(["key"]);

/** Relative change, null when the previous value is 0 or missing. */
export function delta(cur: unknown, prev: unknown): number | null {
	if (typeof cur !== "number" || typeof prev !== "number" || prev === 0) return null;
	return Math.round(((cur - prev) / prev) * 10_000) / 10_000;
}

function deltas(cur: Record<string, unknown>, prev: Record<string, unknown> | undefined): Record<string, number | null> {
	const out: Record<string, number | null> = {};
	for (const [k, v] of Object.entries(cur)) if (typeof v === "number" && !DELTA_SKIP.has(k)) out[k] = prev ? delta(v, prev[k]) : null;
	return out;
}

const rowId = (r: Row) => (r.ref === undefined ? r.key : `${r.key}\u0000${String(r.ref)}`);

/** Notices of a list that leaves rows out without saying so in `truncated`. */
const PARTIAL_LISTS: ReadonlySet<string> = new Set(["top_paths_per_day", "site_search_capped"]);

/** Whether `d.rows` holds every row of its range: then a key it lacks had no figures at all. */
export function completeRows(d: ReportData): boolean {
	if (d.truncated !== false || d.partial || d.hidden_sessions || d.hidden_terms) return false;
	return !d.rows?.some((r) => r.key === OTHER) && !d.notices?.some((n) => PARTIAL_LISTS.has(n));
}

/**
 * Attach compare values: totals get `compareTotals` and `delta`, rows get `previous` and `delta`, series get
 * `compareSeries`. `compareComplete`: the comparison list was read whole, so a row with `previous` null is new; false
 * when it was cut, and such a row may have ranked below the rows read.
 */
export function mergeCompare(cur: ReportData, prev: ReportData): ReportData {
	const out: ReportData = { ...cur };
	if (cur.totals) {
		out.compareTotals = prev.totals ?? null;
		out.delta = deltas(cur.totals, prev.totals);
	} else if (prev.totals) out.compareTotals = prev.totals;
	if (cur.rows) {
		const byKey = new Map((prev.rows ?? []).map((r) => [rowId(r), r]));
		out.rows = cur.rows.map((r) => {
			const p = byKey.get(rowId(r));
			const { key: _k, ...prevMetrics } = p ?? { key: "" };
			return { ...r, previous: p ? prevMetrics : null, delta: deltas(r, p) };
		});
		out.compareComplete = completeRows(prev);
	}
	if (cur.series) out.compareSeries = (prev.series ?? []) as Point[];
	return out;
}

/** A merged answer without its comparison. */
export function withoutCompare(d: ReportData): ReportData {
	const { compareTotals: _t, delta: _d, compareSeries: _s, compareComplete: _c, ...out } = d;
	if (out.rows) out.rows = out.rows.map(({ previous: _p, delta: _r, ...r }) => r as Row);
	return out;
}
