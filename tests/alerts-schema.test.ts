/** Alert rule schema: presets, limits, quantities per metric class, baselines, recipients, sentences. */
import { describe, expect, it } from "vitest";
import {
	ALERT_MESSAGES,
	ALERT_METRICS,
	ALERT_PRESETS,
	ALERT_STATEMENT_BUDGET,
	ALERT_TICK_OVERHEAD,
	AlertError,
	AlertInputSchema,
	type Condition,
	checkBudget,
	conditionSentence,
	conditionStatements,
	conditionsOf,
	fromPreset,
	type Group,
	MAX_ALERT_CONDITIONS,
	metricClass,
	parseAlertDraft,
	parseAlertInput,
	quantitiesFor,
	readAlert,
	ruleSentence,
	ruleStatements,
	testWords,
	thresholdUnit,
} from "../src/alerts/schema.js";

const cond = (over: Partial<Condition> = {}): Condition => ({ signal: { report: "overview", metric: "sessions" }, window: 7, baseline: "previous", test: { of: "change_pct", cmp: "lt", value: -30 }, ...over });
const rule = (when: Group, over: Record<string, unknown> = {}) => ({ name: "Rule", when, recipients: ["ops@example.com"], ...over });
const code = (f: () => unknown) => {
	try {
		f();
		return null;
	} catch (e) {
		return e instanceof AlertError ? e.code : String(e);
	}
};
const msg = (f: () => unknown) => {
	try {
		f();
		return "";
	} catch (e) {
		return (e as Error).message;
	}
};

