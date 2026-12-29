/**
 * The `alerts` cron tick and the reads behind it. Each hourly tick (minute 40) takes the tick lock, reads every rule
 * of the install in one unfiltered page (the collection declares no index), and takes one site: the site of the rule
 * due longest, with its due rules oldest first, under `ALERT_STATEMENT_BUDGET` statements counted over the analytics
 * database, plugin storage and KV. A rule that does not fit waits for the next tick. Each rule is checked once a day
 * from `ALERT_DUE_HOUR` in the site timezone, over complete days. `next` is written before any message goes out, so
 * a crash can lose one notice but never send it twice; the write is guarded on the `next` the tick read. A rule
 * deleted, paused or given new conditions meanwhile has another `next` (or none), so it is left as the admin saved
 * it and notifies nobody. An edit that keeps the conditions keeps `next`: the check is stored, and a notice goes out
 * under the saved name to the saved recipients. Every recipient gets one message per tick that lists each rule that
 * notified them (a digest, never one email per rule), at most `ALERT_MAX_EMAILS_PER_TICK` messages per tick. Without
 * an email provider the tick still checks and stores the state.
 */
import { PLUGIN_ID } from "../contract.js";
import type { KvLike } from "../core/crypto.js";
import { addDays, dayInZone, zonedToEpoch } from "../core/time.js";
import { BudgetError, countedCtx, countingDb, type MailEmail, siteNameOf } from "../dashboards/mail.js";
import { MAIL_MAX_RETRIES } from "../dashboards/limits.js";
import type { Db } from "../db/adapter.js";
import { type Filter, QuerySchema } from "../query/filters.js";
import { denominator, pageDimOf } from "../query/reports/impact.js";
import type { ReportResult } from "../query/reports/index.js";
import { lastFinal } from "../query/reports/seo.js";
import { IMPACT_KEY_DIM } from "../query/reports/seo-copy.js";
import { answer, type Body, type DataCtx, type DataEnv, loadAnnotations, type Preloaded } from "../routes/data.js";
import type { Settings } from "../settings.js";
import { type AlertEmailItem, renderAlertEmail } from "./email.js";
import { type ConditionOutcome, evaluateCondition, evaluateRule, floorOf, type NoticeKind, previewMessage, statusOf, transition, type WindowFigures, windowsOf } from "./evaluate.js";
import {
	ALERT_DUE_HOUR,
	ALERT_MAX_EMAILS_PER_TICK,
	ALERT_READ_STATEMENTS,
	ALERT_RULE_OVERHEAD,
	ALERT_STATEMENT_BUDGET,
	type AlertPreviewAnswer,
	type AlertRule,
	type AlertState,
	type Condition,
	type ConditionReport,
	conditionSentence,
	conditionsOf,
	type Group,
	isSearchSignal,
	MAX_ALERTS_PER_INSTALL,
	metricClass,
	type Period,
	readAlert,
	ruleSentence,
	ruleStatements,
	type SentenceNames,
	signalWords,
} from "./schema.js";

// ── Reads ───────────────────────────────────────────────────────────────────

/** One report run for the alert reads (a lean `answer` body). */
export type AlertDispatch = (body: Body) => Promise<ReportResult>;

/** What evaluating a rule of one site reads; every call is charged to the tick's statement budget by the host. */
export interface SignalReader {
	dispatch: AlertDispatch;
	/** Newest final Search day of a source, or null before the first final day. */
	lastFinal(source: "all" | "google" | "bing"): Promise<string | null>;
	/** Annotations of a day range, oldest first. */
	annotations(from: string, to: string): Promise<Array<{ day: string; text: string }>>;
	goalName(id: string): Promise<string | undefined>;
	funnelName(id: string): Promise<string | undefined>;
	segmentName(id: string): Promise<string | undefined>;
}

export interface AlertEvalEnv {
	tz: string;
	/** Setting `satisfactionMinMeasured`. */
	minMeasured: number;
	db(site?: string): Promise<Db>;
	/** A reader of `site` over the given (counting) database; `take` charges each storage and KV call. */
	reader(site: string, db: Db, now: number, take: (n: number) => void): Promise<SignalReader>;
}

/** One condition as read and judged, with what the email and the preview show. */
export interface EvaluatedCondition {
	condition: Condition;
	outcome: ConditionOutcome;
	report: ConditionReport;
}

export interface EvaluatedRule {
	result: boolean | null;
	conditions: EvaluatedCondition[];
	/** The newest end day of the conditions' windows. */
	through: string;
	names: SentenceNames;
}

