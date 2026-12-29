/**
 * The comparison period: a range that includes today ends at the same local clock time, Search compares the delivered
 * days, a period before the first stored day or outside the detailed data gives no change, and a row that ranked lower
 * in the earlier period still finds its figures. Traffic is flat: the same visits at the same clock times every day.
 */
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { noticeCopy } from "../src/charts/caveats.js";
import { addDays, eachDay, sameClockOn, zonedToEpoch } from "../src/core/time.js";
import type { Db } from "../src/db/adapter.js";
import type { Param } from "../src/db/sql.js";
import { dayInt } from "../src/db/dialect.js";
import { type QueryInput, QuerySchema } from "../src/query/filters.js";
import type { ReportCtx, Row } from "../src/query/reports/base.js";
import { comparePeriod } from "../src/query/reports/compare.js";
import { clearReportCache, type Params, type ReportName, type ReportResult, runReport } from "../src/query/reports/index.js";
import { JOURNEY_SESSION_CAP } from "../src/query/reports/journeys.js";
import { normalizeSettings } from "../src/settings.js";
import { type FixtureHit, putHits, schemaDb } from "./helpers.js";

const TZ = "Europe/Berlin";
const FIRST = "2026-01-20";
const TODAY = "2026-03-20";
/** Daylight saving starts on this day: 02:00 to 03:00 does not exist. */
const DST_DAY = "2026-03-29";
const NOON = zonedToEpoch(TODAY, 12, TZ);

/** Visits per day: one every half hour from 00:10, two page views a minute apart and a signup. */
const PER_DAY = 48;
/** The visits of a day that started by 12:00. */
const BY_NOON = 24;

type Env = Awaited<ReturnType<typeof schemaDb>>;
let env: Env;
let rc: ReportCtx;

function visit(e: Env, v: { sid: string; day: string; hour: number; start: number; paths: Array<[path: string, at: number]>; events?: number; channel?: string; site?: string }): void {
	const site = v.site ?? "default";
	const last = v.start + Math.max(...v.paths.map(([, at]) => at));
	e.raw
		.prepare(
			"INSERT INTO ca_sessions (site, sid, vkey, day, hour, started, last_seen, window_s, entry_path, exit_path, pageviews, events, visible_ms, engaged_ms, channel, source, country, region) VALUES (?, ?, ?, ?, ?, ?, ?, 1800, ?, ?, ?, ?, 5000, 5000, ?, 'google.com', 'DE', 'BE')",
		)
		.run(site, v.sid, `v-${v.sid}`, v.day, v.hour, v.start, last, v.paths[0]?.[0], v.paths.at(-1)?.[0], v.paths.length, v.events ?? 0, v.channel ?? "Organic Search");
	const hits: FixtureHit[] = v.paths.map(([path, at], i) => ({ site, id: `${v.sid}.${i}`, sid: v.sid, ts: v.start + at, kind: "pv" as const, path }));
	for (let i = 0; i < (v.events ?? 0); i++) hits.push({ site, id: `${v.sid}.e${i}`, sid: v.sid, ts: v.start + 30, kind: "ev" as const, path: v.paths[0]?.[0] ?? "/", name: "signup" });
	putHits(e.raw, hits, TZ);
}

/** The flat day `day`, up to `until` for a day that is not over. */
function flatDay(e: Env, day: string, until = Number.POSITIVE_INFINITY): void {
	for (let i = 0; i < PER_DAY; i++) {
		const [hour, minute] = [Math.floor(i / 2), i % 2 ? 40 : 10];
		if (day === DST_DAY && hour === 2) continue;
		const start = zonedToEpoch(day, hour, TZ, minute);
		if (start > until) continue;
		visit(e, { sid: `${day}-${i}`, day, hour, start, paths: [["/", 0], [i % 2 ? "/a" : "/b", 60]], events: 1 });
	}
}

const run = (report: ReportName, q: Partial<QueryInput>, o: { params?: Params; limit?: number; ctx?: Partial<ReportCtx> } = {}) =>
	runReport({ ...rc, ...o.ctx }, { report, query: QuerySchema.parse({ from: TODAY, to: TODAY, compare: "previous", ...q }), ...(o.params ? { params: o.params } : {}), ...(o.limit ? { limit: o.limit } : {}) });
