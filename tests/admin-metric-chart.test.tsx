// @vitest-environment jsdom
/** Metric cards that toggle chart series: slots, refusals, axes, the component. */
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { View } from "../src/admin/components/Header.js";
import { assignAxes, HINTS, type MetricDef, MetricChart, nextSlots, seriesLimit, seriesTotals, toggleMetric } from "../src/admin/components/MetricChart.js";
import type { ReportState } from "../src/admin/api.js";
import type { QueryState } from "../src/admin/state.js";

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});
// This jsdom has no Web Storage: a small in-memory one.
beforeEach(() => {
	const m = new Map<string, string>();
	vi.stubGlobal("localStorage", { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) });
});

const M: MetricDef[] = [
	{ key: "visitors", label: "Visitors", format: "number" },
	{ key: "sessions", label: "Sessions", format: "number" },
	{ key: "pageviews", label: "Pageviews", format: "number" },
	{ key: "views_per_session", label: "Views per session", format: "decimal" },
	{ key: "bounce_rate", label: "Bounce rate", format: "percent" },
	{ key: "engaged_rate", label: "Engaged rate", format: "percent" },
	{ key: "avg_duration", label: "Avg. session duration", format: "duration" },
];
const free = { compare: false, narrow: false };

describe("slots", () => {
	it("a kept metric keeps its slot; a new one takes the lowest free slot", () => {
		expect(nextSlots({}, ["a", "b", "c"])).toEqual({ a: 0, b: 1, c: 2 });
		// b off: c stays in slot 2, so its color does not change.
		expect(nextSlots({ a: 0, b: 1, c: 2 }, ["a", "c"])).toEqual({ a: 0, c: 2 });
		// d on: slot 1 is free.
		expect(nextSlots({ a: 0, c: 2 }, ["a", "c", "d"])).toEqual({ a: 0, c: 2, d: 1 });
	});
});

describe("refusal rules", () => {
	it("toggles on and off; the last metric stays on", () => {
		expect(toggleMetric(["visitors"], "sessions", M, free)).toEqual({ selected: ["visitors", "sessions"] });
		expect(toggleMetric(["visitors", "sessions"], "visitors", M, free)).toEqual({ selected: ["sessions"] });
		expect(toggleMetric(["visitors"], "visitors", M, free)).toEqual({ refused: HINTS.last });
	});

	it("at most 4, at most 2 with a comparison or on a small screen", () => {
		expect(seriesLimit(false, false)).toBe(4);
		expect(seriesLimit(true, false)).toBe(2);
		expect(seriesLimit(false, true)).toBe(2);
		expect(toggleMetric(["visitors", "sessions", "pageviews", "bounce_rate"], "engaged_rate", M, free)).toEqual({ refused: HINTS.max });
		expect(toggleMetric(["visitors", "sessions"], "pageviews", M, { compare: true, narrow: false })).toEqual({ refused: HINTS.compare });
		expect(toggleMetric(["visitors", "sessions"], "pageviews", M, { compare: false, narrow: true })).toEqual({ refused: HINTS.narrow });
	});

	it("a third scale is refused, not drawn", () => {
		expect(toggleMetric(["visitors", "bounce_rate"], "avg_duration", M, free)).toEqual({ refused: HINTS.scales });
		expect(toggleMetric(["visitors", "bounce_rate"], "engaged_rate", M, free)).toEqual({ selected: ["visitors", "bounce_rate", "engaged_rate"] });
	});

	it("Shift or Alt click selects only that card", () => {
		expect(toggleMetric(["visitors", "bounce_rate"], "avg_duration", M, { ...free, only: true })).toEqual({ selected: ["avg_duration"] });
	});
});

