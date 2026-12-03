/**
 * Alert rule editor of the Alerts page: name, a preset to start from, one group of conditions with one nested group
 * level, filters or a segment per condition, the advanced options (minimum volume, cooldown, recovery notice),
 * recipients, a live preview of the draft (`alerts/preview`), Send test and Save (`alerts/save`).
 */
import { Button } from "@cloudflare/kumo";
import { useEffect, useRef, useState } from "react";
import {
	ALERT_COOLDOWNS,
	ALERT_METRICS,
	ALERT_NAME_MAX,
	ALERT_PRESETS,
	ALERT_STATEMENT_BUDGET,
	ALERT_WINDOWS,
	type AlertBaseline,
	type AlertCooldown,
	AlertDraftSchema,
	AlertInputSchema,
	type AlertPresetId,
	type AlertPreviewAnswer,
	type AlertQuantity,
	type AlertView,
	type AlertWindow,
	checkStatements,
	type Condition,
	ConditionSchema,
	type ConditionReason,
	conditionsOf,
	defaultBaseline,
	fromPreset,
	type Group,
	isGroup,
	isSearchSignal,
	MAX_ALERT_CONDITIONS,
	MAX_ALERT_FILTERS,
	MAX_ALERT_RECIPIENTS,
	overBudgetText,
	quantitiesFor,
	RAW_ONLY_SIGNALS,
	type Signal,
	thresholdText,
	thresholdUnit,
	type ThresholdUnit,
} from "../../alerts/schema.js";
import { type Format, fmt } from "../../charts/geometry.js";
import type { Filter } from "../../query/filters.js";
import { call, errorText, type FunnelItem, type SegmentItem } from "../api.js";
import { FilterBar } from "./FilterBar.js";
import { IMPACT_OPTIONS, KeyInput, type KeyKind, optionId, type TargetOption, TargetSelect } from "./ImpactPanel.js";
import { Disclosure, Notice, Segmented } from "./ui.js";
import type { SuggestSource } from "./ValueInput.js";
import { SuggestInput } from "./ValueInput.js";

/** The metric picker of a condition: the annotation targets that alerts read, plus funnel steps and not found pages. */
export const ALERT_OPTIONS: readonly TargetOption[] = [
	...IMPACT_OPTIONS.filter((o) => (ALERT_METRICS as Record<string, readonly string[]>)[o[1]]?.includes(o[2])),
	["Funnels", "funnels", "sessions", "Step sessions", "number", "funnel"],
	["Funnels", "funnels", "conversion", "Step conversion", "percent", "funnel"],
	["Funnels", "funnels", "drop_off", "Step drop-off", "percent", "funnel"],
	["Not found", "not_found", "hits", "Not found hits", "number"],
];

export const EDITOR_TEXT = {
	newTitle: "New alert rule",
	editTitle: "Edit alert rule",
	startFrom: "Start from",
	blank: "A blank rule",
	match: "Notify when",
	all: "All of these",
	any: "Any of these",
	addCondition: "Add condition",
	addGroup: "Add group",
	removeCondition: "Remove condition",
	removeGroup: "Remove group",
	groupHint: "A group is one condition of the rule: its own conditions joined by All or Any.",
	filters: "Filters and segment",
	advanced: "Advanced",
	recipients: `Recipients (one per line, at most ${MAX_ALERT_RECIPIENTS})`,
	hiddenRecipients: (n: number) => `${n} ${n === 1 ? "recipient" : "recipients"}, visible to Admins only. Enter the addresses again to save.`,
	recovery: "Send a notice when the rule recovers",
	preview: "Preview",
	previewHint: "Figures of the last complete days, as the next check would read them.",
	previewWaiting: "The preview runs once the rule is complete.",
	refresh: "Refresh preview",
	sendTest: "Send test",
	sendTestHint: "Send test goes to your own address only, at most once a minute per site.",
	save: "Save rule",
	cancel: "Cancel",
	toSave: (why: string) => `Save is off: ${why}`,
	noProvider: "No email provider is configured. Rules are still checked and show their status here, but nothing is sent until a provider is active.",
	testSent: (to: string) => `A test email was sent to ${to}.`,
	budget: overBudgetText,
	usage: (n: number) => `About ${n} of ${ALERT_STATEMENT_BUDGET} queries per check.`,
} as const;