const last = (days: number, to = TODAY) => ({ from: addDays(to, 1 - days), to });
const compared = (r: Pick<ReportResult, "data">) => r.data.compareTotals as Record<string, number | null> | undefined;
/** The database with every statement logged. */
function spy(db: Db) {
	const log: string[] = [];
	const wrapped: Db = { ...db, dialect: db.dialect, run: (s, p) => db.run(s, p), batch: (b) => db.batch(b), all: (s, p) => (log.push(s), db.all(s, p)) };
	return { db: wrapped, log };
}

beforeAll(async () => {
	env = await schemaDb();
	env.raw.exec("BEGIN");
	for (const day of eachDay(FIRST, addDays(TODAY, -1))) flatDay(env, day);
	flatDay(env, TODAY, NOON);
	env.raw.exec("COMMIT");
	rc = { db: env.db, site: "default", settings: normalizeSettings({ siteTimezone: TZ }), now: NOON, goals: [{ name: "Signup", type: "event", match: "is", value: "signup" }], funnels: {}, annotations: [], defaultCurrency: "USD" };
});
beforeEach(() => clearReportCache());

describe("a range that includes today", () => {
	it.each([1, 7, 28])("flat traffic over %i days ending today at noon shows no change", async (days) => {
		const range = last(days);
		const r = await run("overview", range);
		expect(r.data.totals).toMatchObject({ sessions: (days - 1) * PER_DAY + BY_NOON });
		expect(r.data.delta).toMatchObject({ sessions: 0, pageviews: 0, visitors: 0, bounce_rate: null, engaged_rate: 0, avg_duration: 0 });
		expect(r.compareRange).toEqual({ from: addDays(range.from, -days), to: addDays(TODAY, -days), until: "12:00" });
		expect(r.notices).toEqual([]);
	});

	it("30 days ending today at noon shows no change", async () => {
		const e = await schemaDb();
		const from = addDays(TODAY, -60);
		e.raw.exec("BEGIN");
		// Four visits a day are enough here: the same clock times each day.
		for (const day of eachDay(from, TODAY)) for (const h of [3, 9, 15, 21]) if (day < TODAY || h < 12) visit(e, { sid: `${day}-${h}`, day, hour: h, start: zonedToEpoch(day, h, TZ), paths: [["/", 0]] });
		e.raw.exec("COMMIT");
		const r = await run("overview", last(30), { ctx: { db: e.db } });
		expect(r.data.totals?.sessions).toBe(29 * 4 + 2);
		expect(r.data.delta).toMatchObject({ sessions: 0, pageviews: 0, visitors: 0 });
	});

	it("a range that ends yesterday compares whole days", async () => {
		const r = await run("overview", last(7, addDays(TODAY, -1)));
		expect(r.compareRange).toEqual({ from: addDays(TODAY, -14), to: addDays(TODAY, -8) });
		expect(compared(r)?.sessions).toBe(7 * PER_DAY);
		expect(r.data.delta).toMatchObject({ sessions: 0 });
	});

	it("a range that ends after today compares the days so far", () => {
		expect(comparePeriod({ from: "2026-03-16", to: "2026-03-22" }, "previous", NOON, TZ)).toMatchObject({ range: { from: "2026-03-09", to: "2026-03-13" }, full: { from: "2026-03-09", to: "2026-03-15" }, clock: "12:00" });
		expect(comparePeriod({ from: "2026-03-01", to: "2026-03-31" }, "year", NOON, TZ)).toMatchObject({ range: { from: "2025-03-01", to: "2025-03-20" }, until: zonedToEpoch("2025-03-20", 12, TZ) });
		expect(comparePeriod({ from: "2026-03-01", to: "2026-03-10" }, "previous", NOON, TZ).until).toBeUndefined();
	});

	it("a daylight-saving day is cut at the same clock time, not after the same number of hours", async () => {
		const e = await schemaDb();
		flatDay(e, "2026-03-27");
		flatDay(e, DST_DAY);
		const now = zonedToEpoch("2026-03-30", 12, TZ, 20);
		flatDay(e, "2026-03-30", now);
		expect(sameClockOn(DST_DAY, now, TZ)).toBe(zonedToEpoch(DST_DAY, 12, TZ, 20));
		// The day of the change is an hour short: 12:20 comes 11 hours and 20 minutes after its midnight.
		expect(sameClockOn(DST_DAY, now, TZ) - zonedToEpoch(DST_DAY, 0, TZ)).toBe(11 * 3600 + 20 * 60);
		const r = await run("overview", { from: "2026-03-30", to: "2026-03-30" }, { ctx: { db: e.db, now } });
		// 25 visits by 12:20; the skipped hour held two of them.
		expect([r.data.totals?.sessions, compared(r)?.sessions, r.compareRange?.until]).toEqual([25, 23, "12:20"]);
		// The day itself, compared with the day before it.
		clearReportCache();
		const at = zonedToEpoch(DST_DAY, 1, TZ, 30);
		expect(sameClockOn("2026-03-28", at, TZ)).toBe(at - 86_400);
	});

	it("page views, events and orders count by their own time; a visit that runs across the cut keeps its duration", async () => {
		const e = await schemaDb();
		const y = addDays(TODAY, -1);
		const cut = zonedToEpoch(y, 12, TZ);
		visit(e, { sid: "old", day: addDays(TODAY, -9), hour: 9, start: zonedToEpoch(addDays(TODAY, -9), 9, TZ), paths: [["/", 0]] });
		visit(e, { sid: "cross", day: y, hour: 11, start: cut - 60, paths: [["/", 0], ["/a", 60], ["/late", 61], ["/late", 600]] });
		visit(e, { sid: "after", day: y, hour: 12, start: cut + 1, paths: [["/after", 0]], events: 1 });
		visit(e, { sid: "now", day: TODAY, hour: 9, start: NOON - 3600, paths: [["/", 0]] });
		const order = e.raw.prepare("INSERT INTO ca_events (site, id, day, ts, sday, sid, name, path, val, cur) VALUES ('default', ?, ?, ?, ?, ?, 'purchase', '/a', ?, 'USD')");
		order.run("o1", dayInt(y), cut, y, "cross", 10);
		order.run("o2", dayInt(y), cut + 1, y, "cross", 20);
		// An order the server sent without a visit is compared too.
		order.run("o3", dayInt(y), cut - 5, null, null, 5);
		const ctx = { db: e.db };
		const o = await run("overview", {}, { ctx });
		expect(compared(o)).toMatchObject({ sessions: 1, pageviews: 2, avg_duration: 600 });
		const p = await run("pages", {}, { ctx });
		expect(p.data.rows?.map((r) => [r.key, r.pageviews, (r.previous as Row | null)?.pageviews])).toEqual([["/", 1, 1]]);
		expect(compared(await run("revenue", {}, { ctx }))).toMatchObject({ revenue: 15, orders: 2 });
	});

	it("the timeseries keeps whole days in the chart and cuts its totals, in one statement", async () => {
		const { db, log } = spy(env.db);
		const r = await run("timeseries", { ...last(7), granularity: "day" }, { ctx: { db } });
		const series = r.data.compareSeries as Array<Record<string, number>>;
		expect(series.map((p) => p.sessions)).toEqual(Array(7).fill(PER_DAY));
		expect(compared(r)).toMatchObject({ sessions: 6 * PER_DAY + BY_NOON, pageviews: 2 * (6 * PER_DAY + BY_NOON), visitors: 6 * PER_DAY + BY_NOON });
		expect(r.compareRange).toMatchObject({ until: "12:00" });
		// Current side, first stored day, comparison side.
		expect(log).toHaveLength(3);
		const hours = await run("timeseries", { granularity: "hour" });
		expect(compared(hours)).toMatchObject({ sessions: BY_NOON, visitors: null });
	});

	it("adds one lookup to a compared report, shared by the reports of one minute", async () => {
		const { db, log } = spy(env.db);
		await run("overview", last(7), { ctx: { db } });
		expect(log.filter((s) => s.includes("MIN(day)"))).toHaveLength(1);
		await run("channels", last(7), { ctx: { db } });
		expect(log.filter((s) => s.includes("MIN(day)"))).toHaveLength(1);
	});

	it.each(["channels", "sources", "countries", "entry_pages", "exit_pages", "pages", "events", "goals", "links", "satisfaction", "scroll"] as const)("%s cuts the last day too", async (report) => {
		const r = await run(report, last(7), {});
		expect(r.compareRange?.until).toBe("12:00");
		expect(r.notices.filter((n) => n.startsWith("compare_"))).toEqual([]);
		for (const row of r.data.rows ?? []) for (const [k, v] of Object.entries((row.delta ?? {}) as Record<string, number | null>)) expect(v ?? 0, `${report} ${row.key} ${k}`).toBe(0);
	});

	it("error pages are daily counters: the whole day counts and the notice says so", async () => {
		const r = await run("not_found", last(7));
		expect(r.compareRange).toEqual({ from: addDays(TODAY, -13), to: addDays(TODAY, -7) });
		expect(r.notices).toEqual(["compare_full_day"]);
		expect(noticeCopy("compare_full_day")).toMatch(/^Today is not over/);
	});
});

