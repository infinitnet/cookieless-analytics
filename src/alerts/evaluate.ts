/**
 * Alert evaluation: the windows of a condition, its volume floor, the tested quantity, three valued logic over
 * groups, and the state transition that decides whether a rule notifies. Pure: it takes the figures the tick read
 * and returns results; no storage, no SQL.
 *
 * Arithmetic follows `describeChange`: a rate changes by the difference of its two printed percentages
 * (percentage points), the Search Satisfaction score by the difference of its printed points, Search position by
 * the difference in positions; counts, durations, decimals and amounts by their plain difference or percent change.
 */
import { SMALL_BASE, SMALL_COUNT } from "../charts/change.js";
import { addDays, samePeriodLastYear } from "../core/time.js";
import {
	type AlertState,
	type AlertStatus,
	type Condition,
	type ConditionReason,
	type ConditionValue,
	conditionsOf,
	type Group,
	isGroup,
	metricClass,
	type Period,
	thresholdUnit,
	type ThresholdUnit,
} from "./schema.js";

// ── Windows ─────────────────────────────────────────────────────────────────

/** The condition's window ending on `last`, and its baseline window (absent for `none`). */
export function windowsOf(c: Pick<Condition, "window" | "baseline">, last: string): { current: Period; baseline?: Period } {
	const current = { from: addDays(last, -(c.window - 1)), to: last };
	if (c.baseline === "none") return { current };
	if (c.baseline === "previous") {
		const to = addDays(current.from, -1);
		return { current, baseline: { from: addDays(to, -(c.window - 1)), to } };
	}
	if (c.baseline === "week_ago") return { current, baseline: { from: addDays(current.from, -7), to: addDays(current.to, -7) } };
	return { current, baseline: samePeriodLastYear(current) };
}

// ── Floors ──────────────────────────────────────────────────────────────────

/** Sums of money: a change test rests on the orders behind them, like a count. */
const MONEY_SUMS: ReadonlySet<string> = new Set(["revenue", "refunds", "net_revenue"]);

/**
 * The volume floor of a condition. `count`: a change test needs this many in the baseline (the metric itself, or
 * the orders behind an amount) and a change beyond the noise rule; `base`: the base a rate or average rests on needs
 * this many in each window read; `sample`: the Search Satisfaction score needs the sample minimum in each window
 * read; `none`: a value test on a count.
 */
export type FloorKind = "count" | "base" | "sample" | "none";

export function floorOf(c: Condition, minMeasured: number): { kind: FloorKind; min: number } {
	const cls = metricClass(c.signal.report, c.signal.metric);
	const change = c.test.of !== "value";
	const raise = (n: number) => Math.max(n, c.minBase ?? 0);
	if (cls === "points") return { kind: "sample", min: raise(minMeasured) };
	if (cls === "count" || (cls === "money" && MONEY_SUMS.has(c.signal.metric))) return change ? { kind: "count", min: raise(SMALL_COUNT) } : { kind: "none", min: 0 };
	return { kind: "base", min: raise(SMALL_BASE) };
}

/** The `notable` rule of counts: the change is larger than twice the square root of the two counts added up. */
export const notable = (a: number, b: number): boolean => Math.abs(a - b) > 2 * Math.sqrt(a + b);

// ── One condition ───────────────────────────────────────────────────────────

/** What the tick read for one window: the metric's value, the base it rests on, and the score's sample flag. */
export interface WindowFigures {
	value: number | null;
	/** The base: the denominator of a rate or average, the orders behind an amount, the measured sessions of the score. */
	base?: number | null | undefined;
	/** Search Satisfaction score: fewer measured sessions than the sample minimum. */
	lowSample?: boolean | undefined;
}

export interface ConditionRead {
	current: WindowFigures | null;
	baseline?: WindowFigures | null | undefined;
	/** A read that failed: `raw_only` (a window before the detailed data) or `error`. */
	failed?: "raw_only" | "error" | undefined;
}

export interface ConditionOutcome extends ConditionValue {
	result: boolean | null;
	reason?: ConditionReason | undefined;
	/** The tested quantity in its threshold unit. */
	tested: number | null;
	unit: ThresholdUnit;
	floor: { kind: FloorKind; min: number; current: number | null; baseline: number | null } | null;
}

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const r1 = (v: number) => Math.round(v * 10) / 10;
/** A rate as printed (`fmt` percent, one decimal), in percent. */
const pctPrinted = (v: number) => Math.round(v * 1000) / 10;