const WINDOW_LABELS: Record<AlertWindow, string> = { 1: "Yesterday", 7: "Last 7 days", 14: "Last 14 days", 28: "Last 28 days" };
const BASELINE_LABELS: Record<AlertBaseline, string> = { none: "No baseline", previous: "The window before", week_ago: "A week earlier", year: "A year earlier" };
const COOLDOWN_LABELS: Record<AlertCooldown, string> = {
	0: "Notify once, again only after it recovered",
	1: "Notify again every day while it fires",
	3: "Notify again every 3 days while it fires",
	7: "Notify again every 7 days while it fires",
};
export const REASON_WORDS: Record<ConditionReason, string> = {
	no_data: "No data in the window",
	below_floor: "Below the volume floor",
	noise: "Within the usual noise",
	error: "The read failed",
	raw_only: "Outside the detailed data window",
	search_not_final: "Search data for this window is not final yet",
};
/** The suffix after a threshold input. */
const UNIT_SUFFIX: Record<ThresholdUnit, string> = { count: "", percent: "%", pp: "pp", points: "points", positions: "positions", seconds: "seconds", decimal: "", amount: "" };

// ── Pure draft helpers (exported for tests) ──────────────────────────────────

/** What the test select offers: a value above or below a threshold, or a rise or fall against the baseline. */
export type TestChoice = "above" | "below" | "rises" | "falls";
export const TEST_LABELS: Record<TestChoice, string> = { above: "is above", below: "is below", rises: "rises by more than", falls: "falls by more than" };

export type SearchBy = "site" | "page" | "query";
const SEARCH_REPORTS: Record<SearchBy, Signal["report"]> = { site: "search_overview", page: "search_pages", query: "search_queries" };

/** The picker id of a signal: Search rows pick the site-wide entry and a separate "For" choice. */
export const choiceOf = (s: Pick<Signal, "report" | "metric">): string => (isSearchSignal(s) ? `search_overview:${s.metric}` : `${s.report}:${s.metric}`);
export const searchByOf = (s: Pick<Signal, "report">): SearchBy => (s.report === "search_pages" ? "page" : s.report === "search_queries" ? "query" : "site");
export const optionOfSignal = (s: Pick<Signal, "report" | "metric">) => ALERT_OPTIONS.find((o) => optionId(o) === choiceOf(s));

export function testChoiceOf(c: Pick<Condition, "test">): TestChoice {
	const up = c.test.cmp === "gt" || c.test.cmp === "gte";
	if (c.test.of === "value") return up ? "above" : "below";
	return up ? "rises" : "falls";
}

/** The number in the threshold input: a change is shown without its sign, which the test choice carries. */
export const shownValue = (c: Pick<Condition, "test">): number => (c.test.of === "value" ? c.test.value : Math.abs(c.test.value));

/** A new condition: Sessions fall by more than 30% in the last 7 days against the 7 days before. */
export const blankCondition = (): Condition => ({ signal: { report: "overview", metric: "sessions" }, window: 7, baseline: "previous", test: { of: "change_pct", cmp: "lt", value: -30 } });

/** Keeps the test, the baseline and the window valid for the condition's signal. */
function fit(c: Condition): Condition {
	const allowed = quantitiesFor(c.signal.report, c.signal.metric);
	let test = c.test;
	if (!allowed.includes(test.of)) test = { ...test, of: allowed.includes("change_abs") ? "change_abs" : "value" };
	let baseline = c.baseline;
	if (test.of === "value") baseline = "none";
	else if (baseline === "none") baseline = defaultBaseline(c.window);
	if (baseline === "year" && RAW_ONLY_SIGNALS.has(c.signal.report)) baseline = defaultBaseline(c.window);
	return { ...c, test, baseline };
}

/** A new metric: the row and its params start empty; filters, segment and the window stay. */
export function setMetric(c: Condition, id: string, searchBy: SearchBy = "site"): Condition {
	const o = ALERT_OPTIONS.find((x) => optionId(x) === id);
	if (!o) return c;
	const report = (o[5] === "search" ? SEARCH_REPORTS[searchBy] : o[1]) as Signal["report"];
	const { params: _p, ...rest } = c.signal;
	return fit({ ...c, signal: { ...rest, report, metric: o[2] } });
}

export function setSearchBy(c: Condition, by: SearchBy): Condition {
	const { params, ...rest } = c.signal;
	const { key: _k, ...keep } = params ?? {};
	return fit({ ...c, signal: { ...rest, report: SEARCH_REPORTS[by], ...(Object.keys(keep).length ? { params: keep } : {}) } });
}

export function setParam(c: Condition, name: "key" | "goal" | "funnel", value: string): Condition {
	const { [name]: _old, ...rest } = c.signal.params ?? {};
	const params = value ? { ...rest, [name]: value } : rest;
	const { params: _p, ...signal } = c.signal;
	return { ...c, signal: Object.keys(params).length ? { ...signal, params } : signal };
}

