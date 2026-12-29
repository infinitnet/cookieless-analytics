/**
 * Scheduled dashboard email body: `renderEmail` returns `{ subject, text, html }`. The HTML is built from the
 * email kit (`email-kit.ts`): tables with inline styles only, because mail clients strip SVG and the mail API
 * carries no attachments. Number tiles sit two per row with their value, a delta pill and a bar pair; series tiles
 * show latest, previous and change per metric with a column sparkline; breakdowns and tables show the name, a
 * share bar and at most three figures. No image, script, remote resource or share link; the only URL is the one
 * link to the dashboard in the admin. Every dynamic string is escaped (paths, sources, event names and search
 * terms are visitor controlled). The plain text part carries the same figures, with sparklines as block characters.
 */
import { noticeText } from "../charts/caveats.js";
import { type Change, changeText, describeChange, openBucketNote } from "../charts/change.js";
import { fmt } from "../charts/geometry.js";
import { type Preset, PRESETS } from "../core/presets.js";
import { barPair, barPairFits, bigValue, deltaPill, EMAIL_COLORS, emailShell, gridRow, linkButton, mutedLine, recipientLine, SHARE_COLUMN_CLASS, sectionRow, sectionTitle, shareBar, sparkColumns, sparkText, textLine } from "./email-kit.js";
import { escapeHtml as e, footnotes } from "./render.js";
import { type Dashboard, MAIL_MAX_HTML_BYTES, metricFormat, type TileKind } from "./schema.js";
import { currencyLines, formatValue, REVENUE_EMPTY, scoreNote, type TileData, type TileLine, tileChange, tileTitle, valueFormat, valueLabel } from "./tiles.js";

/** One tile of the email: its data, or null when it failed; `budget` when the query budget left it out. */
export interface EmailTile {
	data: TileData | null;
	budget?: boolean;
	/** Site search tiles: terms below the two session floor (`hidden_terms`). */
	hiddenTerms?: number;
}

export interface EmailInput {
	dashboard: Pick<Dashboard, "name" | "tiles">;
	/** Aligned with `dashboard.tiles`. */
	tiles: readonly EmailTile[];
	range: Preset;
	compare: boolean;
	subject?: string | undefined;
	/** The one link of the email: the dashboard in the admin. */
	adminUrl: string;
	/** Epoch seconds. */
	generatedAt: number;
	/** The site's name, shown above the dashboard name and in the recipient line; "this site" when absent. */
	site?: string | undefined;
}

export const BUDGET_LINE = "Not included in this email: query budget reached.";
const TOO_LARGE_LINE = "Not included in this email: too large for an email.";
/** Where an administrator removes a recipient of the scheduled email. */
export const RECIPIENT_PLACE = "Dashboards, Schedule email";
/** Figure columns of a table in the HTML part; the text part lists every column. */
export const EMAIL_TABLE_FIGURES = 3;

const presetLabel = (p: Preset) => PRESETS.find((x) => x[0] === p)?.[1] ?? p;
const C = EMAIL_COLORS;
const S = {
	table: `border-collapse:collapse;color:${C.text};font-family:Arial,Helvetica,sans-serif`,
	th: `text-align:left;padding:4px 6px;border-bottom:1px solid ${C.border};font-size:12px;line-height:16px`,
	td: `text-align:left;padding:4px 6px;border-bottom:1px solid ${C.rule};font-size:12px;line-height:16px;word-break:break-word;overflow-wrap:break-word`,
	num: `text-align:right;padding:4px 6px;border-bottom:1px solid ${C.rule};font-size:12px;line-height:16px;white-space:nowrap`,
	bar: `padding:4px 6px;border-bottom:1px solid ${C.rule};width:64px`,
};

/** A revenue tile whose site has no revenue is left out of the email. */
const omitted = (report: string, d: TileData | null) => report.startsWith("revenue") && d?.empty === REVENUE_EMPTY;

