/**
 * Alert rules: the stored record, its limits, the presets of the editor and the rule as a sentence. Pure zod and
 * constants with no SQL and no host code, so the admin bundle imports it beside the server routes and the tick.
 *
 * A rule is one group of conditions (`and` or `or`) with at most one nested group level. A condition reads one
 * signal (a metric of a report, in the vocabulary of annotation targets plus funnel steps and not found pages) over
 * a window of complete days, optionally against a baseline window, and tests the value, the percent change or the
 * change in the metric's own unit against a threshold.
 */
import { z } from "zod";
import { MONEY_KEYS, metricFormat, Recipient } from "../dashboards/schema.js";
import { MAIL_MAX_RECIPIENTS } from "../dashboards/limits.js";
import { metricLabel } from "../dashboards/tiles.js";
import { FilterSchema, type Filter, PROP_KEY_RE } from "../query/filters.js";
import { IMPACT_KEY_DIM, IMPACT_METRICS, IMPACT_REPORTS } from "../query/reports/seo-copy.js";

// ── Limits ──────────────────────────────────────────────────────────────────

export const MAX_ALERTS_PER_SITE = 10;
/**
 * Rules of one install across its sites: one page of the host's storage query (`limit` 100), so the tick, the list
 * and a site delete read every rule with one statement and filter in memory. The collection declares no index.
 */
export const MAX_ALERTS_PER_INSTALL = 100;
export const MAX_ALERT_CONDITIONS = 6;
/** The top group plus one nested level. */
export const MAX_ALERT_DEPTH = 2;
export const MAX_ALERT_FILTERS = 5;
export const MAX_ALERT_RECIPIENTS = MAIL_MAX_RECIPIENTS;
export const ALERT_NAME_MAX = 80;
/** Statements one tick (and one preview) may spend: reports, plugin storage and KV reads all count. */
export const ALERT_STATEMENT_BUDGET = 36;
/** Hour of the day (site timezone) from which a rule is due; the hourly tick at minute 40 picks it up. */
export const ALERT_DUE_HOUR = 7;
/** Statements one window read of a signal is charged before it starts (the lean report run and its lookups). */
export const ALERT_READ_STATEMENTS = 4;
/** Extra statement of a Search signal: the newest final Search day. */
export const ALERT_SEARCH_STATEMENTS = 1;
/** Extra statement of each regex filter (`regex`, `not_regex`) per window read: its distinct values are read to expand it. */
export const ALERT_REGEX_STATEMENTS = 1;
/**
 * Statements of a rule outside its signals: the guarded write of its record, and after a notice the guarded write of
 * its send state (the tick holds that second one back for every rule that owes a notice).
 */
export const ALERT_RULE_OVERHEAD = 2;
/**
 * Statements of a tick before any rule: the read of every rule (one page, `MAX_ALERTS_PER_INSTALL`), the lock's read,
 * write and delete, and the reads every report run of the tick shares (goals, the detailed window state).
 */
export const ALERT_TICK_OVERHEAD = 8;
/** Messages one tick sends at most, like the mail tick; the other recipients wait for the next tick. */
export const ALERT_MAX_EMAILS_PER_TICK = MAIL_MAX_RECIPIENTS;

export const ALERT_WINDOWS = [1, 7, 14, 28] as const;
export type AlertWindow = (typeof ALERT_WINDOWS)[number];
export const ALERT_BASELINES = ["none", "previous", "week_ago", "year"] as const;
export type AlertBaseline = (typeof ALERT_BASELINES)[number];
export const ALERT_QUANTITIES = ["value", "change_pct", "change_abs"] as const;
export type AlertQuantity = (typeof ALERT_QUANTITIES)[number];
export const ALERT_CMPS = ["gt", "gte", "lt", "lte"] as const;
export type AlertCmp = (typeof ALERT_CMPS)[number];
/** Days before a rule that keeps firing notifies again; 0 notifies once, and again only after it recovered. */
export const ALERT_COOLDOWNS = [0, 1, 3, 7] as const;
export type AlertCooldown = (typeof ALERT_COOLDOWNS)[number];
export const ALERT_STATUSES = ["ok", "firing", "no_data"] as const;
export type AlertStatus = (typeof ALERT_STATUSES)[number];

// ── Signals ─────────────────────────────────────────────────────────────────

/** Reports a condition can read: the annotation target reports, funnel steps and not found pages. */
export const ALERT_REPORTS = [...IMPACT_REPORTS, "funnels", "not_found"] as const;
export type AlertReport = (typeof ALERT_REPORTS)[number];

