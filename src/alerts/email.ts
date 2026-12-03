/**
 * Alert email: one message per recipient listing every rule that notified them in a tick. Built on the email kit
 * (`email-kit.ts`): tables with inline styles, one fixed style block, no image, SVG, script or remote resource. Per
 * rule: its name and status, one block per condition with the figures as a sentence, a delta pill, a bar pair, a
 * column sparkline when the condition fired and a daily report serves its metric, the base line when a volume floor
 * applies, the annotations of the windows, and one link to the matching report in the admin. The footer holds the
 * caveats, the link to the Alerts page and why the reader gets the email. Every dynamic string is escaped; the
 * plain text part carries the same figures.
 */
import { CAVEATS } from "../charts/caveats.js";
import { dayInZone } from "../core/time.js";
import { type Change, describeChange } from "../charts/change.js";
import { type Format, fmt } from "../charts/geometry.js";
import { barPair, barPairFits, deltaPill, emailShell, linkButton, mutedLine, recipientLine, sectionRow, sectionTitle, sparkColumns, sparkText, textLine } from "../dashboards/email-kit.js";
import { MAIL_MAX_HTML_BYTES } from "../dashboards/limits.js";
import { valueFormat } from "../dashboards/tiles.js";
import type { NoticeKind } from "./evaluate.js";
import { type Condition, type ConditionReport, isSearchSignal, metricClass, testWords } from "./schema.js";

/** Where an administrator removes a recipient of an alert. */
export const ALERT_RECIPIENT_PLACE = "Alerts";
/** Most annotations listed per rule. */
export const ALERT_EMAIL_ANNOTATIONS = 5;
/** Longest subject. */
export const ALERT_SUBJECT_MAX = 80;

export interface AlertEmailCondition {
	condition: Condition;
	report: ConditionReport;
	/** The signal with its row and narrowing, for the figure sentence ("Sessions", "Goal completions of Signup"). */
	label?: string | undefined;
	/** Daily values over the sparkline span; columns from `accentFrom` on are the alert window. */
	series?: { values: Array<number | null>; accentFrom: number } | undefined;
}

export interface AlertEmailItem {
	id: string;
	name: string;
	kind: NoticeKind;
	/** Epoch seconds the status began. */
	since: number;
	/** The rule as a sentence. */
	sentence: string;
	conditions: AlertEmailCondition[];
	annotations: Array<{ day: string; text: string }>;
	/** The report the rule reads, in the admin. */
	reportUrl: string;
}

