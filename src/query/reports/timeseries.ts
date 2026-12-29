import { addDays, daysBetween, eachDay } from "../../core/time.js";
import { isoDay } from "../../db/dialect.js";
import { TRUE } from "../compile.js";
import { annotationsIn, DURATION_MS, ENGAGED_SQL, entryCount, type Metrics, num, type Point, type ReportCtx, type ReportData, type RunInput, sessionMetrics, sessionWhere, startedBy } from "./base.js";

export type Granularity = "hour" | "day" | "week";

/** auto: hour up to 2 days, day up to 120 days, week beyond. */
export function resolveGranularity(g: RunInput["granularity"], from: string, to: string): Granularity {
	if (g !== "auto") return g;
	const n = daysBetween(from, to);
	return n <= 2 ? "hour" : n <= 120 ? "day" : "week";
}

/** Monday of the ISO week containing `day`. */
export function weekStart(day: string): string {
	const dow = new Date(`${day}T00:00:00Z`).getUTCDay();
	return addDays(day, -((dow + 6) % 7));
}

export const hourKey = (day: string, h: number) => `${day} ${String(h).padStart(2, "0")}:00`;

/** The columns `cutTotals` sums: the visits that started by `until`, next to the whole buckets of the same statement. */
function cutColumns(rc: ReportCtx, until: number): string {
	const by = startedBy(until);
	const sum = (expr: string) => `SUM(CASE WHEN ${by} THEN ${expr} ELSE 0 END)`;
	const count = (k: "pageviews" | "events") => entryCount(rc.db.dialect, k, until);
	return `, ${sum("1")} AS cut_sessions, ${sum(count("pageviews"))} AS cut_pageviews, COUNT(DISTINCT CASE WHEN ${by} THEN s.vkey END) AS cut_visitors, ${sum("CASE WHEN s.engaged_ms >= ? OR s.pageviews > 1 OR s.events > 0 THEN 1 ELSE 0 END")} AS cut_engaged, ${sum(DURATION_MS)} AS cut_duration_ms`;
}

/** Totals up to the cut. Hour buckets give no visitors: one person counts in every hour of a visit's day. */
function cutTotals(rows: ReadonlyArray<Record<string, unknown>>, byHour: boolean): Metrics {
	const total = Object.fromEntries(["sessions", "pageviews", "visitors", "engaged", "duration_ms"].map((k) => [k, rows.reduce((n, r) => n + num(r[`cut_${k}`]), 0)]));
	return { ...sessionMetrics(total), ...(byHour ? { visitors: null } : {}) };
}

/**
 * Session metrics per bucket, zero-filled, with annotations of the range (current run). The compare run of a range
 * that includes today keeps whole days in the series and adds `totals` up to the same clock time.
 */
export async function timeseries(rc: ReportCtx, input: RunInput): Promise<ReportData> {
	const gran = resolveGranularity(input.granularity, input.from, input.to);
	const where = sessionWhere(rc.site, input.from, input.to, input.traffic?.session ?? TRUE);
	const byHour = gran === "hour";
	// Visitors: distinct per day (per hour for hourly buckets), summed into weeks.
	const rows = await rc.db.all(
		`SELECT s.day AS day, ${byHour ? "s.hour" : "0"} AS hour, COUNT(*) AS sessions, SUM(s.pageviews) AS pageviews, COUNT(DISTINCT s.vkey) AS visitors,
${ENGAGED_SQL},
SUM(${DURATION_MS}) AS duration_ms${input.until === undefined ? "" : cutColumns(rc, input.until)}
FROM ca_sessions s WHERE ${where.sql} GROUP BY s.day${byHour ? ", s.hour" : ""}`,
		[rc.settings.engagedThresholdSeconds * 1000, ...(input.until === undefined ? [] : [rc.settings.engagedThresholdSeconds * 1000]), ...where.params],
	);
	const series = bucketSeries(input.from, input.to, gran, rows.map((r) => ({ ...r, bounces: Number(r.sessions) - Number(r.engaged) })));
	if (input.until !== undefined) return { series, granularity: gran, totals: cutTotals(rows, byHour) };
	return input.isCompare ? { series, granularity: gran } : { series, granularity: gran, annotations: annotationsIn(rc, input.from, input.to) };
}

/** Zero-filled buckets from per day (or day and hour) session sums. */
export function bucketSeries(from: string, to: string, gran: Granularity, rows: ReadonlyArray<Record<string, unknown>>): Point[] {
	const byHour = gran === "hour";
	const buckets = new Map<string, Record<string, number>>();
	const keys: string[] = [];
	for (const day of eachDay(from, to)) {
		const ks = byHour ? Array.from({ length: 24 }, (_, h) => hourKey(day, h)) : [gran === "week" ? weekStart(day) : day];
		for (const k of ks)
			if (!buckets.has(k)) {
				buckets.set(k, { sessions: 0, pageviews: 0, visitors: 0, bounces: 0, engaged: 0, duration_ms: 0 });
				keys.push(k);
			}
	}
	for (const r of rows) {
		const day = isoDay(r.day);
		const k = byHour ? hourKey(day, Number(r.hour)) : gran === "week" ? weekStart(day) : day;
		const b = buckets.get(k);
		if (!b) continue;
		for (const f of Object.keys(b)) b[f] = (b[f] ?? 0) + Number(r[f] ?? 0);
	}
	return keys.map((t) => ({ t, ...sessionMetrics(buckets.get(t) ?? {}) }));
}