/**
 * Metric keys per signal report. An event's `rate` is left out: the row's own key filter narrows the sessions to
 * those with the event, so its share of them is always 100 percent.
 */
export const ALERT_METRICS: Readonly<Record<AlertReport, readonly string[]>> = {
	...IMPACT_METRICS,
	events: IMPACT_METRICS.events.filter((m) => m !== "rate"),
	funnels: ["sessions", "conversion", "drop_off"],
	not_found: ["hits"],
};

/** Signals read from detailed rows only: no daily summaries, so a baseline a year back is refused. */
export const RAW_ONLY_SIGNALS: ReadonlySet<string> = new Set(["satisfaction", "funnels", "not_found"]);

export const isSearchSignal = (s: Pick<Signal, "report">): boolean => s.report.startsWith("search_");

/**
 * Class of a metric, which decides the quantities it offers and the unit of a threshold: counts, durations, decimals
 * and amounts offer all three; rates offer the value and the change in percentage points; the Search Satisfaction
 * score offers the value and the change in points; Search position the value and the change in positions.
 */
export type MetricClass = "count" | "rate" | "points" | "position" | "duration" | "decimal" | "money";

export function metricClass(report: string, metric: string): MetricClass {
	if (metric === "position") return "position";
	if (report === "satisfaction" && metric === "score") return "points";
	if (report === "funnels") return metric === "sessions" ? "count" : "rate";
	if (MONEY_KEYS.has(metric)) return "money";
	const f = metricFormat(metric);
	if (f === "percent") return "rate";
	if (f === "duration" || f === "decimal") return f;
	if (f === "points") return "points";
	return "count";
}

export function quantitiesFor(report: string, metric: string): readonly AlertQuantity[] {
	const c = metricClass(report, metric);
	return c === "rate" || c === "points" || c === "position" ? ["value", "change_abs"] : ALERT_QUANTITIES;
}

/** The window's default baseline: the same weekday a week earlier for one day, else the window right before. */
export const defaultBaseline = (window: number): AlertBaseline => (window === 1 ? "week_ago" : "previous");

/**
 * Unit of `test.value`, which is always in display units: percent for a rate value, percentage points for a rate
 * change, points for the score, positions, seconds, the amount, or a plain count; `percent` for a percent change.
 */
export type ThresholdUnit = "count" | "percent" | "pp" | "points" | "positions" | "seconds" | "decimal" | "amount";

export function thresholdUnit(report: string, metric: string, of: AlertQuantity): ThresholdUnit {
	if (of === "change_pct") return "percent";
	const c = metricClass(report, metric);
	if (c === "rate") return of === "value" ? "percent" : "pp";
	if (c === "points") return "points";
	if (c === "position") return "positions";
	if (c === "duration") return "seconds";
	if (c === "money") return "amount";
	return c === "decimal" ? "decimal" : "count";
}

// ── Records ─────────────────────────────────────────────────────────────────

export interface SignalParams {
	/** The row of a row report (a channel, a page, an event, a query), the step number of a funnel, or a not found path. */
	key?: string | undefined;
	/** Goal record id (`goals`). */
	goal?: string | undefined;
	/** Funnel record id (`funnels`). */
	funnel?: string | undefined;
	source?: "all" | "google" | "bing" | undefined;
	prop?: string | undefined;
	currency?: string | undefined;
}

export interface Signal {
	report: AlertReport;
	metric: string;
	params?: SignalParams | undefined;
	filters?: Filter[] | undefined;
	/** Segment record id of the site. */
	segment?: string | undefined;
}

export interface Condition {
	signal: Signal;
	/** Complete days in the site timezone, ending yesterday (or the newest final Search day). */
	window: AlertWindow;
	baseline: AlertBaseline;
	test: { of: AlertQuantity; cmp: AlertCmp; value: number };
	/** Raises the volume floor of this condition (the base a rate rests on, the baseline count of a change test). */
	minBase?: number | undefined;
}

export interface Group {
	op: "and" | "or";
	items: Array<Condition | Group>;
}

export const isGroup = (x: Condition | Group): x is Group => "op" in x;

/** One condition's figures as last checked (the list and the email read them). */
export interface ConditionValue {
	result: boolean | null;
	value: number | null;
	previous: number | null;
	/** The tested change in its unit (percent or the metric's own unit), when a change is tested. */
	change?: number | null | undefined;
	reason?: ConditionReason | undefined;
}

export type ConditionReason = "no_data" | "below_floor" | "noise" | "error" | "raw_only" | "search_not_final";