/** The quantity a test compares, in its threshold unit; null when it cannot be computed (a zero base for a percent). */
export function testedQuantity(c: Condition, cur: number, prev: number | null): number | null {
	const cls = metricClass(c.signal.report, c.signal.metric);
	const of = c.test.of;
	if (of === "value") return cls === "rate" ? pctPrinted(cur) : cls === "points" ? Math.round(cur * 100) : cur;
	if (prev === null) return null;
	if (of === "change_pct") return prev === 0 ? null : ((cur - prev) / Math.abs(prev)) * 100;
	if (cls === "rate") return r1(pctPrinted(cur) - pctPrinted(prev));
	if (cls === "points") return Math.round(cur * 100) - Math.round(prev * 100);
	if (cls === "position") return r1(cur - prev);
	return cur - prev;
}

export const compare = (v: number, cmp: Condition["test"]["cmp"], t: number): boolean => (cmp === "gt" ? v > t : cmp === "gte" ? v >= t : cmp === "lt" ? v < t : v <= t);

/**
 * One condition: true, false, or null (unknown) with the reason. Missing data, a failed read or a floor not met give
 * unknown. A change within the noise rule cannot make a count test true: it is unknown when the test would hold, and
 * false when it would not.
 */
export function evaluateCondition(c: Condition, read: ConditionRead, opts: { minMeasured: number }): ConditionOutcome {
	const unit = thresholdUnit(c.signal.report, c.signal.metric, c.test.of);
	const floorDef = floorOf(c, opts.minMeasured);
	const needsBaseline = c.test.of !== "value";
	const cls = metricClass(c.signal.report, c.signal.metric);
	// Position 0 means no impressions, not first place.
	const val = (w: WindowFigures | null | undefined) => (w && finite(w.value) && !(cls === "position" && w.value === 0) ? w.value : null);
	const cur = val(read.current);
	const prev = val(read.baseline);
	const baseOf = (w: WindowFigures | null | undefined) => (w && finite(w.base) ? w.base : null);
	// A count floor reads the count itself; an amount's, the orders behind it; the others, the base of each window.
	const ownCount = floorDef.kind === "count" && !MONEY_SUMS.has(c.signal.metric);
	const floor = floorDef.kind === "none" ? null : { ...floorDef, current: ownCount ? cur : baseOf(read.current), baseline: ownCount ? prev : baseOf(read.baseline) };
	const out = (result: boolean | null, reason?: ConditionReason, tested: number | null = null): ConditionOutcome => ({
		result,
		...(reason ? { reason } : {}),
		value: cur,
		previous: prev,
		...(needsBaseline ? { change: tested } : {}),
		tested,
		unit,
		floor,
	});
	if (read.failed) return out(null, read.failed);
	if (cur === null || (needsBaseline && prev === null)) return out(null, "no_data");
	// Floors: what each read window must hold.
	if (floorDef.kind === "count") {
		if ((floor?.baseline ?? 0) < floorDef.min) return out(null, "below_floor");
	} else if (floorDef.kind === "base") {
		if (floor?.current !== null && floor?.current !== undefined && floor.current < floorDef.min) return out(null, "below_floor");
		if (needsBaseline && floor?.baseline !== null && floor?.baseline !== undefined && floor.baseline < floorDef.min) return out(null, "below_floor");
	} else if (floorDef.kind === "sample") {
		const low = (w: WindowFigures | null | undefined) => w?.lowSample === true || (finite(w?.base) && (w?.base ?? 0) < floorDef.min);
		if (low(read.current) || (needsBaseline && low(read.baseline))) return out(null, "below_floor");
	}
	const tested = testedQuantity(c, cur, prev);
	if (tested === null) return out(null, "no_data");
	const holds = compare(tested, c.test.cmp, c.test.value);
	if (holds && floorDef.kind === "count" && prev !== null) {
		const [a, b] = MONEY_SUMS.has(c.signal.metric) ? [floor?.current ?? 0, floor?.baseline ?? 0] : [cur, prev];
		if (!notable(a, b)) return out(null, "noise", tested);
	}
	return out(holds, undefined, tested);
}

// ── Groups ──────────────────────────────────────────────────────────────────