export function setTestChoice(c: Condition, choice: TestChoice): Condition {
	const n = shownValue(c);
	if (choice === "above" || choice === "below") return fit({ ...c, test: { of: "value", cmp: choice === "above" ? "gt" : "lt", value: n } });
	const allowed = quantitiesFor(c.signal.report, c.signal.metric);
	const of: AlertQuantity = c.test.of !== "value" ? c.test.of : allowed.includes("change_pct") ? "change_pct" : "change_abs";
	return fit({ ...c, test: { of, cmp: choice === "rises" ? "gt" : "lt", value: choice === "rises" ? n : -n } });
}

/** The threshold as typed: a fall is stored negative. Strictness (`gte`, `lte`) of a stored test stays. */
export function setAmount(c: Condition, n: number): Condition {
	const value = c.test.of === "value" ? n : testChoiceOf(c) === "falls" ? -Math.abs(n) : Math.abs(n);
	return { ...c, test: { ...c.test, value } };
}

export function setWindow(c: Condition, window: AlertWindow): Condition {
	const baseline = c.baseline === defaultBaseline(c.window) ? defaultBaseline(window) : c.baseline;
	return fit({ ...c, window, baseline });
}

/** Display format of a figure in raw report units (a rate as a fraction, the score as a signed fraction). */
export function figureFormat(s: Pick<Signal, "report" | "metric" | "params">): Format {
	if (s.params?.currency) return `money:${s.params.currency}`;
	return optionOfSignal(s)?.[4] ?? "number";
}

/** A tested quantity with its sign and unit: `-34.2%`, `+2.5 pp`, `1,204`. */
export function testedText(v: number | null, unit: ThresholdUnit, of: AlertQuantity, currency?: string): string {
	if (v === null || !Number.isFinite(v)) return "-";
	const sign = of === "value" ? (v < 0 ? "-" : "") : v > 0 ? "+" : v < 0 ? "-" : "";
	return `${sign}${thresholdText(v, unit, currency)}`;
}

/** Recipients typed one per line (commas and semicolons separate too). */
export const recipientList = (text: string): string[] =>
	text
		.split(/[\n,;]+/)
		.map((r) => r.trim())
		.filter(Boolean);

// ── Draft ────────────────────────────────────────────────────────────────────

export interface Draft {
	id?: string | undefined;
	name: string;
	enabled: boolean;
	when: Group;
	cooldownDays: AlertCooldown;
	notifyRecovery: boolean;
	/** The recipients textarea. */
	recipients: string;
	/** Stored recipients the caller cannot see (below Admin). */
	hidden: number;
	/** The preset the rule started from, empty for none. */
	preset: string;
}

export function draftOf(v: AlertView): Draft {
	return {
		id: v.id,
		name: v.name,
		enabled: v.enabled,
		when: structuredClone(v.when),
		cooldownDays: v.cooldownDays,
		notifyRecovery: v.notifyRecovery,
		recipients: (v.recipients ?? []).join("\n"),
		hidden: v.recipients ? 0 : v.recipientCount,
		preset: "",
	};
}

export const blankDraft = (): Draft => ({ name: "", enabled: true, when: { op: "and", items: [blankCondition()] }, cooldownDays: 0, notifyRecovery: false, recipients: "", hidden: 0, preset: "" });

/** A new draft from a preset; the recipients typed so far stay. */
export function presetDraft(id: AlertPresetId, keep: Pick<Draft, "recipients"> = { recipients: "" }): Draft {
	const p = fromPreset(id, { recipients: [] });
	return { name: p.name, enabled: true, when: p.when as Group, cooldownDays: (p.cooldownDays ?? 0) as AlertCooldown, notifyRecovery: p.notifyRecovery ?? false, recipients: keep.recipients, hidden: 0, preset: id };
}

/** The draft as `alerts/save` takes it. */
export const inputOf = (d: Draft) => ({ ...(d.id ? { id: d.id } : {}), name: d.name.trim(), enabled: d.enabled, when: d.when, cooldownDays: d.cooldownDays, notifyRecovery: d.notifyRecovery, recipients: recipientList(d.recipients) });

/** The first reason the draft cannot be saved, or null. */
export function saveProblem(d: Draft): string | null {
	// The server's estimate: the check's own statements plus the rule's.
	const n = checkStatements(d.when);
	if (n > ALERT_STATEMENT_BUDGET) return EDITOR_TEXT.budget(n);
	const r = AlertInputSchema.safeParse(inputOf(d));
	if (r.success) return null;
	const i = r.error.issues[0];
	if (!i) return "the rule is not complete.";
	if (i.path[0] === "recipients") return recipientList(d.recipients).length ? (i.message.startsWith("Use ") ? i.message : `at most ${MAX_ALERT_RECIPIENTS} recipients.`) : "add at least one recipient.";
	if (i.path[0] === "name") return i.message === "Give the rule a name." ? "give the rule a name." : i.message;
	return i.message;
}