export interface AlertState {
	status: AlertStatus;
	/** Epoch seconds the status began. */
	since: number;
	/** Epoch seconds of the last evaluation. */
	checked: number;
	/** Newest day the last evaluation covered (the newest end day of its conditions). */
	through?: string | undefined;
	/** Epoch seconds of the last notice sent for this rule. */
	notified?: number | undefined;
	/** The last status a check decided (`ok` or `firing`); a check without a result keeps it. */
	decided?: "ok" | "firing" | undefined;
	/** One entry per condition in reading order (depth first). */
	values?: ConditionValue[] | undefined;
	error?: string | undefined;
	/** Recipients whose notice failed; retried on the next ticks. */
	pending?: string[] | undefined;
	retries?: number | undefined;
}

export interface AlertRule {
	id: string;
	site: string;
	v: 1;
	name: string;
	enabled: boolean;
	when: Group;
	cooldownDays: AlertCooldown;
	notifyRecovery: boolean;
	recipients: string[];
	created: number;
	updated: number;
	/** Next due time, epoch seconds; absent while paused. A plain field: the tick filters and sorts it in memory. */
	next?: number | undefined;
	state?: AlertState | undefined;
}

export const ALERT_MESSAGES = {
	metric: "This metric is not offered for that report.",
	eventRate: "An event's rate is always 100% in an alert, because the event narrows the sessions it is a share of. Test the event count or its sessions instead.",
	installRules: `An install has at most ${MAX_ALERTS_PER_INSTALL} alert rules across all its sites.`,
	budgetRun: `Reading this rule took more than the ${ALERT_STATEMENT_BUDGET} queries one check allows. Remove a condition, test some without a baseline, or use fewer regex filters.`,
	key: "Pick the row to measure (a channel, a page, an event or a query).",
	goal: "Pick a goal.",
	funnel: "Pick a funnel.",
	step: "Pick the funnel step (1 to 6).",
	quantity: "This metric cannot be tested on that quantity: rates, the Search Satisfaction score and Search position offer the value and the change in their own unit.",
	none: "A test without a baseline can only check the value.",
	year: "This signal is read from detailed data only, so it cannot compare with a year earlier.",
	conditions: `A rule has at most ${MAX_ALERT_CONDITIONS} conditions.`,
	depth: "A rule has one nested group level at most.",
	name: "Give the rule a name.",
	control: "The name cannot contain control characters.",
	value: "Enter a number.",
} as const;

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const RECORD_ID = z.string().min(1).max(128);

export const SignalSchema: z.ZodType<Signal> = z
	.object({
		report: z.enum(ALERT_REPORTS),
		metric: z.string().regex(/^[a-z0-9_]{1,40}$/),
		params: z
			.object({
				key: z.string().min(1).max(512).optional(),
				goal: RECORD_ID.optional(),
				funnel: RECORD_ID.optional(),
				source: z.enum(["all", "google", "bing"]).optional(),
				prop: z.string().regex(PROP_KEY_RE).optional(),
				currency: z.string().min(3).max(8).optional(),
			})
			.strict()
			.optional(),
		filters: z.array(FilterSchema).max(MAX_ALERT_FILTERS).optional(),
		segment: RECORD_ID.optional(),
	})
	.strict()
	.superRefine((s, ctx) => {
		if (!ALERT_METRICS[s.report].includes(s.metric)) ctx.addIssue({ code: "custom", path: ["metric"], message: s.report === "events" && s.metric === "rate" ? ALERT_MESSAGES.eventRate : ALERT_MESSAGES.metric });
		if (s.report === "goals" && !s.params?.goal) ctx.addIssue({ code: "custom", path: ["params", "goal"], message: ALERT_MESSAGES.goal });
		else if (s.report === "funnels") {
			if (!s.params?.funnel) ctx.addIssue({ code: "custom", path: ["params", "funnel"], message: ALERT_MESSAGES.funnel });
			if (!/^[1-6]$/.test(s.params?.key ?? "")) ctx.addIssue({ code: "custom", path: ["params", "key"], message: ALERT_MESSAGES.step });
		} else if (IMPACT_KEY_DIM[s.report as keyof typeof IMPACT_KEY_DIM] && !s.params?.key) ctx.addIssue({ code: "custom", path: ["params", "key"], message: ALERT_MESSAGES.key });
	}) as z.ZodType<Signal>;