export interface AlertEmailInput {
	/** The site's name; "this site" in the recipient line when absent. */
	site?: string | undefined;
	items: readonly AlertEmailItem[];
	/** The Alerts page in the admin. */
	alertsUrl: string;
	/** Epoch seconds. */
	generatedAt: number;
	/** The site timezone of the status dates ("Firing since"); UTC when absent. */
	tz?: string | undefined;
	/** A test send from the editor: marked in the subject and the heading. */
	test?: boolean | undefined;
}

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;
const bytes = (s: string) => new TextEncoder().encode(s).length;
const one = new Intl.NumberFormat("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 1 });

/** Display format of a signal's figure: rates in percent, the score in points, amounts with their code. */
export function signalFormat(c: Condition): Format {
	const cls = metricClass(c.signal.report, c.signal.metric);
	if (cls === "rate") return "percent";
	if (cls === "points") return "points";
	if (cls === "position") return "decimal";
	return valueFormat(c.signal.metric, cls === "money" ? c.signal.params?.currency : undefined);
}

/** The window in words: "yesterday (2026-12-02)", "last 7 days (2026-11-26 to 2026-12-02)". */
function windowText(c: Condition, r: ConditionReport): string {
	const p = r.periods.current;
	return c.window === 1 ? `yesterday (${p.to})` : `last ${c.window} days (${p.from} to ${p.to})`;
}

/** Where the baseline lies, after "from 1,825": "in the 7 days before", "a week earlier". */
function baselinePlace(c: Condition): string {
	if (c.baseline === "previous") return c.window === 1 ? "the day before" : `in the ${c.window} days before`;
	if (c.baseline === "week_ago") return "a week earlier";
	if (c.baseline === "year") return "a year earlier";
	return "";
}

/** Short label of the baseline bar. */
function baselineLabel(c: Condition): string {
	if (c.baseline === "previous") return c.window === 1 ? "Day before" : `${c.window} days before`;
	if (c.baseline === "week_ago") return "A week earlier";
	return "A year earlier";
}

/** The size of a change without its sign: `34.0%`, `2.1 pp`, `5 points`, `0.4 positions`, `120`. */
function magnitude(ch: Change, f: Format): string {
	if (ch.unit === "pp") return `${Math.abs((ch.abs ?? 0) * 100).toFixed(1)} pp`;
	if (ch.unit === "points") {
		const n = Math.round(Math.abs((ch.abs ?? 0) * 100));
		return `${n} ${n === 1 ? "point" : "points"}`;
	}
	if (ch.unit === "positions") return `${Math.abs(ch.abs ?? 0).toFixed(1)} positions`;
	if (ch.rel !== null && !ch.muted) return `${one.format(Math.abs(ch.rel * 100))}%`;
	return fmt(Math.abs(ch.abs ?? 0), f);
}

const REASON_TEXT: Readonly<Record<string, string>> = {
	no_data: "Not enough data: a window has no figure yet.",
	below_floor: "Not enough data: too few sessions, impressions or counts to judge.",
	noise: "Not enough data: the change is within the normal ups and downs of the counts.",
	raw_only: "Not enough data: a window starts before the detailed data.",
	search_not_final: "Not enough data: no final Search day yet.",
	error: "This condition could not be read.",
};

/** One condition's figures as text lines and its change (null without a comparison). */
export function conditionFigures(ec: AlertEmailCondition): { lines: string[]; change: Change | null; format: Format } {
	const { condition: c, report: r } = ec;
	const f = signalFormat(c);
	const label = ec.label ?? r.sentence;
	const lines = [`${label}, ${windowText(c, r)}: ${fmt(r.value, f)}.`];
	let change: Change | null = null;
	if (c.baseline !== "none" && r.previous !== null && r.value !== null) {
		change = describeChange(c.signal.metric, r.value, r.previous, { format: f, base: r.floor?.baseline ?? null });
		const dir = change.direction === "up" ? "Up" : change.direction === "down" ? "Down" : null;
		lines.push(dir ? `${dir} ${magnitude(change, f)} from ${fmt(r.previous, f)} ${baselinePlace(c)}.` : `No change from ${fmt(r.previous, f)} ${baselinePlace(c)}.`);
	}
	lines.push(`Rule: ${testWords(c)}.`);
	if (r.result === null && r.reason) lines.push(REASON_TEXT[r.reason] ?? "Not enough data.");
	return { lines, change, format: f };
}

/** The base line of a condition with a volume floor: "Based on 1,204 sessions (1,825 before); the rule needs at least 100." */
function floorLine(r: ConditionReport): string | null {
	const fl = r.floor;
	if (!fl || fl.current === null) return null;
	const before = fl.baseline !== null && r.periods.baseline ? ` (${fmt(fl.baseline)} before)` : "";
	return `Based on ${fmt(fl.current)} ${fl.base}${before}; the rule needs at least ${fmt(fl.min)}.`;
}

/** The status line, its date in the site timezone. */
function statusText(it: AlertEmailItem, tz: string): string {
	const day = dayInZone(it.since, tz);
	if (it.kind === "recovered") return `Back to normal since ${day}.`;
	if (it.kind === "reminder") return `Still firing since ${day}.`;
	return `Firing since ${day}.`;
}

const resultWord = (r: boolean | null) => (r === true ? "Met" : r === false ? "Not met" : "Not enough data");

/** The subject: "<site>: <rule name>" for one rule, "<site>: 3 alerts" for several; control characters removed, 80 characters at most. */
export function alertSubject(input: Pick<AlertEmailInput, "site" | "items" | "test">): string {
	const site = (input.site ?? "").replace(CONTROL, " ").trim();
	const first = input.items[0];
	const what = input.items.length === 1 && first ? `${first.name}${first.kind === "recovered" ? " is back to normal" : ""}` : `${input.items.length} alerts`;
	const s = `${input.test ? "Test: " : ""}${site ? `${site}: ` : ""}${what}`.replace(CONTROL, " ");
	return s.length > ALERT_SUBJECT_MAX ? `${s.slice(0, ALERT_SUBJECT_MAX - 3).trimEnd()}...` : s;
}

export function renderAlertEmail(input: AlertEmailInput): { subject: string; text: string; html: string } {
	const subject = alertSubject(input);
	const tz = input.tz ?? "UTC";
	const checked = new Date(input.generatedAt * 1000).toISOString().slice(0, 16).replace("T", " ");
	const n = input.items.length;
	const heading = `${input.test ? "Test: " : ""}${n === 1 ? (input.items[0]?.name ?? "Alert") : `${n} alerts`}`;
	const sub = `Checked ${checked} UTC.`;
	const signals = input.items.flatMap((it) => it.conditions.map((c) => c.condition.signal));
	const notes = [
		...(signals.some((s) => s.report === "satisfaction") ? [CAVEATS.satisfaction_estimate] : []),
		...(signals.some((s) => isSearchSignal(s)) ? [CAVEATS.searchLag] : []),
		...(input.test ? ["This is a test send with the current figures; the rule may not be firing."] : []),
	];
	const recipients = recipientLine({ site: input.site, place: ALERT_RECIPIENT_PLACE });
	const firstFigure = input.items.flatMap((it) => it.conditions.filter((c) => c.report.result === true).map((c) => conditionFigures(c).lines.slice(0, 2).join(" ")))[0];
	const preheader = firstFigure ?? input.items.map((it) => it.name).join("; ");

	const build = (indicators: boolean, details: boolean) => {
		const rows = input.items
			.map((it) => {
				const head = `${sectionTitle(it.name)}${mutedLine(statusText(it, tz))}${mutedLine(it.sentence)}`;
				if (!details) return sectionRow(head);
				const conds = it.conditions
					.map((ec) => {
						const { lines, change, format } = conditionFigures(ec);
						const r = ec.report;
						const parts = [
							...(it.conditions.length > 1 ? [mutedLine(resultWord(r.result))] : []),
							...lines.map(textLine),
							...(change ? [deltaPill(change)] : []),
							...(indicators && change && barPairFits(change.unit) && r.previous !== null
								? [barPair({ label: "This period", value: r.value, text: fmt(r.value, format) }, { label: baselineLabel(ec.condition), value: r.previous, text: fmt(r.previous, format) })]
								: []),
							...(indicators && ec.series ? [sparkColumns({ values: ec.series.values, accentFrom: ec.series.accentFrom })] : []),
						];
						const fl = floorLine(r);
						if (fl) parts.push(mutedLine(fl));
						return `<div style="margin:10px 0 0">${parts.join("")}</div>`;
					})
					.join("");
				const ann = it.annotations.slice(0, ALERT_EMAIL_ANNOTATIONS);
				const changes = ann.length ? `${sectionTitle("Changes in this period")}${ann.map((a) => mutedLine(`${a.day}: ${a.text}`)).join("")}` : "";
				return sectionRow(`${head}${conds}${changes ? `<div style="margin:10px 0 0">${changes}</div>` : ""}${linkButton(it.reportUrl, "Open the report in the admin")}`);
			})
			.join("");
		const footer = `${notes.map(mutedLine).join("")}${linkButton(input.alertsUrl, "Manage alerts in the admin")}${mutedLine(recipients)}`;
		return emailShell({ title: subject, preheader, eyebrow: input.site, heading, sub, rows, footer });
	};
	// Within the size cap: everything, then without bars and sparklines, then names and status only.
	let html = build(true, true);
	if (bytes(html) > MAIL_MAX_HTML_BYTES) html = build(false, true);
	if (bytes(html) > MAIL_MAX_HTML_BYTES) html = build(false, false);

	const textItems = input.items.map((it) => {
		const conds = it.conditions.map((ec) => {
			const { lines } = conditionFigures(ec);
			const spark = ec.series ? sparkText(ec.series.values) : "";
			const fl = floorLine(ec.report);
			return [...(it.conditions.length > 1 ? [`[${resultWord(ec.report.result)}]`] : []), ...lines, ...(spark.trim() ? [spark] : []), ...(fl ? [fl] : [])].join("\n");
		});
		const ann = it.annotations.slice(0, ALERT_EMAIL_ANNOTATIONS).map((a) => `- ${a.day}: ${a.text}`);
		return [it.name.toUpperCase(), statusText(it, tz), it.sentence, "", ...conds.flatMap((c) => [c, ""]), ...(ann.length ? ["Changes in this period:", ...ann, ""] : []), `Open the report in the admin: ${it.reportUrl}`, ""].join("\n");
	});
	const text = [...(input.site ? [input.site] : []), heading, sub, "", ...textItems, ...notes, ...(notes.length ? [""] : []), recipients, "", `Manage alerts in the admin: ${input.alertsUrl}`].join("\n");
	return { subject, text, html };
}