describe("axis assignment", () => {
	const max = (m: Record<string, number>) => (k: string) => m[k] ?? 0;
	const def = (k: string) => M.find((m) => m.key === k) as MetricDef;
	it("one family: one left axis", () => {
		expect(assignAxes([def("visitors"), def("sessions")], max({ visitors: 100, sessions: 140 }))).toEqual({ axis: { visitors: "left", sessions: "left" } });
	});
	it("one family more than 20 times apart: the larger group moves to the right axis", () => {
		const clicks = { key: "clicks", label: "Clicks", format: "number" as const };
		const impressions = { key: "impressions", label: "Impressions", format: "number" as const };
		expect(assignAxes([clicks, impressions], max({ clicks: 312, impressions: 9200 }))).toEqual({ axis: { clicks: "left", impressions: "right" } });
	});
	it("two families: first left, second right; a small series on a shared axis gets a hint", () => {
		expect(assignAxes([def("bounce_rate"), def("visitors")], max({ bounce_rate: 0.4, visitors: 100 }))).toEqual({ axis: { bounce_rate: "left", visitors: "right" } });
		const r = assignAxes([def("visitors"), def("bounce_rate"), def("pageviews")], max({ visitors: 10, bounce_rate: 0.4, pageviews: 5000 }));
		expect(r.axis).toEqual({ visitors: "left", bounce_rate: "right", pageviews: "left" });
		expect(r.hint).toBe("Visitors is small next to Pageviews on this scale.");
	});
	it("an inverted metric is its own family", () => {
		const pos = { key: "position", label: "Position", format: "decimal" as const, invert: true };
		const vps = def("views_per_session");
		expect(toggleMetric(["visitors", "views_per_session"], "position", [...M, pos], free)).toEqual({ refused: HINTS.scales });
		expect(assignAxes([vps, pos], max({})).axis).toEqual({ views_per_session: "left", position: "right" });
	});
});

describe("seriesTotals (cards of a timeseries trend)", () => {
	const days = [
		{ t: "2026-03-01", visitors: 10, sessions: 12, pageviews: 30 },
		{ t: "2026-03-02", visitors: 5, sessions: 8, pageviews: null },
	];
	it("sums the summed counts over the buckets, and the same sums over the comparison buckets", () => {
		expect(seriesTotals(days, [{ t: "2026-02-27", visitors: 20, sessions: 0, pageviews: 15 }], "day")).toEqual({
			totals: { visitors: 15, sessions: 20, pageviews: 30 },
			compareTotals: { visitors: 20, sessions: 0, pageviews: 15 },
		});
	});
	it("leaves visitors out of hourly buckets (distinct per hour do not add up to the day), no comparison is null", () => {
		expect(seriesTotals(days, undefined, "hour")).toEqual({ totals: { sessions: 20, pageviews: 30 }, compareTotals: null });
	});
});