export const ConditionSchema: z.ZodType<Condition> = z
	.object({
		signal: SignalSchema,
		window: z.union([z.literal(1), z.literal(7), z.literal(14), z.literal(28)]),
		baseline: z.enum(ALERT_BASELINES),
		test: z
			.object({
				of: z.enum(ALERT_QUANTITIES),
				cmp: z.enum(ALERT_CMPS),
				value: z.number({ message: ALERT_MESSAGES.value }).finite().min(-1e9).max(1e9),
			})
			.strict(),
		minBase: z.number().int().min(1).max(1_000_000).optional(),
	})
	.strict()
	.superRefine((c, ctx) => {
		if (!ALERT_METRICS[c.signal.report]?.includes(c.signal.metric)) return;
		if (!quantitiesFor(c.signal.report, c.signal.metric).includes(c.test.of)) ctx.addIssue({ code: "custom", path: ["test", "of"], message: ALERT_MESSAGES.quantity });
		if (c.baseline === "none" && c.test.of !== "value") ctx.addIssue({ code: "custom", path: ["baseline"], message: ALERT_MESSAGES.none });
		if (c.baseline === "year" && RAW_ONLY_SIGNALS.has(c.signal.report)) ctx.addIssue({ code: "custom", path: ["baseline"], message: ALERT_MESSAGES.year });
	}) as z.ZodType<Condition>;

const Op = z.enum(["and", "or"]);
/** The nested level holds conditions only, which bounds the depth at two. */
const NestedGroupSchema = z.object({ op: Op, items: z.array(ConditionSchema).min(1).max(MAX_ALERT_CONDITIONS) }).strict();

export const GroupSchema: z.ZodType<Group> = z
	.object({ op: Op, items: z.array(z.union([NestedGroupSchema, ConditionSchema])).min(1).max(MAX_ALERT_CONDITIONS) })
	.strict()
	.superRefine((g, ctx) => {
		if (conditionsOf(g as Group).length > MAX_ALERT_CONDITIONS) ctx.addIssue({ code: "custom", path: ["items"], message: ALERT_MESSAGES.conditions });
	}) as z.ZodType<Group>;

const Name = z
	.string()
	.trim()
	.min(1, ALERT_MESSAGES.name)
	.max(ALERT_NAME_MAX)
	.refine((v) => !CONTROL.test(v), { message: ALERT_MESSAGES.control });

const Cooldown = z.union([z.literal(0), z.literal(1), z.literal(3), z.literal(7)]);

/** What the editor sends (`alerts/save`): `id` absent creates. */
export const AlertInputSchema = z
	.object({
		id: z.string().regex(/^[a-z0-9]{12}$/).optional(),
		name: Name,
		enabled: z.boolean().default(true),
		when: GroupSchema,
		cooldownDays: Cooldown.default(0),
		notifyRecovery: z.boolean().default(false),
		recipients: z.array(Recipient).min(1).max(MAX_ALERT_RECIPIENTS),
	})
	.strict();
export type AlertInput = z.input<typeof AlertInputSchema>;
export type AlertInputParsed = z.output<typeof AlertInputSchema>;

/** A draft for `alerts/preview` and `alerts/send-test`: recipients are optional there. */
export const AlertDraftSchema = AlertInputSchema.extend({ recipients: z.array(Recipient).max(MAX_ALERT_RECIPIENTS).default([]) }).strict();
export type AlertDraft = z.input<typeof AlertDraftSchema>;

const ConditionValueSchema = z
	.object({
		result: z.boolean().nullable(),
		value: z.number().nullable(),
		previous: z.number().nullable(),
		change: z.number().nullable().optional(),
		reason: z.enum(["no_data", "below_floor", "noise", "error", "raw_only", "search_not_final"]).optional(),
	})
	.strict();

export const AlertStateSchema: z.ZodType<AlertState> = z
	.object({
		status: z.enum(ALERT_STATUSES),
		since: z.number().int(),
		checked: z.number().int(),
		through: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
		notified: z.number().int().optional(),
		decided: z.enum(["ok", "firing"]).optional(),
		values: z.array(ConditionValueSchema).max(MAX_ALERT_CONDITIONS).optional(),
		error: z.string().max(300).optional(),
		pending: z.array(Recipient).max(MAX_ALERT_RECIPIENTS).optional(),
		retries: z.number().int().min(0).max(9).optional(),
	})
	.strict() as z.ZodType<AlertState>;