const lastTwo = (l: TileLine): { latest: number | null; previous: number | null } => {
	const i = l.values.length - 1;
	const latest = l.values[i] ?? null;
	// With a comparison the previous value is the compare series at the same point, else the point before.
	const previous = l.compare ? (l.compare[i] ?? null) : (l.values[i - 1] ?? null);
	return { latest, previous };
};

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
/** Counts and amounts get share bars; rates, positions, durations and the score do not. */
const shareable = (key: string | null, currency?: string) => !!key && (metricFormat(key) === "number" || valueFormat(key, currency).startsWith("money:"));

interface Table {
	head: string[];
	rows: string[][];
	numeric: boolean[];
	notes?: Array<Array<string | null>>;
	/** Values behind the share bar of each row (the first figure column), absent when it has none. */
	share?: Array<number | null>;
}

/** Table rows of a tile as label and cells; `null` when the tile has no table form. */
function tableOf(d: TileData, maxRows: number): Table | null {
	if (d.kind === "table") {
		const shown = d.rows.slice(0, maxRows);
		const rows = shown.map((r) => d.columns.map((k) => (k === "key" || k === "query" ? fmt(r[k], "text") : formatValue(k, r[k], d.currency))));
		// "low sample" under a Search Satisfaction score that rests on too few measured sessions.
		const notes = shown.map((r) => d.columns.map((k) => scoreNote(k, r)));
		const first = d.columns[1] ?? null;
		const share = shareable(first, d.currency) && first ? shown.map((r) => num(r[first])) : undefined;
		return { head: d.columns.map((k) => valueLabel(k, d.currency)), rows, numeric: d.columns.map((k) => k !== "key" && k !== "query"), notes, ...(share ? { share } : {}) };
	}
	if (d.kind === "bars" || d.kind === "donut") {
		const shown = (d.rows as Array<{ label: string; value: number }>).slice(0, maxRows);
		const rows = shown.map((r) => [r.label, formatValue(d.metric, r.value, d.currency)]);
		const share = shareable(d.metric, d.currency) ? shown.map((r) => num(r.value)) : undefined;
		return { head: ["Name", valueLabel(d.metric ?? "value", d.currency)], rows, numeric: [false, true], ...(share ? { share } : {}) };
	}
	if (d.kind === "stacked" && d.stack) {
		const last = d.stack.series[d.stack.series.length - 1];
		if (!last) return null;
		return { head: [`Period ${last.t}`, "Value"], rows: d.stack.keys.map((k, i) => [d.stack?.labels[i] ?? k, fmt(last.values[k] ?? 0)]), numeric: [false, true] };
	}
	return null;
}

/** The impact figures of a tile: the after window, the before window and its change, with the not notable mark. */
function impactParts(d: TileData): { after: string; before: string; change: Change | null; tail: string; line: string } | null {
	const i = d.impact;
	if (!i) return null;
	const after = formatValue(d.metric, i.after, d.currency);
	const before = formatValue(d.metric, i.before, d.currency);
	const change = tileChange(d);
	const tail = i.notable === false ? " (not notable)" : "";
	return { after, before, change, tail, line: `After ${i.day}: ${after}, before: ${before}` };
}

/** The partial window line of an impact tile whose after window is not complete yet. */
const partialLine = (d: TileData) => (d.impact && !d.impact.complete ? `The after window has ${d.impact.daysAfter} days so far; numbers will change.` : null);

/** Per metric of a series tile: its text line, values and the index from which the sparkline is in the accent color. */
interface SeriesItem {
	key: string;
	text: string;
	values: Array<number | null>;
	accentFrom: number;
}

