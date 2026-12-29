// @vitest-environment jsdom
/** Line and area tiles with several metrics: schema rules, axes as on the report pages, labels, shared page and email. */
import { describe, expect, it } from "vitest";
import { assignAxes, type MetricDef } from "../src/admin/components/MetricChart.js";
import { METRICS } from "../src/admin/components/format.js";
import { renderEmail } from "../src/dashboards/email.js";
import { renderShared } from "../src/dashboards/render.js";
import { type Dashboard, metricFamily, readDashboard, TileSchema, tileMetricsProblem } from "../src/dashboards/schema.js";
import { lineAxes, metricLabel, TABLE_TILE_COLUMNS, type TileData, tileChange, tileData, tileTitle, TRIMMED_COMPARE } from "../src/dashboards/tiles.js";

const line = (metrics: unknown, o: Record<string, unknown> = {}) => TileSchema.safeParse({ id: "abc123", report: "search_overview", kind: "line", w: 3, metrics, ...o });
const result = (data: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ report: "timeseries", range: { from: "2026-03-01", to: "2026-03-14" }, compare: "none", compareRange: null, notices: [], data, ...extra }) as never;

describe("tile metrics schema", () => {
	it("takes 1 to 4 known metrics on at most two scales, and refuses metric on a line", () => {
		expect(line(["clicks", "impressions"]).success).toBe(true);
		expect(line(["clicks", "position"]).success).toBe(true);
		expect(line(["clicks", "impressions", "ctr"]).success).toBe(true);
		// Count, percent and rank: three scales.
		expect(line(["clicks", "ctr", "position"]).success).toBe(false);
		expect(line([]).success).toBe(false);
		expect(line(["clicks", "clicks"]).success).toBe(false);
		expect(line(["visitors"]).success).toBe(false);
		expect(line(undefined, { metric: "clicks" }).success).toBe(false);
		expect(line(["clicks"], { metric: "clicks" }).success).toBe(false);
		expect(TileSchema.safeParse({ id: "abc123", report: "timeseries", kind: "line", w: 3, metrics: ["visitors", "sessions", "pageviews", "views_per_session", "bounce_rate"] }).success).toBe(false);
		expect(TileSchema.safeParse({ id: "abc123", report: "overview", kind: "kpi", w: 1, metric: "visitors", metrics: ["visitors"] }).success).toBe(false);
		expect(TileSchema.safeParse({ id: "abc123", report: "impact", kind: "line", w: 2, metrics: ["sessions", "visitors"], params: { annotation: "latest", report: "overview" } }).success).toBe(false);
	});

	it("names the refusal and the scale family", () => {
		expect(tileMetricsProblem(["clicks"])).toBeNull();
		expect(tileMetricsProblem([])).toBe("Choose at least one metric.");
		expect(tileMetricsProblem(["a", "b", "c", "d", "e"])).toBe("Up to 4 metrics at once.");
		expect(tileMetricsProblem(["clicks", "ctr", "position"])).toBe("These metrics need more than two scales.");
		expect(["clicks", "ctr", "position", "avg_duration", "revenue", "views_per_session"].map(metricFamily)).toEqual(["count", "percent", "rank", "duration", "money", "decimal"]);
	});
});