const errCode = (err: unknown) => String((err as { code?: unknown } | null)?.code ?? "");

/** The sentence names a rule needs: goals, funnels and segments by id. */
async function namesOf(r: SignalReader, when: Group): Promise<SentenceNames> {
	const goals = new Map<string, string>();
	const funnels = new Map<string, string>();
	const segments = new Map<string, string>();
	for (const c of conditionsOf(when)) {
		const p = c.signal.params ?? {};
		if (p.goal && !goals.has(p.goal)) goals.set(p.goal, (await r.goalName(p.goal)) ?? p.goal);
		if (p.funnel && !funnels.has(p.funnel)) funnels.set(p.funnel, (await r.funnelName(p.funnel)) ?? p.funnel);
		if (c.signal.segment && !segments.has(c.signal.segment)) segments.set(c.signal.segment, (await r.segmentName(c.signal.segment)) ?? c.signal.segment);
	}
	return { goals, funnels, segments };
}

/** The report body of one window of a signal: its filters, the row's key filter and the report params. */
export function signalBody(c: Condition, site: string, period: Period): Body {
	const s = c.signal;
	const p = s.params ?? {};
	const filters: Filter[] = [...(s.filters ?? [])];
	const keyDim = s.report === "satisfaction" ? pageDimOf(s.report, s.metric) : s.report === "not_found" ? "page" : IMPACT_KEY_DIM[s.report as keyof typeof IMPACT_KEY_DIM];
	if (p.key && keyDim && s.report !== "funnels") filters.push({ dim: keyDim, op: "is", values: [p.key] } as Filter);
	const params = {
		...(p.source ? { source: p.source } : {}),
		...(p.prop ? { prop: p.prop } : {}),
		...(p.currency ? { currency: p.currency } : {}),
		...(p.funnel ? { funnel: p.funnel } : {}),
	};
	return {
		report: s.report,
		query: QuerySchema.parse({ from: period.from, to: period.to, filters, ...(s.segment ? { segment: s.segment } : {}), site }),
		...(Object.keys(params).length ? { params } : {}),
		limit: s.report === "goals" ? 100 : 10,
		lean: true,
	};
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** The window's figures from a report answer: totals or the keyed row, the metric and the base it rests on. */
export function figuresOf(c: Condition, data: ReportResult["data"], goalName?: string): WindowFigures | null {
	const s = c.signal;
	const p = s.params ?? {};
	const rows = (data.rows ?? []) as Array<Record<string, unknown>>;
	let pick: Record<string, unknown> | undefined;
	let base: number | null = null;
	if (s.report === "goals") pick = rows.find((r) => r.key === (goalName ?? p.goal));
	else if (s.report === "funnels") {
		const step = Number(p.key ?? 0);
		pick = rows.find((r) => r.key === p.key);
		if (s.metric === "drop_off") base = num(rows[step - 2]?.sessions);
		else if (s.metric === "conversion") base = num(rows[0]?.sessions);
	} else if (s.report === "satisfaction" || s.report === "not_found" || !IMPACT_KEY_DIM[s.report as keyof typeof IMPACT_KEY_DIM]) pick = data.totals as Record<string, unknown> | undefined;
	else pick = rows.find((r) => r.key === p.key);
	if (!pick) return null;
	const floor = floorOf(c, 0).kind;
	if (floor === "sample") return { value: num(pick[s.metric]), base: num(pick.measured), lowSample: pick.low_sample === true };
	if (s.report !== "funnels") {
		const den = metricClass(s.report, s.metric) === "money" ? "orders" : denominator(s.metric, s.report);
		if (den) base = num(pick[den]);
		// A goal's conversion rate is a share of the window's sessions.
		else if (s.report === "goals" && s.metric === "conversion_rate") base = num((data as { total_sessions?: unknown }).total_sessions);
	}
	return { value: num(pick[s.metric]), base };
}

/** The newest complete day of a signal: yesterday, and for Search the newest final day when it is older. */
async function lastDayOf(r: SignalReader, c: Condition, yesterday: string, finals: Map<string, Promise<string | null>>): Promise<string | null> {
	if (!isSearchSignal(c.signal)) return yesterday;
	const source = c.signal.params?.source ?? "all";
	let f = finals.get(source);
	if (!f) finals.set(source, (f = r.lastFinal(source)));
	const final = await f;
	if (!final) return null;
	return final < yesterday ? final : yesterday;
}

/**
 * Read and judge every condition of `when` for `site` at `now`. Two conditions with the same window share the
 * report cache. A `BudgetError` propagates: the caller decides whether the rule waits.
 */
export async function evaluateGroup(r: SignalReader, env: Pick<AlertEvalEnv, "tz" | "minMeasured">, site: string, when: Group, now: number): Promise<EvaluatedRule> {
	const yesterday = addDays(dayInZone(now, env.tz), -1);
	const finals = new Map<string, Promise<string | null>>();
	const names = await namesOf(r, when);
	const out: EvaluatedCondition[] = [];
	let through = "";
	for (const [index, c] of conditionsOf(when).entries()) {
		const last = await lastDayOf(r, c, yesterday, finals);
		const end = last ?? yesterday;
		const periods = windowsOf(c, end);
		if (end > through) through = end;
		const goalName = c.signal.params?.goal ? names.goals?.get(c.signal.params.goal) : undefined;
		const read = async (period: Period): Promise<WindowFigures | null> => {
			const res = await r.dispatch(signalBody(c, site, period));
			// Days that a Search backfill has not stored: the window has no figure.
			return res.notices.includes("search_days_missing") ? null : figuresOf(c, res.data, goalName);
		};
		let outcome: ConditionOutcome;
		if (last === null) outcome = { ...evaluateCondition(c, { current: null }, env), reason: "search_not_final" };
		else {
			let failed: "raw_only" | "error" | undefined;
			let current: WindowFigures | null = null;
			let baseline: WindowFigures | null = null;
			try {
				current = await read(periods.current);
				if (periods.baseline) baseline = await read(periods.baseline);
			} catch (err) {
				if (err instanceof BudgetError) throw err;
				failed = errCode(err) === "raw_only" ? "raw_only" : "error";
			}
			outcome = evaluateCondition(c, { current, baseline, ...(failed ? { failed } : {}) }, env);
		}
		out.push({
			condition: c,
			outcome,
			report: {
				index,
				sentence: conditionSentence(c, names),
				result: outcome.result,
				reason: outcome.reason ?? null,
				value: outcome.value,
				previous: outcome.previous,
				tested: outcome.tested,
				unit: outcome.unit,
				periods: { current: periods.current, ...(periods.baseline && c.baseline !== "none" ? { baseline: periods.baseline } : {}) },
				...(outcome.floor ? { floor: { base: floorBaseName(c), min: outcome.floor.min, current: outcome.floor.current, baseline: outcome.floor.baseline } } : {}),
				through: end,
			},
		});
	}
	const { result } = evaluateRule(when, out.map((x) => x.outcome));
	return { result, conditions: out, through: through || yesterday, names };
}

/** What the floor of a condition counts, for the preview and the email ("sessions", "impressions", "measured sessions"). */
function floorBaseName(c: Condition): string {
	const f = floorOf(c, 0).kind;
	if (f === "sample") return "measured sessions";
	if (f === "count") return metricClass(c.signal.report, c.signal.metric) === "money" ? "orders" : c.signal.metric.replace(/_/g, " ");
	if (c.signal.report === "funnels") return "sessions";
	const den = metricClass(c.signal.report, c.signal.metric) === "money" ? "orders" : denominator(c.signal.metric, c.signal.report);
	return (den ?? "sessions").replace(/_/g, " ");
}

// ── Series of a fired condition ─────────────────────────────────────────────

const TRAFFIC_SERIES: ReadonlySet<string> = new Set(["overview", "channels", "sources", "campaigns", "countries", "devices", "browsers"]);
const SESSION_SERIES: ReadonlySet<string> = new Set(["sessions", "visitors", "pageviews", "bounce_rate", "engaged_rate", "avg_duration", "views_per_session"]);
const SEARCH_SERIES: ReadonlySet<string> = new Set(["clicks", "impressions", "ctr", "position"]);
const SATISFACTION_SERIES: ReadonlySet<string> = new Set(["score", "pct_long", "pct_short", "pct_bad", "pogo_stick_rate", "returned_from_search_rate"]);
const REVENUE_SERIES: ReadonlySet<string> = new Set(["revenue", "refunds", "net_revenue", "orders", "aov"]);

/** The daily report that serves a signal's metric, or null (the condition then shows its bar pair only). */
export function seriesReportOf(c: Condition): "timeseries" | "search_overview" | "satisfaction_series" | "revenue_series" | null {
	const { report, metric } = c.signal;
	if (TRAFFIC_SERIES.has(report) && SESSION_SERIES.has(metric)) return "timeseries";
	if (isSearchSignal(c.signal) && report !== "search_position_bands" && SEARCH_SERIES.has(metric)) return "search_overview";
	if (report === "satisfaction" && SATISFACTION_SERIES.has(metric)) return "satisfaction_series";
	if (report === "revenue" && REVENUE_SERIES.has(metric)) return "revenue_series";
	return null;
}

/** The span a sparkline shows: the baseline and the window when they adjoin, else the window and as many days before. */
export function seriesSpan(c: Condition, periods: ConditionReport["periods"]): { from: string; to: string; accentFrom: string } {
	const { current, baseline } = periods;
	const near = baseline && (c.baseline === "previous" || c.baseline === "week_ago");
	const from = near && baseline ? (baseline.from < current.from ? baseline.from : current.from) : addDays(current.from, -Math.max(c.window, 7));
	return { from, to: current.to, accentFrom: current.from };
}

/** One series request for a fired condition: the values per day and the index where its window starts. */
async function readSeries(r: SignalReader, site: string, ec: EvaluatedCondition): Promise<{ values: Array<number | null>; accentFrom: number } | null> {
	const report = seriesReportOf(ec.condition);
	if (!report) return null;
	const span = seriesSpan(ec.condition, ec.report.periods);
	const body = signalBody(ec.condition, site, span);
	const p = ec.condition.signal.params ?? {};
	const res = await r.dispatch({
		report,
		query: { ...body.query, granularity: "day" },
		...(isSearchSignal(ec.condition.signal) && p.source ? { params: { source: p.source } } : report === "revenue_series" && p.currency ? { params: { currency: p.currency } } : {}),
		lean: true,
	});
	const series = (res.data.series ?? []) as Array<Record<string, unknown>>;
	const values = series.map((pt) => num(pt[ec.condition.signal.metric]));
	const accentFrom = Math.max(0, series.findIndex((pt) => String(pt.t ?? "") >= span.accentFrom));
	return values.length ? { values, accentFrom } : null;
}

// ── Preview ─────────────────────────────────────────────────────────────────

/** Evaluate a draft at the given time under the budget: each condition's figures, floor and result, and whether it would notify. */
export async function previewRule(env: AlertEvalEnv, site: string, when: Group, now: number): Promise<AlertPreviewAnswer> {
	const counting = countingDb(await env.db(site), ALERT_STATEMENT_BUDGET);
	const r = await env.reader(site, counting.db, now, counting.take);
	const ev = await evaluateGroup(r, env, site, when, now);
	return {
		result: ev.result,
		status: statusOf(ev.result),
		message: previewMessage(
			ev.result,
			ev.conditions.map((c) => c.outcome),
		),
		wouldNotify: ev.result === true,
		sentence: ruleSentence({ when }, ev.names),
		conditions: ev.conditions.map((c) => c.report),
		statements: counting.used(),
		budget: ALERT_STATEMENT_BUDGET,
	};
}

// ── Due times ───────────────────────────────────────────────────────────────

/** The next check: `ALERT_DUE_HOUR` of the first day (site timezone) where that is after `now`. */
export function nextCheck(tz: string, now: number): number {
	let day = dayInZone(now, tz);
	for (let i = 0; i < 3; i++, day = addDays(day, 1)) {
		const t = zonedToEpoch(day, ALERT_DUE_HOUR, tz);
		if (t > now) return t;
	}
	return now + 86_400;
}

// ── The tick ────────────────────────────────────────────────────────────────

export interface AlertColl {
	query(o?: { where?: Record<string, unknown>; orderBy?: Record<string, "asc" | "desc">; limit?: number; cursor?: string }): Promise<{ items: Array<{ id: string; data: unknown }>; cursor?: string; hasMore: boolean }>;
	get(id: string): Promise<unknown>;
	put(id: string, data: unknown): Promise<void>;
	/** Host guarded merge (`StorageCollection.updateIf`): one statement, update-only, applied while `where` still matches; `data` is the merged record. */
	updateIf(id: string, args: { where: Record<string, unknown>; set: Record<string, unknown> }): Promise<{ applied: boolean; data?: unknown }>;
}

export interface AlertTickCtx extends AlertEvalEnv {
	now: number;
	kv: KvLike;
	alerts: AlertColl;
	/** Present only with a configured provider. */
	email?: MailEmail | undefined;
	/** The admin link of the report a rule reads, and of the Alerts page. */
	reportUrl(rule: Pick<AlertRule, "site" | "when">): string;
	alertsUrl(site: string): string;
	/** The site's name in the email; absent: "this site". `take` charges a read of the client sites. */
	siteName?(site: string, take?: (n: number) => void): Promise<string | undefined>;
	/** A configured remote site id: its rules are not checked here. */
	isRemote?(site: string): boolean;
	log?: { warn(msg: string): void };
}

export interface AlertTickResult {
	site?: string;
	/** Rule ids checked this tick. */
	checked: string[];
	/** Rule ids left for the next tick (budget). */
	waiting: string[];
	notices: number;
	sent: number;
	failed: string[];
	skipped?: "nothing_due" | "locked";
	statements: number;
}

const LOCK_SECONDS = 300;
/** One tick at a time across isolates: the lock is taken before the rules are read. */
const LOCK_KEY = "alerts:lock";
/** Due again on the next tick (they run an hour apart). */
const RETRY_DELAY = 60;
/** Statements held back for each rule that owes a notice: the guarded write of its send state after the sends. */
const SEND_STATE_STATEMENTS = 1;

const errText = (err: unknown) => String((err as { message?: unknown } | null)?.message ?? err).slice(0, 300);
const lower = (a: string) => a.toLowerCase();

function withoutNext(r: AlertRule): AlertRule {
	const { next: _n, ...rest } = r;
	return rest;
}

/** The merged record a guarded write returns, or null when it cannot be read. */
function readFresh(data: unknown): AlertRule | null {
	try {
		return data ? readAlert(data) : null;
	} catch {
		return null;
	}
}

interface Owed {
	rule: AlertRule;
	kind: NoticeKind;
	ev: EvaluatedRule;
	to: string[];
}

/**
 * The due rules of a page of records, longest due first: `next` at or before `now`, sorted by `next`, then by id.
 * The collection declares no index, so the tick filters and sorts in memory.
 */
export function dueRules<T extends { id: string; data: unknown }>(items: readonly T[], now: number): T[] {
	const nextOf = (it: T) => (it.data as { next?: unknown } | null)?.next;
	return items
		.filter((it) => {
			const next = nextOf(it);
			return typeof next === "number" && next <= now;
		})
		.sort((a, b) => (nextOf(a) as number) - (nextOf(b) as number) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** One run of the `alerts` cron task. */
export async function runAlertTick(c: AlertTickCtx): Promise<AlertTickResult> {
	const res: AlertTickResult = { checked: [], waiting: [], notices: 0, sent: 0, failed: [], statements: 0 };
	// Two isolates: only the one that creates the lock reads the rules, so no tick works from a list read before
	// another tick's writes. A stale lock (a crashed run) is cleared first. The lock's read and write.
	let spent = 2;
	const lock = await c.kv.get<{ until?: number }>(LOCK_KEY);
	if (lock && (lock.until ?? 0) <= c.now) {
		await c.kv.delete(LOCK_KEY);
		spent++;
	}
	if (!(await c.kv.compareAndSet(LOCK_KEY, null, { until: c.now + LOCK_SECONDS })).applied) return { ...res, skipped: "locked", statements: spent };
	try {
		// Every rule of the install in one page (at most `MAX_ALERTS_PER_INSTALL`, the host's page size), filtered and
		// sorted here: one statement whatever the number of sites.
		const due = dueRules((await c.alerts.query({ limit: MAX_ALERTS_PER_INSTALL })).items, c.now);
		// The read of the rules and the lock's delete.
		spent += 2;
		const first = due[0];
		if (!first) return { ...res, skipped: "nothing_due", statements: spent };
		const site = String((first.data as { site?: unknown } | null)?.site ?? "");
		res.site = site;
		const counting = countingDb(await c.db(site), ALERT_STATEMENT_BUDGET);
		counting.take(spent);
		// Statements held back for writes the tick still owes; reads stop short of them.
		let held = 0;
		const room = (n: number) => counting.used() + held + n <= ALERT_STATEMENT_BUDGET;
		const gate = (n: number) => {
			if (!room(n)) throw new BudgetError();
		};
		const take = (n: number) => (gate(n), counting.take(n));
		const db: Db = {
			dialect: counting.db.dialect,
			run: (sql, params) => (gate(1), counting.db.run(sql, params)),
			all: (sql, params) => (gate(1), counting.db.all(sql, params)),
			batch: (stmts) => (gate(stmts.length), counting.db.batch(stmts)),
		};
		const reader = await c.reader(site, db, c.now, take);
		const owed: Owed[] = [];
		const pendingOf = new Map<string, { prev: AlertState | undefined; retry: boolean }>();
		const rules = due.filter((it) => (it.data as { site?: unknown } | null)?.site === site);
		for (const [i, it] of rules.entries()) {
			const wait = () => res.waiting.push(...rules.slice(i).map((x) => x.id));
			held = owed.length * SEND_STATE_STATEMENTS;
			let rule: AlertRule;
			try {
				rule = readAlert(it.data);
			} catch {
				// An unreadable record leaves the due list instead of blocking it.
				if (!room(1)) {
					wait();
					break;
				}
				const { next: _x, ...raw } = it.data as Record<string, unknown>;
				counting.take(1);
				await c.alerts.put(it.id, raw);
				continue;
			}
			if (!rule.enabled || c.isRemote?.(site)) {
				if (!room(1)) {
					wait();
					break;
				}
				counting.take(1);
				const state = c.isRemote?.(site) ? { ...(rule.state ?? { status: "no_data" as const, since: c.now }), checked: c.now, error: "Rules of a remote site are not checked on this install." } : rule.state;
				await c.alerts.put(rule.id, { ...withoutNext(rule), ...(state ? { state } : {}) });
				continue;
			}
			// A rule that does not fit what is left waits for the next tick, unless it is the first: then it could never run.
			if (i > 0 && counting.used() + held + ruleStatements(rule.when) > ALERT_STATEMENT_BUDGET) {
				wait();
				break;
			}
			// The rule's own writes stay out of its reads: the record write and, should it notify, its send state.
			held += ALERT_RULE_OVERHEAD;
			// Advance first, and only while the record still has the `next` this tick read: a rule deleted, paused or given
			// new conditions since keeps what the admin saved and notifies nobody. An edit that keeps the conditions keeps
			// `next`, so the write applies and the merged record carries the saved name and recipients. A crash after the
			// write can lose one notice but never send one twice.
			const write = async (set: { state: AlertState; next: number }): Promise<AlertRule | null> => {
				counting.take(1);
				const w = await c.alerts.updateIf(rule.id, { where: { next: rule.next }, set: set as unknown as Record<string, unknown> });
				return w.applied ? (readFresh(w.data) ?? { ...rule, ...set }) : null;
			};
			let ev: EvaluatedRule;
			try {
				ev = await evaluateGroup(reader, c, site, rule.when, c.now);
			} catch (err) {
				held -= ALERT_RULE_OVERHEAD;
				if (err instanceof BudgetError && i > 0) {
					wait();
					break;
				}
				// The rule alone is over the budget, or a read failed outside the conditions: keep the status, note why, move on.
				const state: AlertState = { ...(rule.state ?? { status: "no_data", since: c.now }), checked: c.now, error: err instanceof BudgetError ? "This rule needs more queries than one check allows." : errText(err) };
				if (await write({ state, next: nextCheck(c.tz, c.now) })) res.checked.push(rule.id);
				continue;
			}
			held -= ALERT_RULE_OVERHEAD;
			const values = ev.conditions.map(({ outcome: o }) => ({ result: o.result, value: o.value, previous: o.previous, ...(o.change !== undefined ? { change: o.change } : {}), ...(o.reason ? { reason: o.reason } : {}) }));
			const t = transition(rule.state, { result: ev.result, through: ev.through, values }, rule, c.now);
			// Recipients a failed or deferred notice still owes, while the rule keeps the status that notice was about.
			const retry = !t.notice && !!rule.state?.pending?.length && (t.state.status === "firing" || (t.state.status === "ok" && rule.notifyRecovery));
			const { pending: _p, retries: _r, notified: _nt, ...rest } = t.state;
			// Without a provider nothing is sent: the status is stored and the last notice time stays.
			const notified = c.email ? t.state.notified : rule.state?.notified;
			const state: AlertState = { ...rest, ...(notified !== undefined ? { notified } : {}), ...(retry && rule.state?.pending ? { pending: rule.state.pending, retries: rule.state.retries ?? 0 } : {}) };
			const fresh = await write({ state, next: nextCheck(c.tz, c.now) });
			if (!fresh) continue;
			res.checked.push(rule.id);
			if (!c.email) continue;
			// Only current recipients: an address removed since a failed send is not retried.
			const current = new Set(fresh.recipients.map(lower));
			const to = t.notice ? fresh.recipients : retry ? (rule.state?.pending ?? []).filter((a) => current.has(lower(a))) : [];
			if (!to.length) continue;
			const kind: NoticeKind = t.notice ?? (state.status === "ok" ? "recovered" : "fired");
			owed.push({ rule: { ...fresh, state }, kind, ev, to });
			pendingOf.set(rule.id, { prev: rule.state, retry: !t.notice && retry });
		}
		res.notices = owed.length;
		if (c.email && owed.length) {
			held = owed.length * SEND_STATE_STATEMENTS;
			// The site's name, then the indicators of fired conditions while the budget lasts: one series request each,
			// and the annotations of each rule's span.
			const siteLabel = await Promise.resolve(c.siteName?.(site, take)).catch(() => undefined);
			const items = new Map<string, AlertEmailItem>();
			for (const o of owed) items.set(o.rule.id, await emailItem(c, reader, site, o, room));
			const byRecipient = new Map<string, Owed[]>();
			for (const o of owed) for (const addr of o.to) byRecipient.set(addr, [...(byRecipient.get(addr) ?? []), o]);
			const failedOf = new Map<string, string[]>();
			const deferredOf = new Map<string, string[]>();
			let lastError = "";
			let messages = 0;
			for (const [addr, list] of byRecipient) {
				// At most `ALERT_MAX_EMAILS_PER_TICK` messages: the other recipients wait for the next tick.
				if (messages >= ALERT_MAX_EMAILS_PER_TICK) {
					for (const o of list) deferredOf.set(o.rule.id, [...(deferredOf.get(o.rule.id) ?? []), addr]);
					continue;
				}
				messages++;
				const msg = renderAlertEmail({ site: siteLabel, tz: c.tz, items: list.map((o) => items.get(o.rule.id) as AlertEmailItem), alertsUrl: c.alertsUrl(site), generatedAt: c.now });
				try {
					// One message per recipient, `to` only, never `cc`.
					await c.email.send({ to: addr, subject: msg.subject, text: msg.text, html: msg.html });
					res.sent++;
				} catch (err) {
					res.failed.push(addr);
					lastError = errText(err);
					for (const o of list) failedOf.set(o.rule.id, [...(failedOf.get(o.rule.id) ?? []), addr]);
				}
			}
			// Send state: failed recipients are retried on the next ticks, twice, then left until the next notice;
			// deferred ones go out on the next tick without using a retry. Written onto the record only while it is the
			// one this tick wrote.
			for (const o of owed) {
				const failed = failedOf.get(o.rule.id) ?? [];
				const deferred = deferredOf.get(o.rule.id) ?? [];
				const had = pendingOf.get(o.rule.id);
				if (!failed.length && !deferred.length && !had?.retry) continue;
				const used = had?.retry ? (had.prev?.retries ?? 0) : 0;
				const { pending: _p, retries: _r, ...base } = o.rule.state ?? { status: "firing" as const, since: c.now, checked: c.now };
				const again = failed.length > 0 && used < MAIL_MAX_RETRIES;
				const pending = [...(again ? failed : []), ...deferred];
				let state: AlertState = failed.length ? { ...base, error: lastError } : base;
				if (pending.length) state = { ...state, pending, retries: again ? used + 1 : used };
				if (failed.length && !again) c.log?.warn(`alerts: ${failed.length} recipient(s) of rule ${o.rule.id} failed after ${MAIL_MAX_RETRIES} retries`);
				counting.take(SEND_STATE_STATEMENTS);
				await c.alerts.updateIf(o.rule.id, { where: { next: o.rule.next }, set: { state, ...(pending.length ? { next: c.now + RETRY_DELAY } : {}) } });
			}
		}
		res.statements = counting.used();
		return res;
	} finally {
		await c.kv.delete(LOCK_KEY);
	}
}

/** The email block of one notified rule; indicators are read only while the budget lasts. */
async function emailItem(c: AlertTickCtx, r: SignalReader, site: string, o: Owed, room: (n: number) => boolean): Promise<AlertEmailItem> {
	return itemOf(r, site, o.rule, o.kind, o.ev, room, c.reportUrl(o.rule), (ec) => o.kind !== "recovered" && ec.outcome.result === true, o.rule.state?.since ?? c.now);
}

async function itemOf(
	r: SignalReader,
	site: string,
	rule: Pick<AlertRule, "id" | "name" | "when">,
	kind: NoticeKind,
	ev: EvaluatedRule,
	room: (n: number) => boolean,
	reportUrl: string,
	withSeries: (ec: EvaluatedCondition) => boolean,
	since: number,
): Promise<AlertEmailItem> {
	const conditions: AlertEmailItem["conditions"] = [];
	let from = "";
	let to = "";
	for (const ec of ev.conditions) {
		const span = ec.report.periods.baseline ?? ec.report.periods.current;
		if (!from || span.from < from) from = span.from;
		if (ec.report.periods.current.to > to) to = ec.report.periods.current.to;
		let series: { values: Array<number | null>; accentFrom: number } | null = null;
		if (withSeries(ec) && room(ALERT_READ_STATEMENTS)) series = await readSeries(r, site, ec).catch(() => null);
		conditions.push({ condition: ec.condition, report: ec.report, label: signalWords(ec.condition.signal, ev.names), ...(series ? { series } : {}) });
	}
	const annotations = from && room(1) ? await r.annotations(from, to).catch(() => []) : [];
	return { id: rule.id, name: rule.name, kind, since, sentence: ruleSentence(rule, ev.names), conditions, annotations, reportUrl };
}

/** The block of a test send: the rule checked at the given time, with a sparkline for each condition a daily report serves while the budget lasts. */
export async function testEmailItem(env: AlertEvalEnv & Pick<AlertTickCtx, "reportUrl">, rule: Pick<AlertRule, "id" | "name" | "when" | "site">, now: number): Promise<AlertEmailItem> {
	const counting = countingDb(await env.db(rule.site), ALERT_STATEMENT_BUDGET);
	const r = await env.reader(rule.site, counting.db, now, counting.take);
	const ev = await evaluateGroup(r, env, rule.site, rule.when, now);
	return itemOf(r, rule.site, rule, "fired", ev, (n) => counting.used() + n <= ALERT_STATEMENT_BUDGET, env.reportUrl(rule), () => true, now);
}

// ── Host wiring ─────────────────────────────────────────────────────────────

/** The admin page of the report a rule's first condition reads. */
export function reportPath(report: string): string {
	if (report.startsWith("search_")) return "/search";
	if (report === "satisfaction") return "/satisfaction";
	if (report === "revenue") return "/revenue";
	if (["channels", "sources", "campaigns"].includes(report)) return "/sources";
	if (["pages", "entry_pages", "not_found"].includes(report)) return "/pages";
	if (["countries", "devices", "browsers"].includes(report)) return "/audience";
	if (["goals", "events", "funnels"].includes(report)) return "/behavior";
	return "/";
}

/** Admin link of a page of this plugin; another site than the local one is named in `site`. */
export function adminLink(origin: string, path: string, site: string, localSite: string): string {
	const sep = path.includes("?") ? "&" : "?";
	return `${origin.replace(/\/+$/, "")}/_emdash/admin/plugins/${PLUGIN_ID}${path}${site === localSite ? "" : `${sep}site=${encodeURIComponent(site)}`}`;
}

/**
 * The evaluation context of the host: reports through `answer` (lean) over the given counting database, with one
 * goal, segment and raw window read per run shared by every report (`Preloaded`), and every storage and KV call
 * charged to the budget. `origin` is `siteOrigin`, else the host site URL; `name` the host site name.
 */
export function alertDeps(
	env: DataEnv,
	base: DataCtx,
	s: Pick<Settings, "siteId" | "siteTimezone" | "siteOrigin" | "satisfactionMinMeasured">,
	origin: string,
	name?: string,
): AlertEvalEnv & Pick<AlertTickCtx, "reportUrl" | "alertsUrl" | "siteName"> {
	const host = s.siteOrigin || origin;
	return {
		siteName: siteNameOf(base, s.siteId, name),
		tz: s.siteTimezone,
		minMeasured: s.satisfactionMinMeasured,
		db: env.db,
		reportUrl: (rule) => adminLink(host, reportPath(conditionsOf(rule.when)[0]?.signal.report ?? "overview"), rule.site, s.siteId),
		alertsUrl: (site) => adminLink(host, "/alerts", site, s.siteId),
		async reader(site, db, now, take) {
			const ctx = countedCtx(base, take);
			const preloaded: Preloaded = { annotations: { items: [], truncated: false }, memo: new Map() };
			const routed: DataEnv = { ...env, db: async (other?: string) => (other === undefined || other === site ? db : env.db(other)), now: () => now };
			const nameOf = async (coll: "goals" | "funnels" | "segments", id: string) => {
				const it = (await ctx.storage[coll]?.get(id)) as { site?: unknown; name?: unknown } | null;
				return it?.site === site && typeof it.name === "string" ? it.name : undefined;
			};
			return {
				dispatch: (b) => answer(routed, ctx, b, preloaded),
				lastFinal: (source) => lastFinal({ db, site } as Parameters<typeof lastFinal>[0], source),
				async annotations(from, to) {
					const { items } = await loadAnnotations(ctx.storage.annotations, site, from, to, s.siteTimezone);
					return items
						.sort((a, b) => a.ts - b.ts)
						.map((a) => ({ day: dayInZone(a.ts, s.siteTimezone), text: a.text }));
				},
				goalName: (id) => nameOf("goals", id),
				funnelName: (id) => nameOf("funnels", id),
				segmentName: (id) => nameOf("segments", id),
			};
		},
	};
}