describe("alert schema", () => {
	it("every preset parses once its goal or funnel is filled in", () => {
		expect(ALERT_PRESETS.map((p) => p.id)).toEqual([
			"traffic_drop",
			"traffic_surge",
			"recording_stopped",
			"goal_conversion_drop",
			"funnel_drop_off_rise",
			"search_clicks_drop",
			"search_position_worse",
			"satisfaction_score_down",
			"not_found_surge",
			"revenue_drop",
		]);
		for (const p of ALERT_PRESETS) {
			const input = fromPreset(p.id, { recipients: ["ops@example.com"], goal: "g1", funnel: "f1" });
			expect(() => parseAlertInput(input), p.id).not.toThrow();
			expect(parseAlertInput(input).name).toBe(p.label);
		}
		// Without its goal, the goal preset is refused with the editor's message.
		expect(msg(() => parseAlertInput(fromPreset("goal_conversion_drop", { recipients: ["a@example.com"] })))).toContain("Pick a goal.");
		expect(msg(() => parseAlertInput(fromPreset("funnel_drop_off_rise", { recipients: ["a@example.com"] })))).toContain("Pick a funnel.");
	});

	it("Recording stopped is a value test on sessions with no baseline", () => {
		const p = ALERT_PRESETS.find((x) => x.id === "recording_stopped");
		expect(conditionsOf(p?.rule.when as Group)).toEqual([{ signal: { report: "overview", metric: "sessions" }, window: 1, baseline: "none", test: { of: "value", cmp: "lt", value: 1 } }]);
		const surge = ALERT_PRESETS.find((x) => x.id === "traffic_surge");
		expect(surge?.label).toBe("Traffic surge");
		expect(ALERT_PRESETS.find((x) => x.id === "not_found_surge")?.label).toBe("Not found pages surge");
		expect(conditionsOf(surge?.rule.when as Group)[0]).toMatchObject({ window: 1, baseline: "week_ago", test: { of: "change_pct", cmp: "gt", value: 100 } });
	});

	it("limits the conditions, the depth and the filters", () => {
		const seven = { op: "and" as const, items: Array.from({ length: 7 }, () => cond({ baseline: "none", test: { of: "value", cmp: "lt", value: 1 } })) };
		expect(code(() => parseAlertInput(rule(seven)))).toBe("invalid_alert");
		// Six in two groups (three plus a nested three) is the most; seven across a nested group is refused.
		const nested = (n: number) => ({ op: "or" as const, items: [cond({ baseline: "none", test: { of: "value", cmp: "lt", value: 1 } }), { op: "and" as const, items: Array.from({ length: n }, () => cond({ baseline: "none", test: { of: "value", cmp: "lt", value: 1 } })) }] });
		expect(code(() => parseAlertInput(rule(nested(MAX_ALERT_CONDITIONS - 1))))).toBe(null);
		expect(msg(() => parseAlertInput(rule(nested(MAX_ALERT_CONDITIONS))))).toContain(`at most ${MAX_ALERT_CONDITIONS} conditions`);
		// A group inside a nested group: depth three.
		const deep = { op: "and" as const, items: [{ op: "or" as const, items: [{ op: "and" as const, items: [cond()] }] }] };
		expect(code(() => parseAlertInput(rule(deep as unknown as Group)))).toBe("invalid_alert");
		const filters = Array.from({ length: 6 }, (_, i) => ({ dim: "country", op: "is", values: [`C${i}`] }));
		expect(code(() => parseAlertInput(rule({ op: "and", items: [cond({ signal: { report: "overview", metric: "sessions", filters: filters.slice(0, 5) as never } })] })))).toBe(null);
		expect(code(() => parseAlertInput(rule({ op: "and", items: [cond({ signal: { report: "overview", metric: "sessions", filters: filters as never } })] })))).toBe("invalid_alert");
		expect(code(() => parseAlertInput(rule({ op: "and", items: [] })))).toBe("invalid_alert");
	});

	it("allows several nested groups on the one nested level, each holding conditions only", () => {
		const v = cond({ baseline: "none", test: { of: "value", cmp: "lt", value: 1 } });
		const two: Group = { op: "or", items: [{ op: "and", items: [v, v] }, { op: "and", items: [v, v] }, v] };
		expect(code(() => parseAlertInput(rule(two)))).toBe(null);
		expect(ruleSentence({ when: two })).toBe(
			"(Sessions below 1 in the last 7 days, and Sessions below 1 in the last 7 days), (Sessions below 1 in the last 7 days, and Sessions below 1 in the last 7 days), or Sessions below 1 in the last 7 days.",
		);
	});

	it("refuses an event's rate with its own message: the event narrows the sessions, so the rate is always 100%", () => {
		expect(ALERT_METRICS.events).not.toContain("rate");
		expect(ALERT_METRICS.events).toEqual(["events", "sessions"]);
		const rate = cond({ signal: { report: "events", metric: "rate", params: { key: "signup" } }, baseline: "none", test: { of: "value", cmp: "lt", value: 50 } });
		expect(msg(() => parseAlertInput(rule({ op: "and", items: [rate] })))).toBe(`when.items.0.signal.metric: ${ALERT_MESSAGES.eventRate}`);
		expect(code(() => parseAlertDraft(rule({ op: "and", items: [rate] })))).toBe("invalid_alert");
		expect(code(() => parseAlertInput(rule({ op: "and", items: [{ ...rate, signal: { ...rate.signal, metric: "sessions" } }] })))).toBe(null);
	});

	it("charges each regex filter once per window read, and no other filter", () => {
		const f = (op: string) => ({ dim: "page", op, values: ["^/a"] });
		const with_ = (filters: unknown[], baseline: Condition["baseline"] = "previous") => conditionStatements(cond({ baseline, signal: { report: "overview", metric: "sessions", filters: filters as never } }));
		const plain = with_([]);
		expect(with_([f("contains"), f("prefix"), f("is")])).toBe(plain);
		expect(with_([f("regex")])).toBe(plain + 2);
		expect(with_([f("regex"), f("not_regex"), f("contains")])).toBe(plain + 4);
		expect(with_([f("regex"), f("not_regex")], "none") - with_([], "none")).toBe(2);
		// A rule the regex filters push over the budget is refused on save, and the message names them.
		const heavy = cond({ signal: { report: "overview", metric: "sessions", filters: [f("regex"), f("regex"), f("regex"), f("regex"), f("regex")] as never } });
		expect(code(() => parseAlertInput(rule({ op: "and", items: [heavy, heavy] })))).toBe("alert_over_budget");
		expect(msg(() => parseAlertInput(rule({ op: "and", items: [heavy, heavy] })))).toContain("use fewer regex filters");
		expect(code(() => parseAlertInput(rule({ op: "and", items: [heavy] })))).toBe(null);
	});

	it("offers the quantities of each metric class and refuses the rest", () => {
		expect(metricClass("overview", "sessions")).toBe("count");
		expect(metricClass("overview", "bounce_rate")).toBe("rate");
		expect(metricClass("satisfaction", "score")).toBe("points");
		expect(metricClass("search_overview", "position")).toBe("position");
		expect(metricClass("overview", "avg_duration")).toBe("duration");
		expect(metricClass("revenue", "aov")).toBe("money");
		expect(metricClass("funnels", "drop_off")).toBe("rate");
		expect(metricClass("not_found", "hits")).toBe("count");
		expect(quantitiesFor("overview", "sessions")).toEqual(["value", "change_pct", "change_abs"]);
		for (const [report, metric] of [["overview", "bounce_rate"], ["satisfaction", "score"], ["search_overview", "position"], ["goals", "conversion_rate"]] as const) expect(quantitiesFor(report, metric)).toEqual(["value", "change_abs"]);
		// A rate refuses a percent change, the score too.
		expect(code(() => parseAlertInput(rule({ op: "and", items: [cond({ signal: { report: "overview", metric: "bounce_rate" } })] })))).toBe("invalid_alert");
		expect(msg(() => parseAlertInput(rule({ op: "and", items: [cond({ signal: { report: "satisfaction", metric: "score" } })] })))).toContain("cannot be tested on that quantity");
		expect(code(() => parseAlertInput(rule({ op: "and", items: [cond({ signal: { report: "satisfaction", metric: "score" }, test: { of: "change_abs", cmp: "lt", value: -5 } })] })))).toBe(null);
		// Units of the threshold follow the class.
		expect(thresholdUnit("overview", "bounce_rate", "value")).toBe("percent");
		expect(thresholdUnit("overview", "bounce_rate", "change_abs")).toBe("pp");
		expect(thresholdUnit("satisfaction", "score", "change_abs")).toBe("points");
		expect(thresholdUnit("search_overview", "position", "change_abs")).toBe("positions");
		expect(thresholdUnit("overview", "sessions", "change_pct")).toBe("percent");
	});

	it("allows no baseline only for a value test and refuses a year back for detailed-only signals", () => {
		expect(msg(() => parseAlertInput(rule({ op: "and", items: [cond({ baseline: "none" })] })))).toContain("can only check the value");
		expect(code(() => parseAlertInput(rule({ op: "and", items: [cond({ baseline: "none", test: { of: "value", cmp: "lt", value: 1 } })] })))).toBe(null);
		expect(code(() => parseAlertInput(rule({ op: "and", items: [cond({ baseline: "year" })] })))).toBe(null);
		for (const signal of [{ report: "satisfaction", metric: "pct_long" }, { report: "funnels", metric: "sessions", params: { funnel: "f1", key: "2" } }, { report: "not_found", metric: "hits" }] as const)
			expect(msg(() => parseAlertInput(rule({ op: "and", items: [cond({ signal: signal as never, baseline: "year", test: { of: "change_abs", cmp: "gt", value: 1 } })] }))), signal.report).toContain("a year earlier");
	});

	it("refuses an unknown metric, a missing row and a bad funnel step", () => {
		expect(msg(() => parseAlertInput(rule({ op: "and", items: [cond({ signal: { report: "overview", metric: "clicks" } })] })))).toContain("not offered for that report");
		expect(msg(() => parseAlertInput(rule({ op: "and", items: [cond({ signal: { report: "channels", metric: "sessions" } })] })))).toContain("Pick the row");
		expect(msg(() => parseAlertInput(rule({ op: "and", items: [cond({ signal: { report: "funnels", metric: "sessions", params: { funnel: "f1", key: "7" } } })] })))).toContain("funnel step");
		expect(code(() => parseAlertInput(rule({ op: "and", items: [cond({ signal: { report: "not_found", metric: "hits", params: { key: "/old/" } } })] })))).toBe(null);
		expect(code(() => parseAlertInput(rule({ op: "and", items: [cond({ signal: { report: "users" as never, metric: "sessions" } })] })))).toBe("invalid_alert");
	});

	it("validates recipients like the scheduled email: 1 to 5 plain addresses; drafts may have none", () => {
		const when: Group = { op: "and", items: [cond()] };
		expect(code(() => parseAlertInput(rule(when, { recipients: [] })))).toBe("invalid_alert");
		expect(code(() => parseAlertInput(rule(when, { recipients: Array.from({ length: 6 }, (_, i) => `u${i}@example.com`) })))).toBe("invalid_alert");
		expect(msg(() => parseAlertInput(rule(when, { recipients: ["Ops <ops@example.com>"] })))).toContain("plain email address");
		expect(code(() => parseAlertInput(rule(when, { recipients: ["a@example.com", "b@example.org"] })))).toBe(null);
		expect(parseAlertDraft({ name: "Draft", when }).recipients).toEqual([]);
		// Name: 1 to 80 characters, no control characters.
		expect(code(() => parseAlertInput(rule(when, { name: "" })))).toBe("invalid_alert");
		expect(code(() => parseAlertInput(rule(when, { name: "x".repeat(81) })))).toBe("invalid_alert");
		expect(code(() => parseAlertInput(rule(when, { name: "a\u0007b" })))).toBe("invalid_alert");
		// Defaults: enabled, cooldown 0, no recovery notice.
		expect(AlertInputSchema.parse(rule(when))).toMatchObject({ enabled: true, cooldownDays: 0, notifyRecovery: false });
		expect(code(() => parseAlertInput(rule(when, { cooldownDays: 2 })))).toBe("invalid_alert");
	});

	it("refuses a rule whose estimated statements exceed one tick", () => {
		const withBase = (n: number): Group => ({ op: "and", items: Array.from({ length: n }, () => cond()) });
		const fits = [1, 2, 3, 4, 5, 6].filter((n) => ALERT_TICK_OVERHEAD + ruleStatements(withBase(n)) <= ALERT_STATEMENT_BUDGET);
		expect(fits.length).toBeGreaterThan(0);
		const over = withBase(Math.max(...fits) + 1);
		expect(code(() => checkBudget(over))).toBe("alert_over_budget");
		expect(code(() => parseAlertInput(rule(over)))).toBe("alert_over_budget");
		// Six value tests without a baseline fit.
		expect(code(() => parseAlertInput(rule({ op: "or", items: Array.from({ length: 6 }, () => cond({ baseline: "none", test: { of: "value", cmp: "lt", value: 1 } })) })))).toBe(null);
	});

	it("reads stored records and refuses an unknown version", () => {
		const stored = { id: "abcdefabcdef", site: "default", v: 1, name: "R", enabled: true, when: { op: "and", items: [cond()] }, cooldownDays: 0, notifyRecovery: false, recipients: ["a@example.com"], created: 1, updated: 1, next: 5 };
		expect(readAlert(stored).id).toBe("abcdefabcdef");
		expect(code(() => readAlert({ ...stored, v: 2 }))).toBe("unknown_version");
		expect(code(() => readAlert({ ...stored, extra: 1 }))).toBe("invalid_alert");
	});

	it("says the rule as a sentence", () => {
		expect(conditionSentence(cond())).toBe("Sessions fell by more than 30% in the last 7 days compared with the 7 days before");
		expect(testWords(cond())).toBe("falls by more than 30%");
		expect(testWords(cond({ test: { of: "change_pct", cmp: "gt", value: 100 } }))).toBe("rises by more than 100%");
		expect(testWords(cond({ baseline: "none", test: { of: "value", cmp: "lt", value: 1 } }))).toBe("is below 1");
		expect(testWords(cond({ signal: { report: "overview", metric: "bounce_rate" }, test: { of: "change_abs", cmp: "gte", value: 2 } }))).toBe("rises by at least 2 pp");
		expect(testWords(cond({ signal: { report: "satisfaction", metric: "score" }, test: { of: "change_abs", cmp: "lt", value: -5 } }))).toBe("falls by more than 5 points");
		expect(testWords(cond({ signal: { report: "search_overview", metric: "position" }, test: { of: "change_abs", cmp: "gt", value: 2 } }))).toBe("rises by more than 2 positions");
		expect(testWords(cond({ test: { of: "change_pct", cmp: "gt", value: -10 } }))).toBe("changes by more than -10%");
		const two: Group = { op: "and", items: [cond(), cond({ signal: { report: "search_overview", metric: "clicks" }, test: { of: "change_pct", cmp: "lt", value: -20 } })] };
		expect(ruleSentence({ when: two })).toBe(
			"Sessions fell by more than 30% in the last 7 days compared with the 7 days before, and Search clicks fell by more than 20% in the last 7 days compared with the 7 days before.",
		);
		const goal: Group = { op: "or", items: [cond({ signal: { report: "goals", metric: "completions", params: { goal: "g1" } } }), { op: "and", items: [cond({ window: 1, baseline: "none", test: { of: "value", cmp: "lt", value: 1 } }), cond({ window: 1, baseline: "week_ago" })] }] };
		expect(ruleSentence({ when: goal }, { goals: new Map([["g1", "Signup"]]) })).toBe(
			"Goal completions of Signup fell by more than 30% in the last 7 days compared with the 7 days before, or (Sessions below 1 yesterday, and Sessions fell by more than 30% yesterday compared with the same weekday a week earlier).",
		);
		expect(ruleSentence({ when: { op: "and", items: [cond({ signal: { report: "satisfaction", metric: "score" }, test: { of: "change_abs", cmp: "lt", value: -5 } })] } })).toContain("Search Satisfaction score");
	});
});