describe("tile lines", () => {
	it("reads every metric per bucket with the comparison and its dates, and titles the tile by its metrics", () => {
		const tile = TileSchema.parse({ id: "abc123", report: "timeseries", kind: "line", w: 3, metrics: ["visitors", "sessions"] });
		const series = [
			{ t: "2026-03-01", visitors: 10, sessions: 12 },
			{ t: "2026-03-02", visitors: null, sessions: 14 },
		];
		const d = tileData(tile, result({ series, compareSeries: series.map(() => ({ visitors: 8, sessions: 9 })) }, { compare: "previous", compareRange: { from: "2026-02-15", to: "2026-02-16" } }));
		expect(d.buckets).toEqual(["2026-03-01", "2026-03-02"]);
		expect(d.lines).toEqual([
			{ key: "visitors", values: [10, null], compare: [8, 8] },
			{ key: "sessions", values: [12, 14], compare: [9, 9] },
		]);
		expect(d.compareLabel).toBe("15 Feb to 16 Feb");
		expect(tileTitle(tile)).toBe("Visitors and Sessions over time");
		const cut = tileData(tile, result({ series, compareSeries: series }, { compare: "previous", compareRange: { from: "2026-02-15", to: "2026-02-16", until: "12:00" } }));
		expect(cut.compareLabel).toBe("15 Feb to 16 Feb, until 12:00");
	});

	it("a number tile whose comparison counts a whole day against today so far shows its change muted", () => {
		const tile = TileSchema.parse({ id: "abc123", report: "overview", kind: "kpi", w: 1, metric: "visitors" });
		const change = (notices: string[]) => tileChange(tileData(tile, result({ totals: { visitors: 100 }, compareTotals: { visitors: 200 } }, { compare: "previous", notices })));
		expect(change(["compare_full_day"])).toMatchObject({ label: "-50.0%", muted: true, why: "today is not over" });
		expect(change([])).toMatchObject({ label: "-50.0%", muted: false });
	});

	it("a tile that shows no change carries no notice about the comparison", () => {
		const all = ["summary", "compare_unavailable:data_start:2026-03-11", "compare_full_day", "compare_summary", "compare_segment_missing"];
		const shown = (kind: string, more: Record<string, unknown> = {}) => tileData(TileSchema.parse({ id: "abc123", report: "pages", kind, w: 1, ...more }), result({ rows: [{ key: "/", pageviews: 5 }] }, { compare: "previous", notices: all }), { changes: false }).notices;
		for (const kind of ["table", "bars", "donut"]) expect(shown(kind), kind).toEqual(["summary", "compare_segment_missing"]);
		// Number and line tiles draw the comparison; a table tile of the admin marks its figures.
		expect(shown("kpi", { report: "overview", metric: "visitors" })).toEqual(all);
		expect(shown("line", { report: "timeseries", metrics: ["visitors"], w: 3 })).toEqual(all);
		expect(tileData(TileSchema.parse({ id: "abc123", report: "pages", kind: "table", w: 1 }), result({ rows: [] }, { compare: "previous", notices: all })).notices).toEqual(all);
		expect(tileData(TileSchema.parse({ id: "abc123", report: "pages", kind: "bars", w: 1 }), result({ rows: [] }, { compare: "previous", notices: all })).notices).toEqual(["summary", "compare_segment_missing"]);
	});

	it("the email states no change for a point that is not over, with and without a comparison", () => {
		const d = { name: "D", tiles: [{ id: "l00001", report: "timeseries", kind: "line", metrics: ["visitors"], w: 3 }] } as unknown as Dashboard;
		const series = [{ t: "2026-03-13", visitors: 48 }, { t: "2026-03-14", visitors: 24 }];
		const text = (compare: boolean, open: boolean) => {
			const tile = tileData(TileSchema.parse(d.tiles[0]), result({ series, ...(compare ? { compareSeries: [{ visitors: 48 }, { visitors: 48 }] } : {}) }, { compare: compare ? "previous" : "none", ...(open ? { openBucket: "2026-03-14" } : {}) }));
			return renderEmail({ dashboard: d, tiles: [{ data: tile }], range: "7d", compare, adminUrl: "https://example.com/_emdash/admin", generatedAt: 1_773_000_000 }).text;
		};
		for (const compare of [true, false]) {
			expect(text(compare, true)).toContain("Latest: 24, previous: 48 (today is not over)");
			expect(text(compare, true)).not.toContain("50.0%");
			expect(text(compare, false)).toContain("Latest: 24, previous: 48, change: ↓ -50.0% worse");
		}
	});

	it("puts the axes where the report pages put them", () => {
		const def = (key: string): MetricDef => ({ key, label: key, format: key === "ctr" ? "percent" : "number", ...(key === "position" ? { invert: true } : {}) });
		const cases: Array<Record<string, number>> = [{ visitors: 100, sessions: 140 }, { clicks: 312, impressions: 9200 }, { clicks: 300, position: 8 }, { clicks: 30, ctr: 0.04 }, { clicks: 5, impressions: 200, ctr: 0.02 }];
		for (const c of cases) {
			const keys = Object.keys(c);
			const tiles = lineAxes(keys.map((k) => ({ key: k, values: [c[k] ?? 0], compare: null })));
			expect(tiles, keys.join()).toEqual(assignAxes(keys.map(def), (k) => c[k] ?? 0).axis);
		}
	});

	it("labels every admin card metric as the cards do, and CTR in capitals", () => {
		for (const [k, m] of Object.entries(METRICS)) expect(metricLabel(k), k).toBe(m.label);
		expect(metricLabel("ctr")).toBe("CTR");
		// The goal columns read as in the admin, and an estimate keeps its mark on shared pages and emails.
		expect(["converting", "conversion_rate", "rate", "conversion", "drop_off", "delta", "delta_pct", "overlapping_queries_pct", "overlapping_impressions_pct", "potential_clicks"].map(metricLabel)).toEqual([
			"Converting sessions",
			"Conversion rate",
			"Share of sessions",
			"Of first step",
			"Drop-off",
			"Change",
			"Change (percent)",
			"Share of queries",
			"Share of impressions",
			"Potential clicks (est.)",
		]);
	});

	it("keeps the name and the first three figures of a table tile", () => {
		const tile = TileSchema.parse({ id: "abc123", report: "channels", kind: "table", w: 3 });
		const d = tileData(tile, result({ rows: [{ key: "Direct", visitors: 1, sessions: 2, pageviews: 3, bounce_rate: 0.2, ctr: 0.1 }] }));
		expect(d.columns).toHaveLength(TABLE_TILE_COLUMNS);
		expect(d.columns).toEqual(["key", "visitors", "sessions", "pageviews"]);
	});
});

