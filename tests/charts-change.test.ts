import { describe, expect, it } from "vitest";
import { changeText, describeChange, FULL_DAY_NOTE, isFullDay, LOWER_IS_BETTER, MISSING_NOTE, NO_JUDGMENT, rateBase, SMALL_NOTE } from "../src/charts/change.js";
import { metricFormat } from "../src/dashboards/schema.js";
import { LOW_SAMPLE_COMPARE, LOW_SAMPLE_WINDOW, lineAxes, lowSampleRow, metricLabel, scoreNote, tableColumnKeys, tileChange, tileData } from "../src/dashboards/tiles.js";
import { fmt } from "../src/charts/geometry.js";
import type { ReportResult } from "../src/query/reports/index.js";

describe("describeChange", () => {
	it("count: relative change, then the absolute change and the previous value", () => {
		const c = describeChange("visitors", 2156, 1925, { format: "number" });
		expect(c).toMatchObject({ kind: "change", direction: "up", judgment: "better", abs: 231, unit: "count", label: "+12.0%", detail: "+231, from 1,925", muted: false, note: null });
		expect(c.rel).toBeCloseTo(0.12, 3);
		expect(c.words).toBe("up 12.0 percent, better");
		expect(changeText(c)).toBe("↑ +12.0% better, +231, from 1,925");
		expect(changeText(c, true)).toBe("↑ +12.0% better");
		expect(describeChange("pageviews", 900, 1000, { format: "number" })).toMatchObject({ direction: "down", judgment: "worse", label: "-10.0%", detail: "-100, from 1,000" });
	});

	it("rate: percentage points with the previous rate, never a relative percent", () => {
		const c = describeChange("engaged_rate", 0.422, 0.41, { format: "percent", base: 500 });
		expect(c).toMatchObject({ unit: "pp", rel: null, label: "+1.2 pp", detail: "from 41.0%", judgment: "better", muted: false });
		expect(c.words).toBe("up 1.2 percentage points, better");
		// Lower is better: a falling bounce rate improves, the arrow still points down.
		const b = describeChange("bounce_rate", 0.38, 0.41, { format: "percent", base: 500 });
		expect(b).toMatchObject({ direction: "down", judgment: "better", label: "-3.0 pp" });
		// From a zero rate the points still work: no "New".
		expect(describeChange("ctr", 0.05, 0, { format: "percent", base: 1000 })).toMatchObject({ kind: "change", label: "+5.0 pp" });
	});

	it("duration and decimal: relative change, then the difference in the metric's unit", () => {
		expect(describeChange("avg_duration", 75, 60, { format: "duration", base: 400 })).toMatchObject({ label: "+25.0%", detail: "+15s, from 1m 0s", unit: "duration" });
		expect(describeChange("avg_duration", 60, 135, { format: "duration", base: 400 })).toMatchObject({ direction: "down", detail: "-1m 15s, from 2m 15s" });
		expect(describeChange("views_per_session", 2.5, 2, { format: "decimal", base: 400 })).toMatchObject({ label: "+25.0%", detail: "+0.50, from 2.00", judgment: "better" });
	});

	it("position: positions better or worse, no percent", () => {
		const c = describeChange("position", 7.8, 8.2, { format: "decimal", base: 5000 });
		expect(c).toMatchObject({ unit: "positions", direction: "down", judgment: "better", rel: null, label: "0.4 better", detail: "from 8.20" });
		expect(c.words).toBe("0.4 positions better");
		expect(changeText(c, true)).toBe("↓ 0.4 better");
		expect(describeChange("position", 9, 8.2, { format: "decimal" })).toMatchObject({ direction: "up", judgment: "worse", label: "0.8 worse" });
		// Position 0 means no impressions: no comparison, not a jump to first place.
		expect(describeChange("position", 4, 0, { format: "decimal" }).kind).toBe("none");
	});

	it("money: amount in the report currency and percent, never another currency", () => {
		const c = describeChange("revenue", 2520, 2400, { format: "money:EUR", base: 900 });
		expect(c).toMatchObject({ unit: "money:EUR", label: "+5.0%", detail: "+120.00 EUR, from 2,400.00 EUR" });
		expect(c.detail).not.toMatch(/USD|\$/);
		expect(describeChange("revenue", 1000, 1200, { format: "money:JPY" }).detail).toBe("-200 JPY, from 1,200 JPY");
		// Refunds rising is bad news.
		expect(describeChange("refunds", 50, 20, { format: "money:EUR" }).judgment).toBe("worse");
	});

	it("negative values: the change is measured against the size of the base", () => {
		const c = describeChange("net_revenue", -50, -100, { format: "money:EUR", base: 500 });
		expect(c).toMatchObject({ direction: "up", judgment: "better", label: "+50.0%", detail: "+50.00 EUR, from -100.00 EUR" });
		expect(describeChange("net_revenue", -150, -100, { format: "money:EUR", base: 500 })).toMatchObject({ direction: "down", label: "-50.0%" });
	});

	it("zero: New from a zero base, No change between equal values, no infinity", () => {
		const n = describeChange("orders", 5, 0, { format: "number" });
		expect(n).toMatchObject({ kind: "new", label: "New", rel: null, detail: "+5, from 0", direction: "up", muted: true, words: "new, previously 0" });
		expect(changeText(n)).toBe("↑ New, +5, from 0");
		expect(describeChange("visitors", 0, 0, { format: "number" })).toMatchObject({ kind: "change", direction: "flat", judgment: "neutral", label: "No change", muted: false });
		expect(describeChange("visitors", 500, 500, { format: "number" })).toMatchObject({ label: "No change", detail: "from 500", muted: false });
		expect(describeChange("visitors", 0, 300, { format: "number" })).toMatchObject({ label: "-100.0%", judgment: "worse" });
		// A change that rounds to 0.0 is no change: no arrow up, no "better".
		expect(describeChange("visitors", 20_001, 20_000, { format: "number" })).toMatchObject({ direction: "flat", judgment: "neutral", label: "No change" });
		expect(describeChange("ctr", 0.0301, 0.03, { format: "percent", base: 9000 })).toMatchObject({ direction: "flat", label: "No change" });
		expect(describeChange("position", 8.21, 8.2, { format: "decimal" })).toMatchObject({ direction: "flat", label: "No change" });
		expect(describeChange("visitors", 20_020, 20_000, { format: "number" }).label).toBe("+0.1%");
	});

	it("missing: either side null or absent is No comparison with the reason", () => {
		for (const [cur, prev] of [
			[10, null],
			[10, undefined],
			[null, 10],
			[Number.NaN, 10],
		] as const) {
			const c = describeChange("visitors", cur, prev, { format: "number" });
			expect(c).toMatchObject({ kind: "none", label: "No comparison", note: MISSING_NOTE, direction: null, judgment: null });
		}
		expect(describeChange("clicks", 10, null, { format: "number", reason: "Bing is not connected." }).note).toBe("Bing is not connected.");
		expect(changeText(describeChange("clicks", 10, null, { format: "number" }), true)).toBe("No comparison");
	});

	it("a whole day against today so far mutes the change and says so, before small numbers; no change stays plain", () => {
		const c = describeChange("visitors", 100, 200, { format: "number", fullDay: true });
		expect(c).toMatchObject({ label: "-50.0%", muted: true, why: "today is not over", note: FULL_DAY_NOTE, judgment: "worse" });
		expect(c.words).toBe("down 50.0 percent, worse, today is not over");
		expect(changeText(c, true)).toBe("\u2193 -50.0% worse (today is not over)");
		expect(describeChange("visitors", 5, 10, { format: "number", fullDay: true })).toMatchObject({ label: "-5", muted: true, why: "today is not over" });
		expect(describeChange("bounce_rate", 0.4, 0.5, { format: "percent", base: 500, fullDay: true })).toMatchObject({ label: "-10.0 pp", muted: true });
		expect(describeChange("visitors", 200, 200, { format: "number", fullDay: true })).toMatchObject({ label: "No change", muted: false, why: null });
		expect([isFullDay(["summary", "compare_full_day"]), isFullDay(["summary"]), isFullDay(undefined)]).toEqual([true, false, false]);
	});

	it("small numbers: a count under 30 before, or a rate on under 100 sessions, is muted and shows the plain difference", () => {
		const c = describeChange("visitors", 20, 4, { format: "number" });
		expect(c).toMatchObject({ label: "+16", detail: "from 4", rel: 4, muted: true, note: SMALL_NOTE, judgment: "better" });
		expect(c.words).toBe("up 16, better, small numbers");
		expect(changeText(c, true)).toBe("↑ +16 better (small numbers)");
		expect(describeChange("avg_duration", 90, 30, { format: "duration", base: 5 })).toMatchObject({ label: "+1m 0s", detail: "from 30s", muted: true });
		// Large changes on a solid base keep thousands separators.
		expect(describeChange("visitors", 12_000, 40, { format: "number" }).label).toBe("+29,900.0%");
		expect(describeChange("visitors", 40, 30, { format: "number" }).muted).toBe(false);
		expect(describeChange("bounce_rate", 0.6, 0.2, { format: "percent", base: 12 }).muted).toBe(true);
		expect(describeChange("bounce_rate", 0.6, 0.2, { format: "percent", base: 100 }).muted).toBe(false);
		// No known base: not muted.
		expect(describeChange("bounce_rate", 0.6, 0.2, { format: "percent" }).muted).toBe(false);
	});

	it("a change under 1% or 0.5 points, as printed, is neither better nor worse; the arrow and the figure stay", () => {
		const j = (metric: string, cur: number, prev: number, format: "number" | "percent" | "duration" | "points" | "money:EUR") => describeChange(metric, cur, prev, { format, base: 5000 }).judgment;
		const c = describeChange("ctr", 0.035, 0.034, { format: "percent", base: 5000 });
		expect(c).toMatchObject({ direction: "up", judgment: "neutral", label: "+0.1 pp", detail: "from 3.4%", muted: false });
		expect([c.words, changeText(c)]).toEqual(["up 0.1 percentage points", "\u2191 +0.1 pp, from 3.4%"]);
		// The limits themselves count as a change, on both sides and for lower is better.
		expect([j("ctr", 0.039, 0.034, "percent"), j("ctr", 0.038, 0.034, "percent"), j("bounce_rate", 0.415, 0.41, "percent"), j("bounce_rate", 0.414, 0.41, "percent")]).toEqual(["better", "neutral", "worse", "neutral"]);
		expect([j("visitors", 1010, 1000, "number"), j("visitors", 1009, 1000, "number"), j("visitors", 990, 1000, "number"), j("visitors", 991, 1000, "number")]).toEqual(["better", "neutral", "worse", "neutral"]);
		// 0.96% prints as 1.0% and reads like one.
		expect([describeChange("visitors", 100_960, 100_000, { format: "number" }).label, j("visitors", 100_960, 100_000, "number")]).toEqual(["+1.0%", "better"]);
		expect([j("avg_duration", 201, 200, "duration"), j("revenue", 1005, 1000, "money:EUR"), j("revenue", 1020, 1000, "money:EUR")]).toEqual(["neutral", "neutral", "better"]);
		// One point of the score, a new figure and a position keep their judgment.
		expect([j("score", 0.21, 0.2, "points"), j("orders", 5, 0, "number"), describeChange("position", 8, 8.2, { format: "decimal" }).label]).toEqual(["better", "better", "0.2 better"]);
	});

	it("judgment table: lower is better, neutral, and an explicit override", () => {
		for (const k of ["position", "bounce_rate", "exit_rate", "pct_bad", "pct_short", "pogo_stick_rate", "refunds"]) expect(LOWER_IS_BETTER.has(k)).toBe(true);
		expect(NO_JUDGMENT.has("realtime")).toBe(true);
		expect(describeChange("realtime", 9, 4, { format: "number" })).toMatchObject({ direction: "up", judgment: "neutral" });
		expect(describeChange("measured_rate", 0.5, 0.6, { format: "percent" }).words).toBe("down 10.0 percentage points");
		expect(describeChange("custom", 9, 40, { format: "number", lowerIsBetter: true }).judgment).toBe("better");
	});

	it("rateBase: sessions, else impressions, else orders", () => {
		expect(rateBase({ sessions: 80, impressions: 9000 })).toBe(80);
		expect(rateBase({ impressions: 9000 })).toBe(9000);
		expect(rateBase({ orders: 3 })).toBe(3);
		expect(rateBase(null)).toBeUndefined();
	});
});