describe("a long comparison answered from the daily summaries", () => {
	const range = last(7);
	const from = addDays(range.from, -7);
	const cutDay = addDays(TODAY, -7);
	const big = { settings: normalizeSettings({ siteTimezone: TZ, capacityProfile: "small" }), summaryThrough: addDays(TODAY, -3) };
	let ctx: Partial<ReportCtx>;
	beforeAll(async () => {
		const e = await schemaDb();
		const st = e.raw.prepare("INSERT INTO ca_rollup (site, day, dim, key, sessions, pageviews, visitors, engaged, engaged_ms) VALUES ('default', ?, 'all', '', ?, ?, ?, 0, 0)");
		st.run("2025-12-01", 1, 1, 1);
		// More visits than one detailed report reads (small profile: 50,000).
		for (const day of eachDay(from, cutDay)) st.run(day, 10_000, 20_000, 9_000);
		flatDay(e, cutDay);
		flatDay(e, TODAY, NOON);
		ctx = { ...big, db: e.db };
	});

	it("overview and timeseries read the cut day from its detailed visits", async () => {
		const o = await run("overview", range, { ctx: { ...ctx, rawFrom: "2026-01-01" } });
		expect(o.notices).toEqual(["compare_summary"]);
		expect(compared(o)).toMatchObject({ sessions: 60_000 + BY_NOON, pageviews: 120_000 + 2 * BY_NOON, visitors: 54_000 + BY_NOON });
		expect(o.compareRange).toEqual({ from, to: cutDay, until: "12:00" });
		const t = await run("timeseries", { ...range, granularity: "day" }, { ctx: { ...ctx, rawFrom: "2026-01-01" } });
		expect(compared(t)).toMatchObject({ sessions: 60_000 + BY_NOON });
		expect((t.data.compareSeries as Array<Record<string, number>>).at(-1)?.sessions).toBe(10_000);
	});

	it("a day kept only as a summary counts whole, with a notice", async () => {
		const o = await run("overview", range, { ctx: { ...ctx, rawFrom: range.from } });
		expect(compared(o)?.sessions).toBe(70_000);
		expect(o.compareRange).toEqual({ from, to: cutDay });
		expect(o.notices).toEqual(["compare_summary", "compare_full_day"]);
	});
});