export const AlertRuleSchema: z.ZodType<AlertRule> = z
	.object({
		id: z.string().regex(/^[a-z0-9]{12}$/),
		site: z.string().min(1).max(32),
		v: z.literal(1),
		name: Name,
		enabled: z.boolean(),
		when: GroupSchema,
		cooldownDays: Cooldown,
		notifyRecovery: z.boolean(),
		recipients: z.array(Recipient).min(1).max(MAX_ALERT_RECIPIENTS),
		created: z.number().int(),
		updated: z.number().int(),
		next: z.number().int().optional(),
		state: AlertStateSchema.optional(),
	})
	.strict() as z.ZodType<AlertRule>;

export type AlertErrorCode = "invalid_alert" | "too_many_alerts" | "alert_over_budget" | "unknown_version" | "remote_site_not_alertable";

// No parameter properties: the OpenAPI build loads schema files with Node type stripping.
export class AlertError extends Error {
	readonly code: AlertErrorCode;
	constructor(code: AlertErrorCode, message: string) {
		super(message);
		this.code = code;
	}
}

function firstIssue(e: z.ZodError): string {
	const i = e.issues[0];
	return i ? `${i.path.join(".")}${i.path.length ? ": " : ""}${i.message}` : "invalid";
}

/** Parse what the editor sent; a typed `invalid_alert`, then `alert_over_budget` when the rule cannot fit a tick. */
export function parseAlertInput(input: unknown): AlertInputParsed {
	const r = AlertInputSchema.safeParse(input);
	if (!r.success) throw new AlertError("invalid_alert", firstIssue(r.error));
	checkBudget(r.data.when);
	return r.data;
}

export function parseAlertDraft(input: unknown): z.output<typeof AlertDraftSchema> {
	const r = AlertDraftSchema.safeParse(input);
	if (!r.success) throw new AlertError("invalid_alert", firstIssue(r.error));
	checkBudget(r.data.when);
	return r.data;
}

/** A stored record; an unknown `v` is a typed error. */
export function readAlert(data: unknown): AlertRule {
	const raw = data as { v?: unknown } | null;
	if (raw && typeof raw === "object" && "v" in raw && raw.v !== 1) throw new AlertError("unknown_version", `Unknown alert record version ${String(raw.v).slice(0, 16)}; this reader knows version 1.`);
	const r = AlertRuleSchema.safeParse(data);
	if (!r.success) throw new AlertError("invalid_alert", firstIssue(r.error));
	return r.data;
}

// ── Structure helpers ───────────────────────────────────────────────────────

/** Conditions in reading order, depth first; `ConditionValue` lists follow this order. */
export function conditionsOf(g: Group): Condition[] {
	return g.items.flatMap((it) => (isGroup(it) ? conditionsOf(it) : [it]));
}

/**
 * Statements the reads of one condition are charged: one or two windows, each with one more per regex filter, the
 * final Search day, the name of its goal, and for a funnel or a segment its name plus its definition read with each
 * window.
 */
export function conditionStatements(c: Pick<Condition, "baseline" | "signal">): number {
	const windows = c.baseline === "none" ? 1 : 2;
	const p = c.signal.params ?? {};
	const regex = (c.signal.filters ?? []).filter((f) => f.op === "regex" || f.op === "not_regex").length;
	return windows * (ALERT_READ_STATEMENTS + regex * ALERT_REGEX_STATEMENTS) + (isSearchSignal(c.signal) ? ALERT_SEARCH_STATEMENTS : 0) + (p.goal ? 1 : 0) + (p.funnel ? windows + 1 : 0) + (c.signal.segment ? windows + 1 : 0);
}

/** Estimated statements of a rule's check in a tick, without the tick's own overhead. */
export const ruleStatements = (g: Group): number => ALERT_RULE_OVERHEAD + conditionsOf(g).reduce((n, c) => n + conditionStatements(c), 0);

/** Estimated statements of a tick that checks this rule alone: the tick overhead plus the rule's own. The editor shows this figure. */
export const checkStatements = (g: Group): number => ALERT_TICK_OVERHEAD + ruleStatements(g);

/** The refusal of a rule over the budget; `n` is its estimate. */
export const overBudgetText = (n: number): string =>
	`This rule needs about ${n} queries per check; one check allows ${ALERT_STATEMENT_BUDGET}. Remove a condition, test some without a baseline, or use fewer regex filters.`;

/** A rule must fit one tick on its own: the tick overhead plus its reads within `ALERT_STATEMENT_BUDGET`. */
export function checkBudget(g: Group): void {
	const n = checkStatements(g);
	if (n > ALERT_STATEMENT_BUDGET)
		throw new AlertError("alert_over_budget", overBudgetText(n));
}

// ── Sentences ───────────────────────────────────────────────────────────────