const dash = (tiles: unknown[]): Dashboard =>
	readDashboard({ id: "abcdefabcdef", site: "default", v: 1, name: "Search", tiles, defaults: { range: "30d", compare: "none", filters: [] }, viewer: { ranges: ["30d"], compare: true }, created: 1, updated: 1 });
const lines = (keys: string[], compare: boolean): TileData => ({
	kind: "line",
	metric: keys[0] ?? null,
	value: null,
	buckets: ["2026-03-01", "2026-03-02", "2026-03-03"],
	lines: keys.map((k, i) => ({ key: k, values: [10 * (i + 1), 12 * (i + 1), 9 * (i + 1)], compare: compare ? [8, 9, 7] : null })),
	rows: [],
	columns: [],
	notices: [],
	...(compare ? { compareLabel: "1 Feb to 3 Feb" } : {}),
});
const parse = (html: string) => new DOMParser().parseFromString(html, "text/html");

describe("shared page and email with several lines", () => {
	it("draws one path per metric in its own color, a right axis for a second scale, a legend and no script", () => {
		const d = dash([{ id: "l00001", report: "search_overview", kind: "line", metrics: ["clicks", "position"], w: 3 }]);
		const tile = { ...lines(["clicks", "position"], false) };
		const html = renderShared({ dashboard: d, tiles: [tile], range: "30d", compare: false, ranges: ["30d"], allowCompare: true, generatedAt: 1_773_000_000 });
		const doc = parse(html);
		const paths = [...doc.querySelectorAll("path[data-series]")];
		expect(paths.map((p) => p.getAttribute("data-series"))).toEqual(["clicks", "position"]);
		expect(new Set(paths.map((p) => p.getAttribute("stroke"))).size).toBe(2);
		expect(doc.querySelectorAll('text[text-anchor="end"]').length).toBeGreaterThan(3);
		expect(doc.querySelector(".lg")?.textContent).toContain("Position");
		expect(doc.querySelector(".caps")?.textContent).toBe("ClicksPosition");
		expect(html).not.toContain("<script");
	});

	it("shows the first two lines with a comparison and says so; the email lists every metric", () => {
		const d = dash([{ id: "l00001", report: "search_overview", kind: "line", metrics: ["clicks", "impressions", "ctr"], w: 3 }]);
		const tile = lines(["clicks", "impressions", "ctr"], true);
		const doc = parse(renderShared({ dashboard: d, tiles: [tile], range: "30d", compare: true, ranges: ["30d"], allowCompare: true, generatedAt: 1_773_000_000 }));
		expect(doc.querySelectorAll("path[data-series]")).toHaveLength(2);
		expect(doc.querySelectorAll("path[data-compare]")).toHaveLength(2);
		expect(doc.body.textContent).toContain(TRIMMED_COMPARE);
		expect(doc.querySelector(".lg")?.textContent).toContain("Dashed: 1 Feb to 3 Feb");
		const mail = renderEmail({ dashboard: d, tiles: [{ data: tile }], range: "30d", compare: true, adminUrl: "https://example.com/_emdash/admin", generatedAt: 1_773_000_000 });
		expect(mail.text).toContain("Clicks, latest: 9, previous: 7");
		expect(mail.text).toContain("Impressions, latest: 18, previous: 7");
		expect(mail.text).toContain("CTR, latest:");
		// Every metric has its own sparkline in the HTML and its trend in block characters in the text.
		const sparks = [...parse(mail.html).querySelectorAll("table.ec-spark")];
		expect(sparks).toHaveLength(3);
		for (const s of sparks) expect(s.querySelectorAll(":scope > tbody > tr > td, :scope > tr > td").length).toBe(3);
		for (const k of ["Clicks", "Impressions", "CTR"]) expect(mail.text).toContain(`${k} trend: \u2587\u2588\u2586`);
		expect(mail.html).not.toContain("<svg");
	});

	it("the email groups a daily range into weekly columns and keeps the latest week whole", () => {
		const d = dash([{ id: "l00001", report: "timeseries", kind: "line", metrics: ["visitors", "bounce_rate"], w: 3 }]);
		const buckets = Array.from({ length: 30 }, (_, i) => `2026-03-${String(i + 1).padStart(2, "0")}`);
		const tile: TileData = {
			kind: "line",
			metric: "visitors",
			value: null,
			buckets,
			granularity: "day",
			lines: [
				{ key: "visitors", values: buckets.map((_, i) => (i < 23 ? 10 : 40)), compare: null },
				{ key: "bounce_rate", values: buckets.map(() => null), compare: null },
			],
			rows: [],
			columns: [],
			notices: [],
		};
		const mail = renderEmail({ dashboard: d, tiles: [{ data: tile }], range: "30d", compare: false, adminUrl: "https://example.com/_emdash/admin", generatedAt: 1_773_000_000 });
		const doc = parse(mail.html);
		// A metric without any value draws no sparkline and prints no trend.
		const sparks = [...doc.querySelectorAll("table.ec-spark")];
		expect(sparks).toHaveLength(1);
		const heights = [...(sparks[0]?.querySelectorAll("td.ec-now") ?? [])].map((c) => Number(c.getAttribute("height")));
		expect(heights).toEqual([8, 8, 8, 8, 32]);
		expect(mail.text).toContain("Visitors trend: \u2582\u2582\u2582\u2582\u2588");
		expect(mail.text).not.toContain("Bounce rate trend");
		expect(mail.text).toContain("Bounce rate, latest: -, previous: -");
	});
});