/** Update the item at `path` (indexes into `items`, at most two deep). */
function mapAt(g: Group, path: readonly number[], f: (x: Condition | Group) => Condition | Group | null): Group {
	const [i, ...rest] = path;
	const items = g.items.flatMap((x, j) => {
		if (j !== i) return [x];
		if (!rest.length) {
			const y = f(x);
			return y ? [y] : [];
		}
		return isGroup(x) ? [mapAt(x, rest, f)] : [x];
	});
	return { ...g, items };
}

// ── Components ───────────────────────────────────────────────────────────────

interface Lists {
	goals: ReadonlyMap<string, string>;
	funnels: readonly FunnelItem[];
	segments: readonly SegmentItem[];
}

interface RowProps extends Lists {
	c: Condition;
	n: number;
	searchOn: boolean;
	source: SuggestSource;
	canRemove: boolean;
	onChange(c: Condition): void;
	onRemove(): void;
}

function ConditionRow({ c, n, searchOn, source, goals, funnels, segments, canRemove, onChange, onRemove }: RowProps) {
	const o = optionOfSignal(c.signal);
	const kind = o?.[5];
	const by = searchByOf(c.signal);
	const allowed = quantitiesFor(c.signal.report, c.signal.metric);
	const choice = testChoiceOf(c);
	const unit = thresholdUnit(c.signal.report, c.signal.metric, c.test.of);
	const suffix = unit === "amount" ? (c.signal.params?.currency ?? "") : UNIT_SUFFIX[unit];
	const check = ConditionSchema.safeParse(c);
	const issue = check.success ? null : (check.error.issues[0]?.message ?? null);
	const funnel = funnels.find((f) => f.id === c.signal.params?.funnel);
	const steps = Math.min(6, Math.max(2, ((funnel?.data as { steps?: unknown[] } | undefined)?.steps?.length ?? 6)));
	const filters = c.signal.filters ?? [];
	const narrowed = filters.length + (c.signal.segment ? 1 : 0);
	const label = `Condition ${n}`;
	const baselines = (["previous", "week_ago", "year"] as const).filter((b) => b !== "year" || !RAW_ONLY_SIGNALS.has(c.signal.report));
	return (
		<fieldset className="ca-alert-cond" aria-label={label}>
			<legend>{label}</legend>
			<div className="ca-actions ca-alert-line">
				<label className="ca-field">
					<span className="ca-field-label">Metric</span>
					<TargetSelect label={`Metric, condition ${n}`} value={choiceOf(c.signal)} searchOn={searchOn || isSearchSignal(c.signal)} options={ALERT_OPTIONS} onChange={(id) => onChange(setMetric(c, id))} />
				</label>
				{kind === "search" && (
					<label className="ca-field">
						<span className="ca-field-label">For</span>
						<select aria-label={`For, condition ${n}`} value={by} onChange={(e) => onChange(setSearchBy(c, e.target.value as SearchBy))}>
							<option value="site">The whole site</option>
							<option value="page">One page</option>
							<option value="query">One query</option>
						</select>
					</label>
				)}
				{kind === "search" && by !== "site" && <KeyInput kind={by === "page" ? "page" : "search"} value={c.signal.params?.key ?? ""} goals={goals} source={{ ...source, scope: "search" }} onChange={(v) => onChange(setParam(c, "key", v))} />}
				{kind && kind !== "search" && kind !== "funnel" && (
					<KeyInput kind={kind as KeyKind} value={kind === "goal" ? (c.signal.params?.goal ?? "") : (c.signal.params?.key ?? "")} goals={goals} source={source} onChange={(v) => onChange(setParam(c, kind === "goal" ? "goal" : "key", v))} />
				)}
				{kind === "funnel" && (
					<>
						<label className="ca-field">
							<span className="ca-field-label">Funnel</span>
							<select aria-label={`Funnel, condition ${n}`} value={c.signal.params?.funnel ?? ""} onChange={(e) => onChange(setParam(c, "funnel", e.target.value))}>
								<option value="">Choose a funnel</option>
								{funnels.map((f) => (
									<option key={f.id} value={f.id}>
										{f.data.name}
									</option>
								))}
							</select>
						</label>
						<label className="ca-field">
							<span className="ca-field-label">Step</span>
							<select aria-label={`Step, condition ${n}`} value={c.signal.params?.key ?? ""} onChange={(e) => onChange(setParam(c, "key", e.target.value))}>
								<option value="">Choose a step</option>
								{Array.from({ length: steps }, (_, i) => (
									<option key={i} value={String(i + 1)}>
										Step {i + 1}
									</option>
								))}
							</select>
						</label>
					</>
				)}
				{c.signal.report === "not_found" && (
					<label className="ca-field">
						<span className="ca-field-label">Page (optional)</span>
						<SuggestInput dim="page" value={c.signal.params?.key ?? ""} onChange={(v) => onChange(setParam(c, "key", v))} source={source} label={`Page, condition ${n}`} placeholder="/old-page" />
					</label>
				)}
			</div>
			<div className="ca-actions ca-alert-line">
				<label className="ca-field">
					<span className="ca-field-label">Window</span>
					<select aria-label={`Window, condition ${n}`} value={c.window} onChange={(e) => onChange(setWindow(c, Number(e.target.value) as AlertWindow))}>
						{ALERT_WINDOWS.map((w) => (
							<option key={w} value={w}>
								{WINDOW_LABELS[w]}
							</option>
						))}
					</select>
				</label>
				<label className="ca-field">
					<span className="ca-field-label">Test</span>
					<select aria-label={`Test, condition ${n}`} value={choice} onChange={(e) => onChange(setTestChoice(c, e.target.value as TestChoice))}>
						{(Object.keys(TEST_LABELS) as TestChoice[]).map((t) => (
							<option key={t} value={t}>
								{TEST_LABELS[t]}
							</option>
						))}
					</select>
				</label>
				<label className="ca-field">
					<span className="ca-field-label">Threshold</span>
					<span className="ca-alert-value">
						<input
							type="number"
							inputMode="decimal"
							className="ca-num-input"
							aria-label={`Threshold, condition ${n}`}
							value={Number.isFinite(shownValue(c)) ? String(shownValue(c)) : ""}
							min={c.test.of === "value" ? undefined : 0}
							step="any"
							onChange={(e) => onChange(setAmount(c, e.target.value === "" ? Number.NaN : Number(e.target.value)))}
						/>
						{c.test.of !== "value" && allowed.includes("change_pct") ? (
							<select aria-label={`Unit, condition ${n}`} value={c.test.of} onChange={(e) => onChange({ ...c, test: { ...c.test, of: e.target.value as AlertQuantity } })}>
								<option value="change_pct">%</option>
								<option value="change_abs">{UNIT_SUFFIX[thresholdUnit(c.signal.report, c.signal.metric, "change_abs")] || (unit === "amount" ? "amount" : "in its unit")}</option>
							</select>
						) : (
							suffix && <span className="ca-alert-suffix">{suffix}</span>
						)}
					</span>
				</label>
				{c.test.of !== "value" && (
					<label className="ca-field">
						<span className="ca-field-label">Compared with</span>
						<select aria-label={`Compared with, condition ${n}`} value={c.baseline} onChange={(e) => onChange({ ...c, baseline: e.target.value as AlertBaseline })}>
							{baselines.map((b) => (
								<option key={b} value={b}>
									{BASELINE_LABELS[b]}
								</option>
							))}
						</select>
					</label>
				)}
			</div>
			<Disclosure label={narrowed ? `${EDITOR_TEXT.filters} (${narrowed})` : EDITOR_TEXT.filters} open={narrowed > 0}>
				<div className="ca-stack">
					{segments.length > 0 && (
						<label className="ca-field">
							<span className="ca-field-label">Segment</span>
							<select
								aria-label={`Segment, condition ${n}`}
								value={c.signal.segment ?? ""}
								onChange={(e) => {
									const { segment: _s, ...signal } = c.signal;
									onChange({ ...c, signal: e.target.value ? { ...signal, segment: e.target.value } : signal });
								}}
							>
								<option value="">All visitors</option>
								{segments.map((s) => (
									<option key={s.id} value={s.id}>
										{s.data.name}
									</option>
								))}
							</select>
						</label>
					)}
					<FilterBar
						filters={filters}
						suggest={{ ...source, scope: isSearchSignal(c.signal) ? "search" : "traffic" }}
						onChange={(next: Filter[]) => {
							const { filters: _f, ...signal } = c.signal;
							onChange({ ...c, signal: next.length ? { ...signal, filters: next } : signal });
						}}
					/>
					<p className="ca-small">At most {MAX_ALERT_FILTERS} filters per condition.</p>
				</div>
			</Disclosure>
			{issue && (
				<p role="alert" className="ca-field-error">
					{issue}
				</p>
			)}
			{canRemove && (
				<Button size="sm" variant="ghost" className="ca-alert-remove" aria-label={`${EDITOR_TEXT.removeCondition} ${n}`} onClick={onRemove}>
					{EDITOR_TEXT.removeCondition}
				</Button>
			)}
		</fieldset>
	);
}