export const WINDOW_WORDS: Readonly<Record<AlertWindow, string>> = { 1: "yesterday", 7: "in the last 7 days", 14: "in the last 14 days", 28: "in the last 28 days" };

export function baselineWords(b: AlertBaseline, window: number): string {
	if (b === "none") return "";
	const days = window === 1 ? "the day before" : `the ${window} days before`;
	if (b === "previous") return `compared with ${days}`;
	if (b === "week_ago") return window === 1 ? "compared with the same weekday a week earlier" : "compared with the same days a week earlier";
	return "compared with the same days a year earlier";
}

const one = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 });
const two = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });

/** A threshold in its unit: `30%`, `2 pp`, `5 points`, `2 positions`, `90s`, `1,000`, `50 USD`. */
export function thresholdText(v: number, unit: ThresholdUnit, currency?: string): string {
	const n = Math.abs(v);
	if (unit === "percent") return `${one.format(n)}%`;
	if (unit === "pp") return `${one.format(n)} pp`;
	if (unit === "points") return `${one.format(n)} ${n === 1 ? "point" : "points"}`;
	if (unit === "positions") return `${one.format(n)} ${n === 1 ? "position" : "positions"}`;
	if (unit === "seconds") return `${one.format(n)}s`;
	if (unit === "amount") return `${two.format(n)}${currency ? ` ${currency}` : ""}`;
	return unit === "decimal" ? two.format(n) : one.format(n);
}

const CMP_VALUE: Readonly<Record<AlertCmp, string>> = { gt: "is above", gte: "is at least", lt: "is below", lte: "is at most" };
const CMP_STATE: Readonly<Record<AlertCmp, string>> = { gt: "above", gte: "at or above", lt: "below", lte: "at or below" };

/**
 * The test as the editor words it: "is below 1", "falls by more than 30%", "rises by at least 2 pp"; with `past`, as
 * the rule sentence words it: "below 1", "fell by more than 30%", "rose by at least 2 pp".
 */
export function testWords(c: Pick<Condition, "test" | "signal">, past = false): string {
	const { of, cmp, value } = c.test;
	const unit = thresholdUnit(c.signal.report, c.signal.metric, of);
	const shown = (v: number) => thresholdText(v, unit, c.signal.params?.currency);
	if (of === "value") return `${(past ? CMP_STATE : CMP_VALUE)[cmp]} ${value < 0 ? "-" : ""}${shown(value)}`;
	const strict = cmp === "gt" || cmp === "lt";
	const up = cmp === "gt" || cmp === "gte";
	if (up && value >= 0) return `${past ? "rose" : "rises"} by ${strict ? "more than" : "at least"} ${shown(value)}`;
	if (!up && value <= 0) return `${past ? "fell" : "falls"} by ${strict ? "more than" : "at least"} ${shown(value)}`;
	// A test across zero ("change above -10%"): the signed bound.
	return `${past ? "changed" : "changes"} by ${up ? (strict ? "more than" : "at least") : strict ? "less than" : "at most"} ${value < 0 ? "-" : "+"}${shown(value)}`;
}

const SIGNAL_LABELS: Readonly<Record<string, string>> = {
	"satisfaction:score": "Search Satisfaction score",
	"funnels:sessions": "Funnel sessions",
	"funnels:conversion": "Funnel conversion",
	"funnels:drop_off": "Funnel drop-off",
	"not_found:hits": "Not found hits",
	"goals:completions": "Goal completions",
	"goals:converting": "Goal converting sessions",
	"goals:conversion_rate": "Goal conversion rate",
};

/** Label of a signal's metric: "Sessions", "Search clicks", "Search Satisfaction score", "Funnel drop-off". */
export function signalMetricLabel(s: Pick<Signal, "report" | "metric">): string {
	const own = SIGNAL_LABELS[`${s.report}:${s.metric}`];
	if (own) return own;
	const label = metricLabel(s.metric);
	if (isSearchSignal(s)) return `Search ${label.charAt(0).toLowerCase()}${label.slice(1)}`.replace("Search cTR", "Search CTR");
	if (s.report === "satisfaction") return `${label} (Search Satisfaction)`;
	return label;
}

/** Names of goals, funnels and segments by record id, for sentences. */
export interface SentenceNames {
	goals?: ReadonlyMap<string, string> | undefined;
	funnels?: ReadonlyMap<string, string> | undefined;
	segments?: ReadonlyMap<string, string> | undefined;
}