describe("table tile columns", () => {
	const res = (rows: Array<Record<string, unknown>>): ReportResult => ({ report: "channels", range: { from: "2026-03-01", to: "2026-03-07" }, compare: "none", compareRange: null, notices: [], data: { rows } }) as unknown as ReportResult;
	const rows = [{ key: "Organic", visitors: 10, sessions: 12, bounce_rate: 0.4, avg_duration: 30, pageviews: 20, previous: null, nested: { a: 1 } }];
	const tile = (columns?: string[]) => ({ id: "t00001", report: "channels", kind: "table", w: 2, ...(columns ? { columns } : {}) }) as never;

	it("shows the name and the first three figures unless the tile names columns", () => {
		expect(tileData(tile(), res(rows)).columns).toEqual(["key", "visitors", "sessions", "bounce_rate"]);
	});
	it("shows the named columns in the tile's order, leaving out those the report does not return", () => {
		expect(tileData(tile(["avg_duration", "pageviews", "nope"]), res(rows)).columns).toEqual(["key", "avg_duration", "pageviews"]);
		expect(tileData(tile(["nope"]), res(rows)).columns).toEqual(["key", "visitors", "sessions", "bounce_rate"]);
		expect(tableColumnKeys(rows)).toEqual(["key", "visitors", "sessions", "bounce_rate", "avg_duration", "pageviews"]);
	});
});