function seriesItems(d: TileData): SeriesItem[] {
	if ((d.kind !== "line" && d.kind !== "area") || !d.buckets.length || !d.lines.length) return [];
	// An impact line tile highlights the days after the annotation; other tiles highlight every column.
	const after = d.impact ? d.buckets.findIndex((t) => t > (d.impact?.day ?? "")) : 0;
	const accentFrom = after < 0 ? d.buckets.length : after;
	return d.lines.map((l) => {
		const { latest, previous } = lastTwo(l);
		const c = describeChange(l.key, latest, previous, { format: valueFormat(l.key, d.currency) });
		// One line per metric; the metric's name leads when the tile has several.
		const lead = d.lines.length > 1 ? `${valueLabel(l.key, d.currency)}, latest` : "Latest";
		// The latest bucket is not over, the previous value covers a whole one: no change between the two.
		const open = d.openBucket !== undefined && d.buckets.at(-1) === d.openBucket;
		const change = open ? ` (${openBucketNote(d.granularity)})` : c.kind !== "none" ? `, change: ${changeText(c, true)}` : "";
		const text = `${lead}: ${formatValue(l.key, latest, d.currency)}, previous: ${formatValue(l.key, previous, d.currency)}${change}`;
		return { key: l.key, text, values: l.values, accentFrom };
	});
}

/** Sparkline buckets: a daily series of more than 14 points is grouped by week. */
const sparkStep = (d: TileData) => (d.granularity === "day" || !d.granularity ? 7 : undefined);

/** The figures of one tile as plain lines (the text part; the HTML part draws the same figures). */
function lines(d: TileData): string[] {
	if (d.empty) return [d.empty];
	const imp = impactParts(d);
	if (imp) {
		const partial = partialLine(d);
		return [`${imp.line}${imp.change ? ` (${changeText(imp.change, true)}${imp.tail})` : ""}`, ...(partial ? [partial] : []), ...(d.note ? [d.note] : [])];
	}
	if (d.kind === "kpi") {
		const c = tileChange(d);
		return [formatValue(d.metric, d.value, d.currency), ...(c ? [changeText(c)] : []), ...(d.note ? [d.note] : [])];
	}
	if (d.kind === "line" || d.kind === "area") {
		const items = seriesItems(d);
		if (!items.length) return ["No data for this range."];
		const step = sparkStep(d);
		return items.flatMap((it) => {
			const spark = sparkText(it.values, step ? { step } : {});
			const label = d.lines.length > 1 ? `${valueLabel(it.key, d.currency)} trend` : "Trend";
			return [it.text, ...(spark.trim() ? [`${label}: ${spark}`] : [])];
		});
	}
	return [];
}

/** Number tile: value, delta pill, detail, bar pair (counts, rates, durations and amounts) and the note. */
function kpiHtml(d: TileData, indicators: boolean): string {
	const imp = impactParts(d);
	if (imp) {
		const fits = !!imp.change && barPairFits(imp.change.unit);
		const bars = indicators && fits ? barPair({ label: "After", value: d.impact?.after ?? null, text: imp.after }, { label: "Before", value: d.impact?.before ?? null, text: imp.before }) : "";
		const partial = partialLine(d);
		return `${bigValue(imp.after)}${deltaPill(imp.change, imp.tail)}${mutedLine(imp.line)}${bars}${partial ? mutedLine(partial) : ""}${d.note ? mutedLine(d.note) : ""}`;
	}
	const c = tileChange(d);
	const prev = c && c.kind !== "none" && d.metric ? num(d.compare?.[d.metric]) : null;
	const bars = indicators && c && prev !== null && barPairFits(c.unit) ? barPair({ label: "This period", value: d.value, text: formatValue(d.metric, d.value, d.currency) }, { label: "Previous", value: prev, text: formatValue(d.metric, prev, d.currency) }) : "";
	return `${bigValue(formatValue(d.metric, d.value, d.currency))}${deltaPill(c)}${c?.detail ? mutedLine(c.detail) : ""}${bars}${d.note ? mutedLine(d.note) : ""}`;
}