function MatchToggle({ op, label, onChange }: { op: Group["op"]; label: string; onChange(op: Group["op"]): void }) {
	return <Segmented radio label={label} value={op} options={[["and", EDITOR_TEXT.all], ["or", EDITOR_TEXT.any]]} onChange={onChange} />;
}

interface GroupProps extends Lists {
	when: Group;
	searchOn: boolean;
	source: SuggestSource;
	onChange(g: Group): void;
}

function GroupEditor({ when, searchOn, source, onChange, ...lists }: GroupProps) {
	const total = conditionsOf(when).length;
	const full = total >= MAX_ALERT_CONDITIONS;
	// Reading order numbers (`conditionsOf`), the same as the preview's.
	let n = 0;
	const row = (c: Condition, path: number[], canRemove: boolean) => {
		n += 1;
		return <ConditionRow key={path.join(".")} c={c} n={n} searchOn={searchOn} source={source} canRemove={canRemove} onChange={(x) => onChange(mapAt(when, path, () => x))} onRemove={() => onChange(mapAt(when, path, () => null))} {...lists} />;
	};
	return (
		<div className="ca-stack ca-alert-group">
			<MatchToggle op={when.op} label={EDITOR_TEXT.match} onChange={(op) => onChange({ ...when, op })} />
			{when.items.map((it, i) =>
				isGroup(it) ? (
					<fieldset key={`g${i}`} className="ca-alert-nested" aria-label={`Group ${i + 1}`}>
						<legend>Group</legend>
						<MatchToggle op={it.op} label={`Group ${i + 1} matches`} onChange={(op) => onChange(mapAt(when, [i], (g) => ({ ...(g as Group), op })))} />
						{it.items.map((c, j) => (isGroup(c) ? null : row(c, [i, j], it.items.length > 1)))}
						<div className="ca-actions">
							<Button size="sm" disabled={full} onClick={() => onChange(mapAt(when, [i], (g) => ({ ...(g as Group), items: [...(g as Group).items, blankCondition()] })))}>
								{EDITOR_TEXT.addCondition} to this group
							</Button>
							<Button size="sm" variant="ghost" onClick={() => onChange(mapAt(when, [i], () => null))} disabled={when.items.length <= 1}>
								{EDITOR_TEXT.removeGroup}
							</Button>
						</div>
					</fieldset>
				) : (
					row(it, [i], when.items.length > 1)
				),
			)}
			<div className="ca-actions">
				<Button size="sm" disabled={full} onClick={() => onChange({ ...when, items: [...when.items, blankCondition()] })}>
					{EDITOR_TEXT.addCondition}
				</Button>
				<Button size="sm" disabled={full} onClick={() => onChange({ ...when, items: [...when.items, { op: when.op === "and" ? "or" : "and", items: [blankCondition()] }] })}>
					{EDITOR_TEXT.addGroup}
				</Button>
				<span className="ca-small">
					{total} of {MAX_ALERT_CONDITIONS} conditions. {EDITOR_TEXT.groupHint}
				</span>
			</div>
		</div>
	);
}