/** The signal with its row and narrowing: "Sessions of channel Organic Search", "Goal completions of Signup". */
export function signalWords(s: Signal, names: SentenceNames = {}): string {
	const p = s.params ?? {};
	let out = signalMetricLabel(s);
	if (s.report === "goals" && p.goal) out += ` of ${names.goals?.get(p.goal) ?? p.goal}`;
	else if (s.report === "funnels" && p.funnel) out += ` at step ${p.key ?? "?"} of ${names.funnels?.get(p.funnel) ?? p.funnel}`;
	else if (p.key) out += ` for ${p.key}`;
	if (p.source && p.source !== "all") out += ` (${p.source === "google" ? "Google" : "Bing"})`;
	if (s.segment) out += ` in segment ${names.segments?.get(s.segment) ?? s.segment}`;
	if (s.filters?.length) out += ` with ${s.filters.length} ${s.filters.length === 1 ? "filter" : "filters"}`;
	return out;
}

/** One condition as a sentence part: "Sessions fell by more than 30% in the last 7 days compared with the 7 days before", "Sessions below 1 yesterday". */
export function conditionSentence(c: Condition, names: SentenceNames = {}): string {
	const base = c.test.of === "value" ? "" : baselineWords(c.baseline, c.window);
	return `${signalWords(c.signal, names)} ${testWords(c, true)} ${WINDOW_WORDS[c.window]}${base ? ` ${base}` : ""}`;
}

/** A group as one sentence; a nested group is set off in parentheses. */
export function groupSentence(g: Group, names: SentenceNames = {}, nested = false): string {
	const parts = g.items.map((it) => (isGroup(it) ? groupSentence(it, names, true) : conditionSentence(it, names)));
	const joined = parts.length <= 1 ? (parts[0] ?? "") : `${parts.slice(0, -1).join(", ")}, ${g.op} ${parts[parts.length - 1]}`;
	return nested && parts.length > 1 ? `(${joined})` : joined;
}

/** The rule as one sentence, ending with a period. */
export const ruleSentence = (r: Pick<AlertRule, "when">, names: SentenceNames = {}): string => {
	const s = groupSentence(r.when, names);
	return `${s.charAt(0).toUpperCase()}${s.slice(1)}.`;
};

// ── Presets ─────────────────────────────────────────────────────────────────

export const ALERT_PRESET_IDS = [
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
] as const;
export type AlertPresetId = (typeof ALERT_PRESET_IDS)[number];

export interface AlertPreset {
	id: AlertPresetId;
	label: string;
	/** The record the editor must pick before the preset is a valid rule. */
	needs?: "goal" | "funnel" | undefined;
	/** Shown only while Search is connected. */
	search?: boolean | undefined;
	rule: { name: string; when: Group; cooldownDays: AlertCooldown; notifyRecovery: boolean };
}

const cond = (report: AlertReport, metric: string, window: AlertWindow, baseline: AlertBaseline, of: AlertQuantity, cmp: AlertCmp, value: number, params?: SignalParams): Condition => ({
	signal: { report, metric, ...(params ? { params } : {}) },
	window,
	baseline,
	test: { of, cmp, value },
});
const preset = (id: AlertPresetId, label: string, c: Condition, extra: Partial<Pick<AlertPreset, "needs" | "search">> = {}, notifyRecovery = false): AlertPreset => ({
	id,
	label,
	...extra,
	rule: { name: label, when: { op: "and", items: [c] }, cooldownDays: 0, notifyRecovery },
});

/** Prefilled rules of the editor's "Start from" select. */
export const ALERT_PRESETS: readonly AlertPreset[] = [
	preset("traffic_drop", "Traffic drop", cond("overview", "sessions", 7, "previous", "change_pct", "lt", -30)),
	preset("traffic_surge", "Traffic surge", cond("overview", "sessions", 1, "week_ago", "change_pct", "gt", 100)),
	preset("recording_stopped", "Recording stopped", cond("overview", "sessions", 1, "none", "value", "lt", 1), {}, true),
	preset("goal_conversion_drop", "Goal conversion drop", cond("goals", "conversion_rate", 7, "previous", "change_abs", "lt", -1), { needs: "goal" }),
	preset("funnel_drop_off_rise", "Funnel step drop-off rise", cond("funnels", "drop_off", 7, "previous", "change_abs", "gt", 10, { key: "2" }), { needs: "funnel" }),
	preset("search_clicks_drop", "Search clicks drop", cond("search_overview", "clicks", 7, "previous", "change_pct", "lt", -30), { search: true }),
	preset("search_position_worse", "Search position worse by 2", cond("search_overview", "position", 7, "previous", "change_abs", "gt", 2), { search: true }),
	preset("satisfaction_score_down", "Search Satisfaction score down 5 points", cond("satisfaction", "score", 7, "previous", "change_abs", "lt", -5)),
	preset("not_found_surge", "Not found pages surge", cond("not_found", "hits", 1, "week_ago", "change_pct", "gt", 100)),
	preset("revenue_drop", "Revenue drop", cond("revenue", "revenue", 7, "previous", "change_pct", "lt", -30)),
];