describe("the first stored day", () => {
	// The previous period of 2026-02-08 to 2026-02-14 starts on 2026-02-01.
	const range = { from: "2026-02-08", to: "2026-02-14" };
	const withFirst = async (first: string, table: "ca_sessions" | "ca_rollup" = "ca_sessions") => {
		const e = await schemaDb();
		if (table === "ca_sessions") visit(e, { sid: "first", day: first, hour: 9, start: zonedToEpoch(first, 9, TZ), paths: [["/", 0]] });
		else e.raw.prepare("INSERT INTO ca_rollup (site, day, dim, key, sessions) VALUES ('default', ?, 'all', '', 3)").run(first);
		visit(e, { sid: "cur", day: "2026-02-10", hour: 9, start: zonedToEpoch("2026-02-10", 9, TZ), paths: [["/", 0]] });
		clearReportCache();
		return run("overview", range, { ctx: { db: e.db } });
	};

	it.each([
		["inside the previous period", "2026-02-03"],
		["exactly at its start", "2026-02-01"],
	])("%s: no change, and the notice names the day", async (_, first) => {
		const r = await withFirst(first);
		expect(r.data.totals).toMatchObject({ sessions: 1 });
		expect(r.data).not.toHaveProperty("compareTotals");
		expect(r.data).not.toHaveProperty("delta");
		expect([r.compare, r.compareRange]).toEqual(["previous", null]);
		expect(r.notices).toEqual([`compare_unavailable:data_start:${first}`]);
	});

	it("before the previous period: compared", async () => {
		const r = await withFirst("2026-01-31");
		expect(r.notices).toEqual([]);
		expect(compared(r)).toMatchObject({ sessions: 0 });
	});

	it("counts days kept only as summaries", async () => {
		expect((await withFirst("2026-01-31", "ca_rollup")).notices).toEqual([]);
		expect((await withFirst("2026-02-02", "ca_rollup")).notices).toEqual(["compare_unavailable:data_start:2026-02-02"]);
	});

	it("reads as a sentence", () => {
		expect(noticeCopy("compare_unavailable:data_start:2026-02-06")).toBe("Data starts on 6 Feb 2026, so there is no complete earlier period to compare with.");
	});
});