/** The live preview of a draft: each condition's figures and result, and whether the rule would notify now. */
function Preview({ draft, site, formats }: { draft: Draft; site: { site?: string }; formats: Format[] }) {
	const body = { name: draft.name.trim() || "Preview", enabled: true, when: draft.when, cooldownDays: draft.cooldownDays, notifyRecovery: draft.notifyRecovery, recipients: [] };
	const estimate = checkStatements(draft.when);
	const ready = AlertDraftSchema.safeParse(body).success && estimate <= ALERT_STATEMENT_BUDGET;
	const key = ready ? JSON.stringify(draft.when) : "";
	const [st, setSt] = useState<{ data: AlertPreviewAnswer | null; error: string | null; loading: boolean }>({ data: null, error: null, loading: false });
	const [n, setN] = useState(0);
	const seq = useRef(0);
	useEffect(() => {
		if (!key) return;
		const mine = ++seq.current;
		const t = setTimeout(() => {
			setSt((s) => ({ ...s, loading: true, error: null }));
			call<AlertPreviewAnswer>("alerts/preview", { ...site, rule: body }).then(
				(data) => mine === seq.current && setSt({ data, error: null, loading: false }),
				(e: unknown) => mine === seq.current && setSt({ data: null, error: errorText(e), loading: false }),
			);
		}, 600);
		return () => clearTimeout(t);
	}, [key, n]);
	const conds = conditionsOf(draft.when);
	return (
		<section className="ca-panel ca-alert-preview" aria-label={EDITOR_TEXT.preview} aria-busy={st.loading}>
			<div className="ca-panel-head">
				<h3>{EDITOR_TEXT.preview}</h3>
				<Button size="sm" variant="ghost" disabled={!ready || st.loading} onClick={() => setN((x) => x + 1)}>
					{EDITOR_TEXT.refresh}
				</Button>
			</div>
			<p className="ca-small">{EDITOR_TEXT.previewHint}</p>
			{!ready && <Notice tone="info">{EDITOR_TEXT.previewWaiting}</Notice>}
			{ready && st.error && <Notice tone="error">{st.error}</Notice>}
			{ready && st.data && (
				<>
					<Notice tone={st.data.wouldNotify ? "warning" : "info"} label={st.data.wouldNotify ? "Would notify" : "Would not notify"}>
						{st.data.message}
					</Notice>
					<div className="ca-table-scroll">
						<table aria-label="Preview by condition">
							<thead>
								<tr>
									<th>Condition</th>
									<th className="ca-num">Window</th>
									<th className="ca-num">Baseline</th>
									<th className="ca-num">Tested</th>
									<th>Result</th>
								</tr>
							</thead>
							<tbody>
								{st.data.conditions.map((r) => {
									const c = conds[r.index];
									const f = formats[r.index] ?? "number";
									return (
										<tr key={r.index}>
											<td>
												{r.sentence}
												{r.floor && (
													<span className="ca-cell-note">
														{" "}
														Floor: {fmt(r.floor.min)} {r.floor.base}; {fmt(r.floor.current)} now{r.floor.baseline !== null ? `, ${fmt(r.floor.baseline)} before` : ""}.
													</span>
												)}
											</td>
											<td className="ca-num" title={`${r.periods.current.from} to ${r.periods.current.to}`}>
												{fmt(r.value, f)}
											</td>
											<td className="ca-num" title={r.periods.baseline ? `${r.periods.baseline.from} to ${r.periods.baseline.to}` : undefined}>
												{r.periods.baseline ? fmt(r.previous, f) : "-"}
											</td>
											<td className="ca-num">{testedText(r.tested, r.unit, c?.test.of ?? "value", c?.signal.params?.currency)}</td>
											<td>
												<span className="ca-alert-result" data-result={r.result === true ? "met" : r.result === false ? "not-met" : "unknown"}>
													{r.result === true ? "Met" : r.result === false ? "Not met" : "Unknown"}
												</span>
												{r.reason && <span className="ca-cell-note"> {REASON_WORDS[r.reason]}</span>}
											</td>
										</tr>
									);
								})}
							</tbody>
						</table>
					</div>
					<p className="ca-small">{EDITOR_TEXT.usage(estimate)}</p>
				</>
			)}
		</section>
	);
}

