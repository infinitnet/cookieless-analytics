/** Alert evaluation: operators and quantities, the arithmetic of `describeChange`, floors, three valued logic, state transitions. */
import { describe, expect, it } from "vitest";
import { describeChange } from "../src/charts/change.js";
import { combine, type ConditionRead, evaluateCondition, transition, windowsOf } from "../src/alerts/evaluate.js";
import type { AlertState, Condition, Group } from "../src/alerts/schema.js";

const OPTS = { minMeasured: 30 };
const cond = (over: Partial<Condition> = {}): Condition => ({ signal: { report: "overview", metric: "sessions" }, window: 7, baseline: "previous", test: { of: "change_pct", cmp: "lt", value: -30 }, ...over });
const read = (cur: number | null, prev?: number | null, base?: [number | null, number | null]): ConditionRead => ({
	current: { value: cur, ...(base ? { base: base[0] } : {}) },
	...(prev !== undefined ? { baseline: { value: prev, ...(base ? { base: base[1] } : {}) } } : {}),
});
const ev = (c: Condition, r: ConditionRead) => evaluateCondition(c, r, OPTS);

describe("alert evaluation", () => {
	it("builds the windows of each baseline, ending on the given day", () => {
		expect(windowsOf({ window: 7, baseline: "previous" }, "2026-12-02")).toEqual({ current: { from: "2026-11-26", to: "2026-12-02" }, baseline: { from: "2026-11-19", to: "2026-11-25" } });
		expect(windowsOf({ window: 1, baseline: "week_ago" }, "2026-12-02")).toEqual({ current: { from: "2026-12-02", to: "2026-12-02" }, baseline: { from: "2026-11-25", to: "2026-11-25" } });
		expect(windowsOf({ window: 28, baseline: "year" }, "2026-12-02")).toEqual({ current: { from: "2026-11-05", to: "2026-12-02" }, baseline: { from: "2025-11-05", to: "2025-12-02" } });
		expect(windowsOf({ window: 1, baseline: "none" }, "2026-12-02")).toEqual({ current: { from: "2026-12-02", to: "2026-12-02" } });
	});

	it("applies each operator to the value", () => {
		const v = (cmp: "gt" | "gte" | "lt" | "lte", value: number, cur: number) => ev(cond({ baseline: "none", test: { of: "value", cmp, value } }), read(cur)).result;
		expect([v("gt", 10, 11), v("gt", 10, 10), v("gte", 10, 10), v("gte", 10, 9)]).toEqual([true, false, true, false]);
		expect([v("lt", 10, 9), v("lt", 10, 10), v("lte", 10, 10), v("lte", 10, 11)]).toEqual([true, false, true, false]);
	});

	it("a value test on a count has no floor: zero traffic fires Recording stopped", () => {
		const stopped = cond({ window: 1, baseline: "none", test: { of: "value", cmp: "lt", value: 1 } });
		expect(ev(stopped, read(0))).toMatchObject({ result: true, tested: 0, floor: null });
		expect(ev(stopped, read(3)).result).toBe(false);
		expect(ev(stopped, read(null))).toMatchObject({ result: null, reason: "no_data" });
	});

	it("percent change of a count, with the count floor and the noise rule", () => {
		// 1,825 to 1,204: down 34.0 percent, notable.
		expect(ev(cond(), read(1204, 1825))).toMatchObject({ result: true, unit: "percent" });
		expect(ev(cond(), read(1204, 1825)).tested).toBeCloseTo(-34.03, 2);
		expect(ev(cond(), read(1500, 1825)).result).toBe(false);
		// A baseline under 30 is below the floor, whatever the change.
		expect(ev(cond(), read(2, 29))).toMatchObject({ result: null, reason: "below_floor" });
		// 40 to 26 is a 35 percent fall, but within 2 * sqrt(66): unknown, not true.
		expect(ev(cond(), read(26, 40))).toMatchObject({ result: null, reason: "noise" });
		// The noise rule never turns a false test unknown.
		expect(ev(cond(), read(39, 40)).result).toBe(false);
		// `minBase` raises the floor.
		expect(ev(cond({ minBase: 2000 }), read(1204, 1825))).toMatchObject({ result: null, reason: "below_floor" });
	});

	it("a goal conversion rate rests on the window's sessions: one of two, then none of three, is below the floor", () => {
		const goal = cond({ signal: { report: "goals", metric: "conversion_rate", params: { goal: "g1" } }, test: { of: "change_abs", cmp: "lt", value: -1 } });
		expect(ev(goal, read(0, 0.5, [3, 2]))).toMatchObject({ result: null, reason: "below_floor", floor: { kind: "base", min: 100, current: 3, baseline: 2 } });
		expect(ev(goal, read(0.04, 0.06, [500, 500]))).toMatchObject({ result: true, tested: -2 });
	});

	it("change in percentage points of a rate follows the printed figures, with the base floor in both windows", () => {
		const c = cond({ signal: { report: "overview", metric: "bounce_rate" }, test: { of: "change_abs", cmp: "gt", value: 2 } });
		// 41.04% to 43.06%: printed 41.0% and 43.1%, so +2.1 pp, as describeChange says.
		const o = ev(c, read(0.4306, 0.4104, [500, 500]));
		expect(o).toMatchObject({ result: true, tested: 2.1, unit: "pp" });
		expect(describeChange("bounce_rate", 0.4306, 0.4104, { format: "percent" }).label).toBe("+2.1 pp");
		expect(ev(c, read(0.4306, 0.4104, [500, 99]))).toMatchObject({ result: null, reason: "below_floor" });
		expect(ev(c, read(0.4306, 0.4104, [99, 500]))).toMatchObject({ result: null, reason: "below_floor" });
		// The value of a rate is tested in percent.
		expect(ev(cond({ signal: { report: "overview", metric: "bounce_rate" }, baseline: "none", test: { of: "value", cmp: "gt", value: 70 } }), read(0.712, undefined, [500, null]))).toMatchObject({ result: true, tested: 71.2 });
		// A value test checks the current window's base only.
		expect(ev(cond({ signal: { report: "overview", metric: "bounce_rate" }, baseline: "none", test: { of: "value", cmp: "gt", value: 70 } }), read(0.712, undefined, [50, null])).reason).toBe("below_floor");
	});

	it("points of the Search Satisfaction score and positions of Search position", () => {
		const score = cond({ signal: { report: "satisfaction", metric: "score" }, test: { of: "change_abs", cmp: "lt", value: -5 } });
		// 0.204 to 0.146: printed 20 and 15, so -5 points, which is not below -5.
		expect(ev(score, read(0.146, 0.204, [200, 200]))).toMatchObject({ result: false, tested: -5, unit: "points" });
		expect(ev(score, read(0.144, 0.204, [200, 200]))).toMatchObject({ result: true, tested: -6 });
		expect(describeChange("score", 0.144, 0.204, { format: "points" }).label).toBe("-6 points");
		// Under the sample minimum in either window, or flagged low sample: unknown.
		expect(ev(score, read(0.144, 0.204, [200, 29]))).toMatchObject({ result: null, reason: "below_floor" });
		expect(ev(score, { current: { value: 0.144, base: 200, lowSample: true }, baseline: { value: 0.204, base: 200 } }).reason).toBe("below_floor");
		const pos = cond({ signal: { report: "search_overview", metric: "position" }, test: { of: "change_abs", cmp: "gt", value: 2 } });
		expect(ev(pos, read(10.46, 8.2, [500, 500]))).toMatchObject({ result: true, tested: 2.3, unit: "positions" });
		expect(ev(pos, read(10.1, 8.2, [500, 500]))).toMatchObject({ result: false, tested: 1.9 });
		// Search rates need 100 impressions.
		expect(ev(pos, read(10.46, 8.2, [80, 500])).reason).toBe("below_floor");
		// Position 0 means no impressions: no data.
		expect(ev(pos, read(0, 8.2, [500, 500])).reason).toBe("no_data");
	});

	it("durations, amounts and missing or failed reads", () => {
		const dur = cond({ signal: { report: "overview", metric: "avg_duration" }, test: { of: "change_abs", cmp: "lt", value: -10 } });
		expect(ev(dur, read(50, 65, [300, 300]))).toMatchObject({ result: true, tested: -15, unit: "seconds" });
		const rev = cond({ signal: { report: "revenue", metric: "revenue" } });
		// An amount's floor counts the orders behind it.
		expect(ev(rev, read(600, 1000, [30, 80]))).toMatchObject({ result: true });
		// The noise rule reads the orders too: 40 against 60 is within 2 * sqrt(100).
		expect(ev(rev, read(600, 1000, [40, 60]))).toMatchObject({ result: null, reason: "noise" });
		expect(ev(rev, read(600, 1000, [10, 20]))).toMatchObject({ result: null, reason: "below_floor" });
		expect(ev(cond(), read(1204, null))).toMatchObject({ result: null, reason: "no_data" });
		expect(ev(cond(), { current: null, failed: "raw_only" })).toMatchObject({ result: null, reason: "raw_only" });
		expect(ev(cond({ test: { of: "change_pct", cmp: "gt", value: 10 } }), read(5, 0)).result).toBe(null);
	});

	it("three valued AND and OR, nested groups included", () => {
		const T = true;
		const F = false;
		const N = null;
		const and: Group = { op: "and", items: [cond(), cond()] };
		const or: Group = { op: "or", items: [cond(), cond()] };
		const table = (g: Group) => [[T, T], [T, F], [T, N], [F, F], [F, N], [N, N]].map((p) => combine(g, p as Array<boolean | null>));
		expect(table(and)).toEqual([T, F, N, F, F, N]);
		expect(table(or)).toEqual([T, T, T, F, N, N]);
		// A or (B and C): results follow reading order A, B, C.
		const nested: Group = { op: "or", items: [cond(), { op: "and", items: [cond(), cond()] }] };
		expect(combine(nested, [F, T, T])).toBe(T);
		expect(combine(nested, [F, T, N])).toBe(N);
		expect(combine(nested, [F, F, N])).toBe(F);
		expect(combine(nested, [T, N, N])).toBe(T);
		const andOfOr: Group = { op: "and", items: [cond(), { op: "or", items: [cond(), cond()] }] };
		expect(combine(andOfOr, [T, F, N])).toBe(N);
		expect(combine(andOfOr, [N, F, F])).toBe(F);
	});

	describe("state transitions", () => {
		const DAY = 86_400;
		const run = (states: Array<boolean | null>, rule: { cooldownDays: number; notifyRecovery: boolean }) => {
			let s: AlertState | undefined;
			const notices: Array<string | null> = [];
			states.forEach((result, i) => {
				const t = transition(s, { result, through: `2026-12-${String(i + 1).padStart(2, "0")}`, values: [] }, rule, 1_000_000 + i * DAY);
				s = t.state;
				notices.push(t.notice);
			});
			return { notices, state: s as AlertState };
		};
		it("notifies on the change to firing, never while it stays, with cooldown 0", () => {
			const r = run([false, true, true, true, false, true], { cooldownDays: 0, notifyRecovery: false });
			expect(r.notices).toEqual([null, "fired", null, null, null, "fired"]);
			// From no data to firing also notifies; no data never notifies.
			expect(run([null, true], { cooldownDays: 0, notifyRecovery: false }).notices).toEqual([null, "fired"]);
		});
		it("a firing rule that passes through Not enough data does not notify again, and still recovers", () => {
			expect(run([true, null, true, null, true], { cooldownDays: 0, notifyRecovery: false }).notices).toEqual(["fired", null, null, null, null]);
			const gap = run([true, null], { cooldownDays: 0, notifyRecovery: true });
			expect(gap.state).toMatchObject({ status: "no_data", decided: "firing" });
			expect(run([true, null, false], { cooldownDays: 0, notifyRecovery: true }).notices).toEqual(["fired", null, "recovered"]);
			expect(run([true, null, null, false], { cooldownDays: 0, notifyRecovery: true }).notices).toEqual(["fired", null, null, "recovered"]);
			// An OK rule that passes through Not enough data to firing notifies; to OK it does not recover.
			expect(run([false, null, true], { cooldownDays: 0, notifyRecovery: true }).notices).toEqual([null, null, "fired"]);
			expect(run([false, null, false], { cooldownDays: 0, notifyRecovery: true }).notices).toEqual([null, null, null]);
			// The cooldown counts from the last notice across the gap.
			expect(run([true, null, true, true], { cooldownDays: 3, notifyRecovery: false }).notices).toEqual(["fired", null, null, "reminder"]);
		});
		it("re-notifies while firing after the cooldown: 1, 3 and 7 days", () => {
			const firing = Array.from({ length: 10 }, () => true);
			expect(run(firing, { cooldownDays: 1, notifyRecovery: false }).notices).toEqual(["fired", "reminder", "reminder", "reminder", "reminder", "reminder", "reminder", "reminder", "reminder", "reminder"]);
			expect(run(firing, { cooldownDays: 3, notifyRecovery: false }).notices).toEqual(["fired", null, null, "reminder", null, null, "reminder", null, null, "reminder"]);
			expect(run(firing, { cooldownDays: 7, notifyRecovery: false }).notices).toEqual(["fired", null, null, null, null, null, null, "reminder", null, null]);
		});
		it("sends the recovery notice only when asked", () => {
			expect(run([true, false], { cooldownDays: 0, notifyRecovery: true }).notices).toEqual(["fired", "recovered"]);
			expect(run([true, false], { cooldownDays: 0, notifyRecovery: false }).notices).toEqual(["fired", null]);
			// Back to ok from no data is not a recovery.
			expect(run([null, false], { cooldownDays: 0, notifyRecovery: true }).notices).toEqual([null, null]);
		});
		it("keeps the status since, and records the last notice", () => {
			const r = run([true, true, true], { cooldownDays: 0, notifyRecovery: false });
			expect(r.state).toMatchObject({ status: "firing", since: 1_000_000, notified: 1_000_000, checked: 1_000_000 + 2 * DAY, through: "2026-12-03" });
		});
		it("waits for a new final Search day: the same newest day changes nothing but the check time", () => {
			const first = transition(undefined, { result: false, through: "2026-11-29", values: [] }, { cooldownDays: 0, notifyRecovery: false }, 100);
			const same = transition(first.state, { result: true, through: "2026-11-29", values: [] }, { cooldownDays: 0, notifyRecovery: false }, 200);
			expect(same).toEqual({ state: { ...first.state, checked: 200 }, notice: null });
			const next = transition(same.state, { result: true, through: "2026-11-30", values: [] }, { cooldownDays: 0, notifyRecovery: false }, 300);
			expect(next.notice).toBe("fired");
		});
	});
});