describe("MetricChart", () => {
	const series = ["2026-03-01", "2026-03-02", "2026-03-03"].map((t, i) => ({ t, visitors: 100 + i, sessions: 130 + i, pageviews: 300 + i, views_per_session: 2.3, bounce_rate: 0.4, engaged_rate: 0.6, avg_duration: 90 }));
	const result = (compare: boolean): ReportState => ({
		loading: false,
		error: null,
		data: {
			report: "timeseries",
			range: { from: "2026-03-01", to: "2026-03-03" },
			compare: compare ? "previous" : "none",
			compareRange: compare ? { from: "2026-02-26", to: "2026-02-28" } : null,
			notices: [],
			data: { granularity: "day", series, ...(compare ? { compareSeries: series } : {}) },
		},
	});
	/** The answer the cards come from (`overview`), cut at 12:00 unlike the whole days of the chart. */
	const cardsOf = (compare: boolean, more: Record<string, unknown> = {}) =>
		({ report: "overview", range: { from: "2026-03-01", to: "2026-03-03" }, compare: compare ? "previous" : "none", compareRange: compare ? { from: "2026-02-26", to: "2026-02-28", until: "12:00" } : null, notices: [], data: { totals: { visitors: 820, pageviews: 900 }, compareTotals: { visitors: 732, pageviews: 1000 } }, ...more }) as unknown as NonNullable<ReportState["data"]>;
	const setup = (m: string[] | undefined, compare = false, more: Record<string, unknown> = {}) => {
		const update = vi.fn();
		const state = { from: "2026-03-01", to: "2026-03-03", filters: [], compare: compare ? "previous" : "none", ...(m ? { m } : {}) } as unknown as QueryState;
		const view = { state, update, site: { id: "" }, sites: [], tz: "UTC" } as unknown as View;
		const r = render(<MetricChart id="overview" view={view} metrics={M} defaults={["visitors"]} result={result(compare)} cards={cardsOf(compare, more)} />);
		return { ...r, update };
	};
	const card = (c: HTMLElement, k: string) => c.querySelector(`[data-metric="${k}"] button`) as HTMLElement;
	const hint = (c: HTMLElement) => c.querySelector(".ca-chart-hint") as HTMLElement;

	it("cards are toggle buttons; a click adds a series through the URL and the personal default", () => {
		const { container, update } = setup(undefined);
		expect(card(container, "visitors").getAttribute("aria-pressed")).toBe("true");
		expect(card(container, "visitors").getAttribute("aria-label")).toBe("Visitors 820, up 12.0 percent, better, +88, from 732");
		expect(card(container, "sessions").getAttribute("aria-pressed")).toBe("false");
		fireEvent.click(card(container, "sessions"));
		expect(update).toHaveBeenCalledWith({ m: ["visitors", "sessions"] });
		expect(JSON.parse(window.localStorage.getItem("ca.metrics.v1") ?? "{}")).toEqual({ overview: ["visitors", "sessions"] });
	});

	it("draws the selected series with slots, a second axis, and the heading names them", () => {
		const { container } = setup(["visitors", "bounce_rate"]);
		expect(container.querySelector("h3")?.firstChild?.textContent).toBe("Visitors and Bounce rate per day");
		expect(container.querySelector('[data-series="visitors"]')).not.toBeNull();
		expect(container.querySelector('[data-series="bounce_rate"]')).not.toBeNull();
		expect(container.querySelectorAll('[data-axis="right"]')).toHaveLength(3);
		expect(container.querySelector('[data-metric="bounce_rate"]')?.getAttribute("data-slot")).toBe("1");
		expect(container.querySelector('[data-metric="bounce_rate"] .ca-kpi-chip')?.getAttribute("title")).toBe("Right axis");
	});

	it("a refused click changes nothing and says why in the fixed hint line", () => {
		const { container, update } = setup(["visitors", "bounce_rate"]);
		expect(hint(container).getAttribute("role")).toBe("status");
		fireEvent.click(card(container, "avg_duration"));
		expect(update).not.toHaveBeenCalled();
		expect(hint(container).textContent).toContain(HINTS.scales);
		expect(container.querySelector('[data-series="avg_duration"]')).toBeNull();
	});

	it("the only metric stays on", () => {
		const { container, update } = setup(undefined);
		fireEvent.click(card(container, "visitors"));
		expect(update).not.toHaveBeenCalled();
		expect(hint(container).textContent).toBe(HINTS.last);
	});

	it("comparison on with 2 selected draws their dashed lines, named by the whole days they cover", () => {
		const { container } = setup(["visitors", "sessions"], true);
		expect([...container.querySelectorAll("[data-compare]")].map((e) => e.getAttribute("data-compare"))).toEqual(["visitors", "sessions"]);
		expect(container.querySelector("[data-legend-compare]")?.textContent).toBe("Dashed lines: 26 Feb to 28 Feb");
		expect(hint(container).textContent).not.toContain(HINTS.overlay);
	});

	it("comparison on with 3 or 4 selected: every line stays, no dashed lines, the cards keep their change; Reset returns to the default", () => {
		const { container, update, getByRole } = setup(["pageviews", "visitors", "sessions", "bounce_rate"], true);
		expect(container.querySelectorAll("[data-series]")).toHaveLength(4);
		expect(container.querySelector("[data-compare]")).toBeNull();
		expect(container.querySelector("[data-legend-compare]")).toBeNull();
		expect(container.querySelector('[data-metric="visitors"] .ca-delta-main')?.textContent).toBe("\u2191+12.0% better");
		expect(hint(container).textContent).toContain(HINTS.overlay);
		fireEvent.click(getByRole("button", { name: "Reset" }));
		expect(update).toHaveBeenCalledWith({ m: undefined });
	});

	it("a third metric can be switched on under a comparison, and becomes the personal default", () => {
		const { container, update } = setup(["visitors", "sessions"], true);
		fireEvent.click(card(container, "pageviews"));
		expect(update).toHaveBeenCalledWith({ m: ["visitors", "sessions", "pageviews"] });
		expect(JSON.parse(window.localStorage.getItem("ca.metrics.v1") ?? "{}")).toEqual({ overview: ["visitors", "sessions", "pageviews"] });
	});

	it("a small screen shows the first 2; a click while trimmed changes this view only, not the personal default", () => {
		vi.stubGlobal("matchMedia", (media: string) => ({ media, matches: true, addEventListener() {}, removeEventListener() {} }));
		window.localStorage.setItem("ca.metrics.v1", JSON.stringify({ overview: ["pageviews", "visitors", "sessions", "bounce_rate"] }));
		const { container, update } = setup(undefined, true);
		expect(container.querySelectorAll("[data-series]")).toHaveLength(2);
		expect(hint(container).textContent).toContain(HINTS.trimmedNarrow);
		fireEvent.click(card(container, "visitors"));
		expect(update).toHaveBeenCalledTimes(1);
		expect(JSON.parse(window.localStorage.getItem("ca.metrics.v1") ?? "{}")).toEqual({ overview: ["pageviews", "visitors", "sessions", "bounce_rate"] });
	});

	it("the comparison line names the range of the cards, with the time it is cut at", () => {
		const { container } = setup(undefined, true);
		expect(container.querySelector(".ca-kpi-cmp")?.textContent).toBe("vs previous period (26 Feb to 28 Feb, until 12:00)");
	});

	it.each([
		["day", ["2026-03-19", "2026-03-20"], "today is not over"],
		["hour", ["2026-03-20 11", "2026-03-20 12"], "this hour is not over"],
		["week", ["2026-03-09", "2026-03-16"], "this week is not over"],
	])("the %s that is not over shows its earlier value without a change; the one before keeps its change", (granularity, buckets, why) => {
		const point = (t: string | undefined, visitors: number) => ({ t, visitors });
		const data = { ...result(true).data, openBucket: buckets[1], data: { granularity, series: [point(buckets[0], 96), point(buckets[1], 24)], compareSeries: [point("a", 48), point("b", 48)] } } as unknown as ReportState["data"];
		const view = { state: { from: "2026-03-19", to: "2026-03-20", filters: [], compare: "previous" }, update: vi.fn(), site: { id: "" }, sites: [], tz: "UTC" } as unknown as View;
		const { container } = render(<MetricChart id="overview" view={view} metrics={M} defaults={["visitors"]} result={{ loading: false, error: null, data }} />);
		const plot = container.querySelector(".ca-plot") as HTMLElement;
		const at = (key: string) => (fireEvent.keyDown(plot, { key }), container.querySelector(".ca-tip-cmp")?.textContent);
		expect(at("End")).toBe(`26 Feb to 28 Feb: 48 (${why})`);
		expect(container.querySelector(".ca-tip .ca-delta")).toBeNull();
		expect(container.querySelector(".ca-chart [role=status]")?.textContent).toContain(`Visitors 48 (${why})`);
		expect(at("Home")).toContain("+100.0%");
		expect(container.querySelector(".ca-chart [role=status]")?.textContent).not.toContain("not over");
	});

	it("compare_full_day: every card change is muted and the line says why", () => {
		const { container } = setup(undefined, true, { compareRange: { from: "2026-02-26", to: "2026-02-28" }, notices: ["compare_full_day"] });
		const mark = container.querySelector('[data-metric="visitors"] .ca-delta');
		expect([mark?.getAttribute("data-muted"), mark?.getAttribute("data-judge")]).toEqual(["true", null]);
		expect(mark?.querySelector(".ca-delta-main")?.textContent).toBe("\u2191+12.0% better, today is not over");
		expect(container.querySelector(".ca-kpi-cmp")?.textContent).toMatch(/^vs previous period \(26 Feb to 28 Feb\)\. Today is not over, but the last day/);
	});

	it("no comparable period: no change on the cards, and the reason in place of the comparison line", () => {
		const { container } = setup(undefined, true, { compareRange: null, notices: ["compare_unavailable:data_start:2026-02-06"], data: { totals: { visitors: 820 } } });
		expect(container.querySelector(".ca-kpi-value")?.textContent).toBe("820");
		expect(container.querySelector(".ca-delta")).toBeNull();
		expect(container.querySelector(".ca-kpi-cmp")?.textContent).toBe("Data starts on 6 Feb 2026, so there is no complete earlier period to compare with.");
	});

	it("without a comparison the line offers one, and a trend that sums its cards shows no empty change", () => {
		const { getByRole, update } = setup(undefined, false, { data: { totals: { visitors: 820 } } });
		fireEvent.click(getByRole("button", { name: "Compare with previous period" }));
		expect(update).toHaveBeenCalledWith({ compare: "previous", tables: false });
		cleanup();
		const view = { state: { from: "2026-03-01", to: "2026-03-03", filters: [], compare: "none" }, update, site: { id: "" }, sites: [], tz: "UTC" } as unknown as View;
		const { container } = render(<MetricChart id="pages" view={view} metrics={M.slice(0, 2)} defaults={["visitors"]} result={result(false)} />);
		expect(container.querySelector('[data-metric="visitors"] .ca-kpi-value')?.textContent).toBe("303");
		expect(container.textContent).not.toContain("No comparison");
	});

	it("Shift click on a card selects only it; the legend toggles too", () => {
		const { container, update, getByRole } = setup(["visitors", "sessions"]);
		fireEvent.click(card(container, "pageviews"), { shiftKey: true });
		expect(update).toHaveBeenLastCalledWith({ m: ["pageviews"] });
		fireEvent.click(getByRole("button", { name: "Sessions" }));
		expect(update).toHaveBeenLastCalledWith({ m: undefined });
	});
});