describe("tile change", () => {
	const res = (data: Record<string, unknown>): ReportResult => ({ report: "overview", range: { from: "2026-03-01", to: "2026-03-07" }, compare: "previous", compareRange: null, notices: [], data }) as unknown as ReportResult;
	const kpi = { id: "k00001", report: "overview", kind: "kpi", metric: "bounce_rate", w: 1 } as never;

	it("a KPI tile carries the comparison's figures; none without a comparison", () => {
		const d = tileData(kpi, res({ totals: { bounce_rate: 0.4 }, compareTotals: { bounce_rate: 0.45, sessions: 300 } }));
		expect(tileChange(d)).toMatchObject({ label: "-5.0 pp", judgment: "better", muted: false });
		expect(tileChange(tileData(kpi, res({ totals: { bounce_rate: 0.4 } })))).toBeNull();
		expect(tileChange(tileData(kpi, res({ totals: { bounce_rate: 0.4 }, compareTotals: null })))?.kind).toBe("none");
	});

	it("a goal tile reads its row's previous values", () => {
		const tile = { id: "g00001", report: "goals", kind: "kpi", metric: "converting", params: { goal: "g1" }, w: 1 } as never;
		const d = tileData(tile, res({ rows: [{ key: "Signup", converting: 60, previous: { converting: 40 } }] }), { goalName: "Signup" });
		expect(tileChange(d)).toMatchObject({ label: "+50.0%", detail: "+20, from 40" });
	});
});