describe("a previous period outside the detailed data", () => {
	const range = last(7);
	const RAW: Array<[ReportName, Params]> = [
		["satisfaction", {}],
		["satisfaction_series", {}],
		["funnels", { steps: [{ type: "page", match: "is", value: "/" }, { type: "event", match: "is", value: "signup" }] }],
		["not_found", {}],
		["regions", {}],
		["scroll", {}],
		["event_props", { event: "signup" }],
		["outbound", {}],
		["downloads", {}],
		["forms", {}],
		["ai_referrals", {}],
		["site_search", {}],
	];
	it.each(RAW)("%s keeps its current figures", async (report, params) => {
		const ctx = { rawFrom: range.from };
		const alone = await run(report, { ...range, compare: "none" }, { params, ctx });
		const r = await run(report, range, { params, ctx });
		expect(r.data).toEqual(alone.data);
		expect(r.compareRange).toBeNull();
		expect(r.notices).toEqual([...alone.notices, "compare_unavailable:raw_only"]);
	});

	it("still fails when the current range is outside", async () => {
		await expect(run("satisfaction", range, { ctx: { rawFrom: addDays(range.from, 1) } })).rejects.toMatchObject({ code: "raw_only" });
	});

	it("a previous period over the session cap of the journeys does not fail the report either", async () => {
		const before = addDays(range.from, -7);
		const db: Db = { ...env.db, dialect: "sqlite", all: (async (s: string, p: Param[] = []) => (s.startsWith("SELECT COUNT(*) AS n FROM ca_sessions") && p.includes(before) ? [{ n: JOURNEY_SESSION_CAP + 1 }] : env.db.all(s, p))) as Db["all"] };
		const r = await run("journey_paths", range, { ctx: { db } });
		expect(r.data.rows?.length).toBeGreaterThan(0);
		expect(r.notices).toEqual(["compare_unavailable:journey_cap"]);
	});

	it("an error that is no limit of the comparison side is not hidden", async () => {
		const before = addDays(range.from, -7);
		const db: Db = { ...env.db, dialect: "sqlite", all: (async (s: string, p: Param[] = []) => (s.includes("GROUP BY") && p.includes(before) ? Promise.reject(new Error("D1 is overloaded")) : env.db.all(s, p))) as Db["all"] };
		await expect(run("channels", range, { ctx: { db } })).rejects.toThrow("D1 is overloaded");
	});
});