function tableHtml(tbl: Table, indicators: boolean): string {
	if (!tbl.rows.length) return textLine("No data for this range.");
	const cols = Math.min(tbl.head.length, 1 + EMAIL_TABLE_FIGURES);
	const top = Math.max(0, ...(tbl.share ?? []).map((v) => v ?? 0));
	const bars = indicators && !!tbl.share && top > 0;
	const th = tbl.head
		.slice(0, cols)
		.map((h, i) => `<th class="ec-rule" style="${tbl.numeric[i] ? `${S.th};text-align:right` : S.th}">${e(h)}</th>${i === 0 && bars ? `<th class="ec-rule ${SHARE_COLUMN_CLASS}" style="${S.th}"></th>` : ""}`)
		.join("");
	const rows = tbl.rows
		.map(
			(r, ri) =>
				`<tr>${r
					.slice(0, cols)
					.map((c, i) => {
						const note = tbl.notes?.[ri]?.[i];
						const cell = `<td class="ec-rule" style="${tbl.numeric[i] ? S.num : S.td}">${e(c)}${note ? mutedLine(note) : ""}</td>`;
						return i === 0 && bars ? `${cell}<td class="ec-rule ${SHARE_COLUMN_CLASS}" style="${S.bar}">${shareBar(tbl.share?.[ri], top)}</td>` : cell;
					})
					.join("")}</tr>`,
		)
		.join("");
	const more = tbl.head.length - cols;
	const rest = more > 0 ? mutedLine(`${more} more column${more === 1 ? "" : "s"} in the admin and in the text version of this email.`) : "";
	return `<table role="presentation" class="ec-text" width="100%" cellpadding="0" cellspacing="0" border="0" style="${S.table}"><tr>${th}</tr>${rows}</table>${rest}`;
}

function seriesHtml(d: TileData, indicators: boolean): string {
	const imp = impactParts(d);
	const head = imp ? `${bigValue(imp.after)}${deltaPill(imp.change, imp.tail)}${mutedLine(imp.line)}` : "";
	const items = seriesItems(d);
	const partial = partialLine(d);
	const tail = `${partial ? mutedLine(partial) : ""}${d.note ? mutedLine(d.note) : ""}`;
	if (!items.length) return `${head}${imp ? "" : textLine("No data for this range.")}${tail}`;
	const step = sparkStep(d);
	const body = items.map((it) => `${imp ? "" : textLine(it.text)}${indicators ? sparkColumns({ values: it.values, accentFrom: it.accentFrom, ...(step ? { step } : {}) }) : ""}`).join("");
	return `${head}${body}${tail}`;
}

function tileHtml(title: string, t: EmailTile, maxRows: number, indicators: boolean): string {
	const head = sectionTitle(title);
	if (t.budget) return `${head}${mutedLine(`${BUDGET_LINE} Open the dashboard in the admin to see it.`)}`;
	const d = t.data;
	if (!d) return `${head}${mutedLine("This tile could not be loaded.")}`;
	const notes = noticeText(d.notices).map(mutedLine).join("");
	let body: string;
	const tbl = d.empty ? null : tableOf(d, maxRows);
	if (d.empty) body = textLine(d.empty);
	else if (tbl) body = tableHtml(tbl, indicators);
	else if (d.kind === "kpi") body = kpiHtml(d, indicators);
	else if (d.kind === "line" || d.kind === "area") body = seriesHtml(d, indicators);
	else body = lines(d).map(textLine).join("");
	const money = d.empty ? "" : currencyLines(d).map(mutedLine).join("");
	const hidden = t.hiddenTerms ? mutedLine(hiddenLine(t.hiddenTerms)) : "";
	return `${head}${notes}${body}${money}${hidden}`;
}

const hiddenLine = (n: number) => `${n} search term${n === 1 ? "" : "s"} used in only one session ${n === 1 ? "is" : "are"} not shown.`;

function tileText(title: string, t: EmailTile, maxRows: number): string {
	const out = [title.toUpperCase()];
	if (t.budget) out.push(`${BUDGET_LINE} Open the dashboard in the admin to see it.`);
	else if (!t.data) out.push("This tile could not be loaded.");
	else {
		const d = t.data;
		out.push(...noticeText(d.notices));
		const tbl = d.empty ? null : tableOf(d, maxRows);
		if (tbl)
			out.push(
				...(tbl.rows.length
					? tbl.rows.map(
							(r, ri) =>
								`- ${r[0]}: ${r
									.slice(1)
									.map((c, i) => {
										const note = tbl.notes?.[ri]?.[i + 1];
										return `${tbl.head[i + 1]} ${c}${note ? ` (${note})` : ""}`;
									})
									.join(", ")}`,
						)
					: ["No data for this range."]),
			);
		else out.push(...lines(d));
		if (!d.empty) out.push(...currencyLines(d));
		if (t.hiddenTerms) out.push(hiddenLine(t.hiddenTerms));
	}
	return out.join("\n");
}