describe("Search Satisfaction score on tiles", () => {
	const res = (data: Record<string, unknown>): ReportResult => ({ report: "satisfaction", range: { from: "2026-03-01", to: "2026-03-07" }, compare: "previous", compareRange: null, notices: [], data }) as unknown as ReportResult;
	const kpi = { id: "k00001", report: "satisfaction", kind: "kpi", metric: "score", w: 1 } as never;

	it("prints the score in points, as the Search Satisfaction page does", () => {
		expect(metricFormat("score")).toBe("points");
		expect([0.24, -1.5714, 0, -0.004].map((v) => fmt(v, "points"))).toEqual(["24", "-157", "0", "0"]);
		expect(metricFormat("low_sample")).toBe("text");
		expect(metricLabel("low_sample")).toBe("Low sample");
		expect(metricLabel("search_reentry_rate")).toBe("Search re-entry (estimate)");
		expect(metricLabel("back_nav_rate")).toBe("Back/forward loads (estimate)");
	});

	it("a change of the signed score is a difference in points, never a percent", () => {
		const up = describeChange("score", 0.24, 0.2, { format: "points", base: 300 });
		expect(up).toMatchObject({ kind: "change", unit: "points", rel: null, label: "+4 points", detail: "from 20", judgment: "better", muted: false });
		expect(changeText(up)).toBe("\u2191 +4 points better, from 20");
		// From a negative score: still points, no relative percent.
		expect(describeChange("score", -0.1, -0.3, { format: "points", base: 300 })).toMatchObject({ label: "+20 points", rel: null, judgment: "better" });
		expect(describeChange("score", 0.1, 0.3, { format: "points", base: 300 })).toMatchObject({ label: "-20 points", judgment: "worse" });
		// From 0: no "New", a plain points difference.
		expect(describeChange("score", 0.1, 0, { format: "points", base: 300 })).toMatchObject({ kind: "change", label: "+10 points" });
		expect(describeChange("score", 0.241, 0.238, { format: "points", base: 300 })).toMatchObject({ label: "No change", direction: "flat" });
		expect(describeChange("score", 0.5, 0.2, { format: "points", base: 40 })).toMatchObject({ muted: true });
	});

	it("one point is singular, and the change follows the printed figures: 20 against 21 is -1 point, never No change", () => {
		const one = describeChange("score", 0.21, 0.2, { format: "points", base: 300 });
		expect([one.label, one.words, changeText(one)]).toEqual(["+1 point", "up 1 point, better", "\u2191 +1 point better, from 20"]);
		// 0.204 prints 20 and 0.205 prints 21: the raw difference rounds to 0, the printed one is a point.
		expect([fmt(0.204, "points"), fmt(0.205, "points")]).toEqual(["20", "21"]);
		const down = describeChange("score", 0.204, 0.205, { format: "points", base: 300 });
		expect(changeText(down)).toBe("\u2193 -1 point worse, from 21");
		// The same for a rate: 41.0% against 41.1% is -0.1 pp.
		expect(changeText(describeChange("engaged_rate", 0.41049, 0.41051, { format: "percent", base: 300 }))).toBe("\u2193 -0.1 pp, from 41.1%");
		// Two figures that print alike are no change.
		expect(describeChange("score", 0.2049, 0.1951, { format: "points", base: 300 })).toMatchObject({ label: "No change", detail: "from 20" });
	});

	it("a Score number tile under the sample minimum carries the low sample line; a low sample comparison gives no change", () => {
		const d = tileData(kpi, res({ totals: { score: 0.24, sessions: 20, measured: 12, low_sample: true }, compareTotals: { score: 0.2, sessions: 300, low_sample: false }, min_measured: 50 }));
		expect(d.value).toBe(0.24);
		expect(d.note).toBe("Low sample: under 50 measured sessions, the sample minimum.");
		expect(tileChange(d)).toMatchObject({ label: "+4 points" });
		const prevLow = tileData(kpi, res({ totals: { score: 0.24, low_sample: false }, compareTotals: { score: 0.2, sessions: 10, low_sample: true } }));
		expect(prevLow.note).toBeUndefined();
		expect(tileChange(prevLow)).toMatchObject({ kind: "none", note: LOW_SAMPLE_COMPARE });
		// An older site sends no minimum: the default of 30.
		expect(tileData(kpi, res({ totals: { score: 0.1, low_sample: true } })).note).toBe("Low sample: under 30 measured sessions, the sample minimum.");
	});

	it("a table tile prints low_sample as yes or no, marks the score cell and drops the previous score", () => {
		const tile = { id: "t00001", report: "satisfaction", kind: "table", w: 2, columns: ["score", "measured", "low_sample"] } as never;
		const d = tileData(tile, res({ rows: [{ key: "/a", score: 0.5, measured: 12, back_nav_rate: 0, low_sample: true, previous: { score: 0.1, low_sample: true } }, { key: "/b", score: 0.2, measured: 80, back_nav_rate: 0, low_sample: false, previous: null }] }));
		expect(d.columns).toEqual(["key", "score", "measured", "low_sample"]);
		expect(d.rows.map((r) => r.low_sample)).toEqual(["yes", "no"]);
		expect(d.rows.map((r) => lowSampleRow(r))).toEqual([true, false]);
		expect(d.rows.map((r) => scoreNote("score", r))).toEqual(["low sample", null]);
		expect(scoreNote("measured", d.rows[0] as Record<string, unknown>)).toBeNull();
		expect((d.rows[0]?.previous as Record<string, unknown>).score).toBeNull();
		expect(d.rows[1]?.previous).toBeNull();
		expect(tableColumnKeys([{ key: "/a", score: 0.5, low_sample: true }])).toEqual(["key", "score", "low_sample"]);
	});
});