/** A preset as an editor input: the goal or funnel it needs and the recipients filled in. */
export function fromPreset(id: AlertPresetId, fill: { recipients: string[]; goal?: string; funnel?: string }): AlertInput {
	const p = ALERT_PRESETS.find((x) => x.id === id);
	if (!p) throw new AlertError("invalid_alert", `Unknown preset ${String(id).slice(0, 40)}.`);
	const when = structuredClone(p.rule.when);
	for (const c of conditionsOf(when)) {
		if (p.needs === "goal" && fill.goal) c.signal.params = { ...c.signal.params, goal: fill.goal };
		if (p.needs === "funnel" && fill.funnel) c.signal.params = { ...c.signal.params, funnel: fill.funnel };
	}
	return { name: p.rule.name, enabled: true, when, cooldownDays: p.rule.cooldownDays, notifyRecovery: p.rule.notifyRecovery, recipients: fill.recipients };
}

// ── Route bodies and answers ────────────────────────────────────────────────

const SiteField = z.string().regex(/^[a-z0-9-]{1,32}$/).optional();
const AlertId = z.string().regex(/^[a-z0-9]{12}$/);

/** Bodies of the alert routes. Rule bodies are checked by `parseAlertInput` / `parseAlertDraft` for typed errors. */
export const AlertBodies = {
	list: z.object({ site: SiteField }).strict(),
	save: z.object({ site: SiteField, rule: z.record(z.string(), z.unknown()) }).strict(),
	delete: z.object({ site: SiteField, id: AlertId }).strict(),
	/** `id` alone previews a stored rule; `rule` previews a draft. */
	preview: z
		.object({ site: SiteField, id: AlertId.optional(), rule: z.record(z.string(), z.unknown()).optional() })
		.strict()
		.refine((b) => (b.id === undefined) !== (b.rule === undefined), { message: "give id or rule" }),
	// Not strict: an address in the body is ignored, the message goes to the caller only.
	sendTest: z.object({ site: SiteField, id: AlertId.optional(), rule: z.record(z.string(), z.unknown()).optional() }).refine((b) => (b.id === undefined) !== (b.rule === undefined), { message: "give id or rule" }),
	status: z.object({ site: SiteField }).strict(),
};

/** A rule as the routes return it: recipients only for Admins, always their count, and the rule as a sentence. */
export type AlertView = Omit<AlertRule, "recipients" | "state"> & {
	recipients?: string[];
	recipientCount: number;
	sentence: string;
	state?: Omit<AlertState, "pending"> & { pendingCount?: number };
};

export interface AlertsListAnswer {
	site: string;
	items: AlertView[];
	limit: number;
	/** An email provider is configured. */
	provider: boolean;
}

export interface Period {
	from: string;
	to: string;
}

/** One condition of a preview or an alert email. */
export interface ConditionReport {
	/** Index in reading order (`conditionsOf`). */
	index: number;
	sentence: string;
	result: boolean | null;
	reason: ConditionReason | null;
	/** The window figure in raw report units (a rate as a fraction). */
	value: number | null;
	previous: number | null;
	/** The tested quantity in its threshold unit (`thresholdUnit`): the value, the percent change or the change. */
	tested: number | null;
	unit: ThresholdUnit;
	periods: { current: Period; baseline?: Period | undefined };
	/** The volume floor that applies, with the base of each window. */
	floor?: { base: string; min: number; current: number | null; baseline: number | null } | undefined;
	/** Search signals: the newest final Search day the window ends on. */
	through: string;
}

export interface AlertPreviewAnswer {
	result: boolean | null;
	status: AlertStatus;
	/** "This rule would notify now", or why not. */
	message: string;
	wouldNotify: boolean;
	sentence: string;
	conditions: ConditionReport[];
	statements: number;
	budget: number;
}

export interface AlertsStatusAnswer {
	provider: boolean;
	message?: string;
	rules: number;
	enabled: number;
	firing: number;
	limit: number;
	dueHour: number;
}