export interface AlertEditorProps extends Lists {
	draft: Draft;
	/** Body field `site` of the alert routes (left out for the local site). */
	site: { site?: string };
	searchOn: boolean;
	provider: boolean;
	source: SuggestSource;
	onCancel(): void;
	onSaved(v: AlertView | null): void;
}

export function AlertEditor({ draft, site, searchOn, provider, source, onCancel, onSaved, ...lists }: AlertEditorProps) {
	const [d, setD] = useState(draft);
	const [error, setError] = useState<string | null>(null);
	const [msg, setMsg] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const problem = saveProblem(d);
	const presets = ALERT_PRESETS.filter((p) => searchOn || !p.search);
	const conds = conditionsOf(d.when);
	const set = (p: Partial<Draft>) => setD({ ...d, ...p });
	const save = async () => {
		setError(null);
		setMsg(null);
		const r = AlertInputSchema.safeParse(inputOf(d));
		if (!r.success || problem) return;
		setBusy(true);
		try {
			onSaved(await call<AlertView | null>("alerts/save", { ...site, rule: inputOf(d) }));
		} catch (e) {
			setError(errorText(e));
		} finally {
			setBusy(false);
		}
	};
	const test = async () => {
		setError(null);
		setMsg(null);
		try {
			const { recipients: _r, ...rule } = inputOf(d);
			const r = await call<{ to?: string }>("alerts/send-test", { ...site, rule: { ...rule, name: rule.name || "Test alert", recipients: [] } });
			setMsg(EDITOR_TEXT.testSent(r?.to ?? "your address"));
		} catch (e) {
			setError(errorText(e));
		}
	};
	const recipients = recipientList(d.recipients);
	const recipientIssue = recipients.length ? (() => {
		const p = AlertInputSchema.shape.recipients.safeParse(recipients);
		return p.success ? null : (p.error.issues[0]?.message ?? null);
	})() : null;
	const problemId = "ca-alert-problem";
	return (
		// Not a <form>: the filter editor of each condition holds forms of its own.
		<div role="form" className="ca-panel ca-stack ca-alert-editor" aria-label={d.id ? EDITOR_TEXT.editTitle : EDITOR_TEXT.newTitle}>
			<h3>{d.id ? EDITOR_TEXT.editTitle : EDITOR_TEXT.newTitle}</h3>
			{!provider && <Notice tone="warning">{EDITOR_TEXT.noProvider}</Notice>}
			{error && <Notice tone="error">{error}</Notice>}
			{msg && <Notice tone="success">{msg}</Notice>}
			<div className="ca-actions ca-alert-line">
				<label className="ca-field">
					<span className="ca-field-label">Name</span>
					<input value={d.name} maxLength={ALERT_NAME_MAX} placeholder="Traffic drop" onChange={(e) => set({ name: e.target.value })} />
				</label>
				<label className="ca-field">
					<span className="ca-field-label">{EDITOR_TEXT.startFrom}</span>
					<select
						value={d.preset}
						onChange={(e) => {
							const id = e.target.value as AlertPresetId | "";
							setD(id ? { ...presetDraft(id, d), ...(d.id ? { id: d.id } : {}), hidden: d.hidden, enabled: d.enabled } : { ...d, preset: "" });
						}}
					>
						<option value="">{d.id ? "This rule" : EDITOR_TEXT.blank}</option>
						{presets.map((p) => (
							<option key={p.id} value={p.id}>
								{p.label}
							</option>
						))}
					</select>
				</label>
			</div>
			<GroupEditor when={d.when} searchOn={searchOn} source={source} onChange={(when) => set({ when })} {...lists} />
			<Disclosure label={EDITOR_TEXT.advanced}>
				<div className="ca-stack">
					{conds.map((c, i) => (
						<label key={i} className="ca-field">
							<span className="ca-field-label">Minimum volume, condition {i + 1} (optional)</span>
							<input
								type="number"
								inputMode="numeric"
								className="ca-num-input"
								min={1}
								step={1}
								value={c.minBase ?? ""}
								onChange={(e) => {
									const v = e.target.value === "" ? undefined : Math.max(1, Math.round(Number(e.target.value)));
									let k = -1;
									const walk = (g: Group): Group => ({
										...g,
										items: g.items.map((x) => {
											if (isGroup(x)) return walk(x);
											k += 1;
											if (k !== i) return x;
											const { minBase: _m, ...rest } = x;
											return v && Number.isFinite(v) ? { ...rest, minBase: v } : rest;
										}),
									});
									set({ when: walk(d.when) });
								}}
							/>
						</label>
					))}
					<p className="ca-small">A condition below its volume floor counts as not enough data and never notifies; a higher minimum raises the floor.</p>
					<label className="ca-field">
						<span className="ca-field-label">Repeat</span>
						<select value={d.cooldownDays} onChange={(e) => set({ cooldownDays: Number(e.target.value) as AlertCooldown })}>
							{ALERT_COOLDOWNS.map((c) => (
								<option key={c} value={c}>
									{COOLDOWN_LABELS[c]}
								</option>
							))}
						</select>
					</label>
					<label className="ca-check">
						<input type="checkbox" checked={d.notifyRecovery} onChange={(e) => set({ notifyRecovery: e.target.checked })} /> {EDITOR_TEXT.recovery}
					</label>
				</div>
			</Disclosure>
			<label className="ca-field ca-alert-recipients">
				<span className="ca-field-label">{EDITOR_TEXT.recipients}</span>
				<textarea rows={3} value={d.recipients} placeholder={d.hidden ? EDITOR_TEXT.hiddenRecipients(d.hidden) : "alerts@example.com"} onChange={(e) => set({ recipients: e.target.value })} />
			</label>
			{recipientIssue && (
				<p role="alert" className="ca-field-error">
					{recipientIssue}
				</p>
			)}
			<Preview draft={d} site={site} formats={conds.map((c) => figureFormat(c.signal))} />
			<div className="ca-actions">
				<Button variant="primary" size="sm" disabled={!!problem || busy} aria-describedby={problem ? problemId : undefined} onClick={() => void save()}>
					{EDITOR_TEXT.save}
				</Button>
				<Button size="sm" disabled={!provider || !!ruleProblem(d)} onClick={() => void test()}>
					{EDITOR_TEXT.sendTest}
				</Button>
				<Button size="sm" variant="ghost" onClick={onCancel}>
					{EDITOR_TEXT.cancel}
				</Button>
			</div>
			{problem && (
				<p id={problemId} className="ca-small">
					{EDITOR_TEXT.toSave(problem)}
				</p>
			)}
			<p className="ca-small">{EDITOR_TEXT.sendTestHint}</p>
		</div>
	);
}

/** A problem of the conditions alone (Send test needs no recipients). */
function ruleProblem(d: Draft): string | null {
	const p = saveProblem({ ...d, name: d.name.trim() || "Test alert", recipients: "test@example.com" });
	return p;
}