/** The inbox preview: the first three number tiles as "Visitors 1,234 (arrow +12.0% better)", else the range line. */
function preheaderOf(shown: ReadonlyArray<{ title: string; t: EmailTile }>, fallback: string): string {
	const parts = shown.flatMap(({ title, t }) => {
		const d = t.data;
		if (!d || d.empty || d.kind !== "kpi") return [];
		const imp = impactParts(d);
		const value = imp ? imp.after : formatValue(d.metric, d.value, d.currency);
		const c = imp ? imp.change : tileChange(d);
		return [`${title} ${value}${c && c.kind !== "none" ? ` (${changeText(c, true)})` : ""}`];
	});
	return parts.length ? parts.slice(0, 3).join("; ") : fallback;
}

const bytes = (s: string) => new TextEncoder().encode(s).length;

/** Consecutive number tiles pair up in one grid row; every other tile has a row of its own. */
function groupRows<T extends { kind: TileKind }>(items: readonly T[]): T[][] {
	const out: T[][] = [];
	for (const it of items) {
		const last = out[out.length - 1];
		if (it.kind === "kpi" && last && last.length === 1 && last[0]?.kind === "kpi") last.push(it);
		else out.push([it]);
	}
	return out;
}

export function renderEmail(input: EmailInput): { subject: string; text: string; html: string } {
	const { dashboard: dash } = input;
	const range = presetLabel(input.range);
	const subject = input.subject ?? `${dash.name}: ${range}`;
	const updated = new Date(input.generatedAt * 1000).toISOString().slice(0, 16).replace("T", " ");
	const sub = `${range}${input.compare ? ", compared with the previous period" : ""}. Updated ${updated} UTC.`;
	const shown = dash.tiles.flatMap((tile, i) => {
		const t = input.tiles[i] ?? { data: null };
		return omitted(tile.report, t.data) ? [] : [{ title: tileTitle(tile, t.data?.currency), t, kind: tile.kind }];
	});
	const notes = footnotes({ dashboard: { ...dash, tiles: dash.tiles } as Dashboard, tiles: input.tiles.map((t) => t.data) });
	const recipients = recipientLine({ site: input.site, place: RECIPIENT_PLACE });
	const preheader = preheaderOf(shown, sub);

	const build = (maxRows: number, bodies: boolean, indicators: boolean) => {
		const cell = ({ title, t }: (typeof shown)[number]) => (bodies ? tileHtml(title, t, maxRows, indicators) : `${sectionTitle(title)}${mutedLine(TOO_LARGE_LINE)}`);
		const rows = groupRows(shown)
			.map((g) => sectionRow(gridRow(g.map(cell))))
			.join("");
		const footer = `${notes.map(mutedLine).join("")}${linkButton(input.adminUrl, "Open this dashboard in the admin")}${mutedLine(recipients)}`;
		return emailShell({ title: subject, preheader, eyebrow: input.site, heading: dash.name, sub, rows, footer });
	};
	// Within the size cap: everything, then without bars and sparklines, then five rows, then titles only.
	let html = build(Number.POSITIVE_INFINITY, true, true);
	if (bytes(html) > MAIL_MAX_HTML_BYTES) html = build(Number.POSITIVE_INFINITY, true, false);
	if (bytes(html) > MAIL_MAX_HTML_BYTES) html = build(5, true, false);
	if (bytes(html) > MAIL_MAX_HTML_BYTES) html = build(0, false, false);

	const head = [...(input.site ? [input.site] : []), dash.name, sub, ""];
	const text = [...head, ...shown.map(({ title, t }) => `${tileText(title, t, Number.POSITIVE_INFINITY)}\n`), ...notes, "", recipients, "", `Open this dashboard in the admin: ${input.adminUrl}`].join("\n");
	return { subject, text, html };
}