describe("impact and series tiles on the Search Satisfaction score", () => {
	const res = (report: string, data: Record<string, unknown>): ReportResult => ({ report, range: { from: "2026-03-01", to: "2026-03-28" }, compare: "none", compareRange: null, notices: [], data }) as unknown as ReportResult;
	const impact = (kind: "kpi" | "line") => ({ id: "i00001", report: "impact", kind, ...(kind === "kpi" ? { metric: "score" } : { metrics: ["score"] }), w: 1, params: { annotation: "latest", report: "satisfaction" } }) as never;
	const answer = (extra: Record<string, unknown> = {}) => ({ day: "2026-03-10", window: 14, complete: true, days_after: 14, before: 0.21, after: 0.25, delta: 0.04, delta_pct: null, measured: { base: "measured", before: 140, after: 162 }, low_sample: { before: false, after: false }, min_measured: 30, series: [{ t: "2026-03-09", value: 0.2 }, { t: "2026-03-10", value: null }, { t: "2026-03-11", value: -0.05 }], ...extra });

	it("higher is better for the score", () => {
		expect(LOWER_IS_BETTER.has("score")).toBe(false);
		expect(NO_JUDGMENT.has("score")).toBe(false);
	});

	it("an impact number tile prints the change in points against the before window", () => {
		const d = tileData(impact("kpi"), res("impact", answer()));
		expect(d.value).toBe(0.25);
		expect(d.note).toBeUndefined();
		expect(d.compare).toEqual({ score: 0.21 });
		const c = tileChange(d);
		expect(c).toMatchObject({ kind: "change", unit: "points", rel: null, label: "+4 points", detail: "from 21", judgment: "better" });
		expect(changeText(c as NonNullable<typeof c>)).toBe("\u2191 +4 points better, from 21");
	});

	it("a window under the sample minimum: no change, the reason names the window, and the low sample line", () => {
		for (const low_sample of [{ before: true, after: false }, { before: false, after: true }]) {
			const d = tileData(impact("kpi"), res("impact", answer({ low_sample, min_measured: 50 })));
			expect(d.value).toBe(0.25);
			expect(d.note).toBe("Low sample: under 50 measured sessions, the sample minimum.");
			expect(tileChange(d)).toMatchObject({ kind: "none", label: "No comparison", note: LOW_SAMPLE_WINDOW });
		}
		// A low sample flag on another impact metric changes nothing.
		const rate = tileData({ id: "i00002", report: "impact", kind: "kpi", metric: "pct_long", w: 1, params: { annotation: "latest", report: "satisfaction" } } as never, res("impact", answer({ before: 0.4, after: 0.5, low_sample: { before: true, after: true } })));
		expect(rate.note).toBeUndefined();
		expect(tileChange(rate)).toMatchObject({ kind: "change", label: "+10.0 pp" });
	});

	it("an impact line tile on the score keeps null days and carries the low sample line", () => {
		const d = tileData(impact("line"), res("impact", answer({ low_sample: { before: true, after: false } })));
		expect(d.buckets).toEqual(["2026-03-09", "2026-03-10", "2026-03-11"]);
		expect(d.lines).toEqual([{ key: "score", values: [0.2, null, -0.05], compare: null }]);
		expect(d.note).toBe("Low sample: under 30 measured sessions, the sample minimum.");
		expect(d.impact?.day).toBe("2026-03-10");
	});

	it("a satisfaction_series line of the score reads the score of each day, null without measured sessions, in points", () => {
		const tile = { id: "l00001", report: "satisfaction_series", kind: "line", metrics: ["score", "pct_long"], w: 2 } as never;
		const d = tileData(tile, res("satisfaction_series", { series: [{ t: "2026-03-01", score: 0.24, pct_long: 0.5 }, { t: "2026-03-02", score: null, pct_long: null }, { t: "2026-03-03", score: -0.1, pct_long: 0.3 }], granularity: "day" }));
		expect(d.lines[0]).toEqual({ key: "score", values: [0.24, null, -0.1], compare: null });
		expect(metricLabel("score")).toBe("Score");
		expect(metricFormat("score")).toBe("points");
		// Points and percent are separate scale families: the rate moves to the right axis.
		expect(lineAxes(d.lines)).toEqual({ score: "left", pct_long: "right" });
	});
});