describe("rows of the previous period", () => {
	const [cur, prev] = ["2026-02-10", "2026-02-09"];
	const seedRows = async (paths: Record<string, [now: number, then: number]>) => {
		const e = await schemaDb();
		visit(e, { sid: "first", day: "2026-01-01", hour: 9, start: zonedToEpoch("2026-01-01", 9, TZ), paths: [["/", 0]] });
		let n = 0;
		e.raw.exec("BEGIN");
		for (const [path, [now, then]] of Object.entries(paths))
			for (const [day, count] of [[cur, now], [prev, then]] as const)
				for (let i = 0; i < count; i++) visit(e, { sid: `s${n++}`, day, hour: 9, start: zonedToEpoch(day, 9, TZ), paths: [[path, 0]], channel: "Direct" });
		e.raw.exec("COMMIT");
		clearReportCache();
		return e;
	};
	const rows = (r: Pick<ReportResult, "data">, metric: string) => (r.data.rows ?? []).map((x) => [x.key, x[metric], (x.previous as Row | null)?.[metric] ?? null]);

	it.each([
		["pages", "pageviews"],
		["entry_pages", "entries"],
		["exit_pages", "exits"],
	] as const)("%s finds a row that ranked below the list", async (report, metric) => {
		const e = await seedRows({ "/up": [9, 1], "/new": [8, 0], "/x": [1, 5], "/y": [1, 6] });
		const { db, log } = spy(e.db);
		const r = await run(report, { from: cur, to: cur }, { limit: 2, ctx: { db } });
		expect(rows(r, metric)).toEqual([["/up", 9, 1], ["/new", 8, null]]);
		// The list was read whole: /new had no figures at all.
		expect(r.data.compareComplete).toBe(true);
		expect(log.length).toBeLessThanOrEqual(8);
	});

	it("reads the previous list from the top for a later page", async () => {
		const e = await seedRows({ "/a": [5, 1], "/b": [4, 9], "/c": [3, 8] });
		const r = await runReport({ ...rc, db: e.db }, { report: "pages", query: QuerySchema.parse({ from: cur, to: cur, compare: "previous" }), limit: 1, offset: 1 });
		expect(rows(r, "pageviews")).toEqual([["/b", 4, 9]]);
	});

	it("does not call a row new when the previous list was cut at 1,000", async () => {
		const many = Object.fromEntries(Array.from({ length: 1001 }, (_, i): [string, [number, number]] => [`/old-${i}`, [0, 1]]));
		const e = await seedRows({ "/new": [2, 0], ...many });
		const r = await run("pages", { from: cur, to: cur }, { limit: 5, ctx: { db: e.db } });
		expect(rows(r, "pageviews")).toEqual([["/new", 2, null]]);
		expect(r.data.compareComplete).toBe(false);
	});

	it("does not call a row new when the summaries folded keys into (other)", async () => {
		const e = await schemaDb();
		const st = e.raw.prepare("INSERT INTO ca_rollup (site, day, dim, key, sessions, pageviews) VALUES ('default', ?, ?, ?, ?, ?)");
		st.run("2026-01-01", "all", "", 1, 1);
		for (const [day, key, n] of [[cur, "a", 5], [cur, "b", 4], [prev, "a", 1], [prev, "(other)", 3]] as const) st.run(day, "source", key, n, n);
		const ctx = { db: e.db, rawFrom: "2026-03-01", summaryThrough: "2026-03-18" };
		const r = await run("sources", { from: cur, to: cur }, { ctx });
		expect(rows(r, "sessions")).toEqual([["a", 5, 1], ["b", 4, null]]);
		expect(r.data.compareComplete).toBe(false);
	});
});