/**
 * Three valued logic. AND: false if any item is false, else unknown if any is unknown, else true. OR: true if any
 * item is true, else unknown if any is unknown, else false. `results` follow `conditionsOf` order.
 */
export function combine(g: Group, results: ReadonlyArray<boolean | null>): boolean | null {
	let i = 0;
	const walk = (grp: Group): boolean | null => {
		const vals = grp.items.map((it) => (isGroup(it) ? walk(it) : (results[i++] ?? null)));
		if (grp.op === "and") return vals.includes(false) ? false : vals.includes(null) ? null : true;
		return vals.includes(true) ? true : vals.includes(null) ? null : false;
	};
	return walk(g);
}

export const statusOf = (result: boolean | null): AlertStatus => (result === true ? "firing" : result === false ? "ok" : "no_data");

// ── State transition ────────────────────────────────────────────────────────

/** Slack on a re-notify cooldown: the daily check drifts by up to one tick. */
const COOLDOWN_SLACK = 3600;

export type NoticeKind = "fired" | "reminder" | "recovered";

/**
 * The next state after an evaluation and the notice it owes, if any. Notices follow the last decided status (`ok` or
 * `firing`), which a check without a result (`no_data`) keeps: a rule notifies when it fires and its last decided
 * status was not firing; while firing, again once `cooldownDays` passed since the last notice (when above 0); on
 * `ok` after a decided `firing` only with `notifyRecovery`. So a firing rule that passes through Not enough data
 * neither notifies again nor loses its recovery notice. An evaluation over the same newest day as the last one
 * (Search days that are not final yet) changes nothing but the check time.
 */
export function transition(
	prev: AlertState | undefined,
	ev: { result: boolean | null; through: string; values: ConditionValue[]; error?: string | undefined },
	rule: { cooldownDays: number; notifyRecovery: boolean },
	now: number,
): { state: AlertState; notice: NoticeKind | null } {
	const keep = prev ? { ...(prev.pending ? { pending: prev.pending, retries: prev.retries } : {}), ...(prev.notified !== undefined ? { notified: prev.notified } : {}) } : {};
	if (prev && prev.through === ev.through && !prev.error && !ev.error) return { state: { ...prev, checked: now }, notice: null };
	const status = statusOf(ev.result);
	const was = prev?.status;
	const since = was === status && prev ? prev.since : now;
	const lastDecided = was === "no_data" ? prev?.decided : was;
	const decided = status === "no_data" ? lastDecided : status;
	const base: AlertState = { status, since, checked: now, through: ev.through, ...(decided ? { decided } : {}), values: ev.values, ...keep, ...(ev.error ? { error: ev.error } : {}) };
	let notice: NoticeKind | null = null;
	if (status === "firing") {
		if (lastDecided !== "firing") notice = "fired";
		else if (rule.cooldownDays > 0 && prev?.notified !== undefined && now - prev.notified >= rule.cooldownDays * 86_400 - COOLDOWN_SLACK) notice = "reminder";
	} else if (status === "ok" && lastDecided === "firing" && rule.notifyRecovery) notice = "recovered";
	return { state: notice ? { ...base, notified: now } : base, notice };
}

/** A whole rule from its condition outcomes: the combined result and the stored values. */
export function evaluateRule(when: Group, outcomes: readonly ConditionOutcome[]): { result: boolean | null; values: ConditionValue[] } {
	const values = outcomes.map(({ result, value, previous, change, reason }) => ({ result, value, previous, ...(change !== undefined ? { change } : {}), ...(reason ? { reason } : {}) }));
	return { result: combine(when, outcomes.map((o) => o.result)), values };
}

/** Why a rule would not notify now, or that it would. */
export function previewMessage(result: boolean | null, outcomes: readonly ConditionOutcome[]): string {
	if (result === true) return "This rule would notify now.";
	if (result === false) return "This rule would not notify now: its conditions are not met.";
	const reasons = new Set(outcomes.filter((o) => o.result === null).map((o) => o.reason));
	if (reasons.has("below_floor")) return "Not enough data: a condition rests on too few sessions, impressions or counts to judge.";
	if (reasons.has("noise")) return "Not enough data: the change is within the normal ups and downs of the counts.";
	if (reasons.has("raw_only")) return "Not enough data: a window starts before the detailed data.";
	if (reasons.has("error")) return "A condition could not be read.";
	return "Not enough data: a window has no figure yet.";
}

export { conditionsOf };