describe("Search data arrives late", () => {
	const row = (e: Env, source: string, day: string, o: { page?: string; clicks?: number } = {}) =>
		e.raw.prepare("INSERT INTO ca_search_daily (site, source, day, page_key, query, country, device, clicks, impressions, pos_sum) VALUES ('default', ?, ?, ?, '', '', '', ?, 100, 300)").run(source, day, o.page ?? "", o.clicks ?? 10);
	const seedDays = async (sources: Record<string, [first: string, last: string]>) => {
		const e = await schemaDb();
		for (const [s, [a, b]] of Object.entries(sources)) for (const day of eachDay(a, b)) for (const page of ["", "/a"]) row(e, s, day, { page });
		clearReportCache();
		return { db: e.db };
	};
	const range = last(7);

	it("compares as many days as the current range has, counted from its start", async () => {
		// The three newest days are not delivered: 4 days on each side.
		const ctx = await seedDays({ google: ["2026-01-01", addDays(TODAY, -3)] });
		const { db, log } = spy(ctx.db);
		const r = await run("search_overview", range, { ctx: { db } });
		expect(r.data.totals).toMatchObject({ clicks: 40 });
		expect(r.data.delta).toMatchObject({ clicks: 0, impressions: 0, position: 0 });
		expect(r.compareRange).toEqual({ from: addDays(range.from, -7), to: addDays(range.from, -4) });
		// Current side, one coverage lookup, comparison side.
		expect(log).toHaveLength(3);
		expect((await run("search_pages", range, { ctx })).data.rows?.map((x) => [x.key, x.delta])).toEqual([["/a", { clicks: 0, impressions: 0, ctr: 0, position: 0 }]]);
		expect((await run("search_overview", last(30), { ctx })).data.delta).toMatchObject({ clicks: 0 });
		// Last year uses the same days of its month.
		const y = await seedDays({ google: ["2025-01-01", addDays(TODAY, -3)] });
		expect((await run("search_overview", { ...range, compare: "year" }, { ctx: y })).compareRange).toEqual({ from: "2025-03-14", to: "2025-03-17" });
	});

	it("shortens each source by its own delivery", async () => {
		const ctx = await seedDays({ google: ["2026-01-01", addDays(TODAY, -3)], bing: ["2026-01-01", addDays(TODAY, -5)] });
		const r = await run("search_overview", range, { ctx });
		// Google 4 days, Bing 2 days.
		expect([r.data.totals?.clicks, compared(r)?.clicks]).toEqual([60, 60]);
		expect(compared(await run("search_overview", range, { ctx, params: { source: "bing" } }))?.clicks).toBe(20);
		// A source that stopped before the range has no day to compare.
		const gone = await seedDays({ google: ["2026-01-01", TODAY], bing: ["2026-01-01", addDays(range.from, -2)] });
		expect(compared(await run("search_overview", range, { ctx: gone }))?.clicks).toBe(70);
	});

	it("shows no change without a delivered day, or when a source starts inside the previous period", async () => {
		const none = await seedDays({ google: ["2026-01-01", addDays(range.from, -1)] });
		const r = await run("search_overview", range, { ctx: none });
		expect([r.notices, r.compareRange]).toEqual([["compare_unavailable:not_delivered"], null]);
		const start = addDays(range.from, -7);
		const young = await seedDays({ google: [start, TODAY] });
		expect((await run("search_queries", range, { ctx: young })).notices).toEqual([`compare_unavailable:search_start:${start}`]);
		const old = await seedDays({ google: [addDays(start, -1), TODAY] });
		expect((await run("search_queries", range, { ctx: old })).notices).toEqual([]);
	});

	it("the Search columns of the Pages report follow the same rule", async () => {
		const e = await schemaDb();
		for (const day of eachDay(addDays(TODAY, -20), TODAY)) visit(e, { sid: day, day, hour: 9, start: zonedToEpoch(day, 9, TZ), paths: [["/a", 0]] });
		for (const day of eachDay("2026-01-01", addDays(TODAY, -3))) row(e, "google", day, { page: "/a" });
		const r = await run("pages", range, { ctx: { db: e.db }, params: { withSearch: true } });
		expect(r.data.rows?.[0]).toMatchObject({ key: "/a", pageviews: 7, clicks: 40, previous: { pageviews: 7, clicks: 40 }, delta: { clicks: 0 } });
	});
});

describe("notice texts", () => {
	it("every reason has its own sentence", () => {
		const reasons = ["data_start:2026-02-06", "search_start:2026-02-06", "not_delivered", "raw_only", "narrow_range", "funnel_cap", "journey_cap"];
		const texts = reasons.map((x) => noticeCopy(`compare_unavailable:${x}`));
		expect(new Set(texts).size).toBe(reasons.length);
		for (const t of texts) expect(t).toMatch(/^[A-Z].*\.$/);
	});
});
