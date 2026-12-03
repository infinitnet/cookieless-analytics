/**
 * Email-safe building blocks of the plugin's emails: the document shell, delta pills, horizontal bar pairs,
 * column sparklines, share bars and a two column grid. Every indicator is an HTML table with inline styles and
 * `bgcolor`: mail clients strip SVG and `data:` images, and the host mail API carries no attachments. One fixed
 * `<style>` block (`EMAIL_STYLE`) adds dark colors and stacking under 480 px where a client keeps it; the inline
 * styles alone render the full light design, because Outlook for Windows and several Gmail apps drop the block.
 *
 * Every function is pure. Text arguments are escaped here; arguments named `html`, `rows`, `cells` or `footer` are
 * inserted as they are and must be built from escaped parts (the functions of this module return escaped HTML).
 */
import { type Change, type ChangeUnit, changeText } from "../charts/change.js";
import { escapeHtml as e } from "./render.js";

/** Light colors of the design, inline everywhere; text colors have at least 4.5:1 on the card. */
export const EMAIL_COLORS = {
	page: "#f8fafc",
	card: "#ffffff",
	border: "#e2e8f0",
	rule: "#f1f5f9",
	text: "#0f172a",
	muted: "#64748b",
	accent: "#2563eb",
	/** Current period bars and sparkline columns. */
	now: "#2563eb",
	/** Baseline bars and sparkline columns outside the highlighted window. */
	base: "#94a3b8",
	rail: "#f1f5f9",
} as const;

/** Pill tints: a light background with dark text of the same hue, at least 4.5:1. */
export const PILL_TONES = {
	better: { bg: "#dcfce7", fg: "#166534" },
	worse: { bg: "#fee2e2", fg: "#991b1b" },
	neutral: { bg: "#f1f5f9", fg: "#475569" },
} as const;
export type PillTone = keyof typeof PILL_TONES;

/**
 * Dark counterparts of every class the kit sets next to an inline color: `bg` background, `fg` text, `bd` border.
 * Each element with an inline color, background or border color carries one of these classes.
 */
export const DARK_COLORS: Readonly<Record<string, { bg?: string; fg?: string; bd?: string }>> = {
	"ec-page": { bg: "#0b1120" },
	"ec-card": { bg: "#111827", bd: "#1f2937" },
	"ec-rule": { bd: "#1f2937" },
	"ec-text": { fg: "#e5e7eb" },
	"ec-muted": { fg: "#94a3b8" },
	"ec-better": { bg: "#14532d", fg: "#bbf7d0" },
	"ec-worse": { bg: "#7f1d1d", fg: "#fecaca" },
	"ec-neutral": { bg: "#1e293b", fg: "#cbd5e1" },
	"ec-now": { bg: "#60a5fa" },
	"ec-base": { bg: "#64748b" },
	"ec-rail": { bg: "#1f2937" },
	"ec-link": { bg: "#1d4ed8", fg: "#ffffff" },
};

const darkDecl = (d: { bg?: string; fg?: string; bd?: string }) =>
	[d.bg && `background-color:${d.bg}!important`, d.fg && `color:${d.fg}!important`, d.bd && `border-color:${d.bd}!important`].filter(Boolean).join(";");
const DARK_ENTRIES = Object.entries(DARK_COLORS);

/**
 * The one `<style>` block of every email, under 2 KB: grid stacking and no share bar column under 480 px (Gmail
 * with a Google account, Apple Mail, iOS Mail), dark colors under `prefers-color-scheme` (Apple Mail, iOS Mail, Outlook for Mac), and the
 * same dark colors for Outlook.com through its `[data-ogsc]` (text) and `[data-ogsb]` (background) markers. Gmail
 * drops the selectors it does not support one by one, so the stacking rule stays. Valid CSS only: a syntax error
 * makes Gmail discard the block.
 */
export const EMAIL_STYLE = [
	"@media screen and (max-width:480px){.ec-col{display:block!important;width:100%!important;padding:0 0 16px!important}.ec-wrap{padding:12px!important}.ec-sharecol{display:none!important}}",
	`@media (prefers-color-scheme:dark){${DARK_ENTRIES.map(([c, d]) => `.${c}{${darkDecl(d)}}`).join("")}}`,
	DARK_ENTRIES.filter(([, d]) => d.fg).map(([c, d]) => `[data-ogsc] .${c}{color:${d.fg}!important}`).join(""),
	DARK_ENTRIES.filter(([, d]) => d.bg).map(([c, d]) => `[data-ogsb] .${c}{background-color:${d.bg}!important}`).join(""),
].join("");

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const TABLE = 'role="presentation" cellpadding="0" cellspacing="0" border="0"';

// ---- Text ----------------------------------------------------------------------------------------------------

/** A muted 12 px paragraph of `text` (caveats, notes, detail lines). */
export const mutedLine = (text: string): string => `<p class="ec-muted" style="margin:4px 0;color:${EMAIL_COLORS.muted};font-size:12px;line-height:17px">${e(text)}</p>`;

/** A 14 px paragraph of `text` in the body color. */
export const textLine = (text: string): string => `<p class="ec-text" style="margin:4px 0 0;color:${EMAIL_COLORS.text};font-size:14px;line-height:20px">${e(text)}</p>`;

/** The title of a section (a tile, an alert rule). */
export const sectionTitle = (text: string): string => `<h2 class="ec-text" style="margin:0 0 6px;color:${EMAIL_COLORS.text};font-size:14px;line-height:20px">${e(text)}</h2>`;

/** The large figure of a number tile or condition, already formatted (`1,234`, `24`, `41.0%`). */
export const bigValue = (text: string): string => `<div class="ec-text" style="color:${EMAIL_COLORS.text};font-size:24px;line-height:30px;font-weight:bold">${e(text)}</div>`;

// ---- Delta pill ----------------------------------------------------------------------------------------------

/** Tone of a change: no comparison and small numbers are neutral, a flat change too; else its judgment. */
export function pillTone(c: Pick<Change, "kind" | "muted" | "judgment">): PillTone {
	if (c.kind === "none" || c.muted) return "neutral";
	return c.judgment === "better" || c.judgment === "worse" ? c.judgment : "neutral";
}

/**
 * The change as a tinted pill: arrow, label and the word better or worse (`changeText(c, true)`), then `tail`
 * (for example " (not notable)"). Input: a `describeChange` result; null gives an empty string. The words carry the
 * meaning, the tint repeats it. Rounded where the client supports `border-radius`, square in Outlook for Windows.
 */
export function deltaPill(c: Change | null, tail = ""): string {
	if (!c) return "";
	const tone = pillTone(c);
	const t = PILL_TONES[tone];
	const title = c.note ? ` title="${e(c.note)}"` : "";
	return `<table ${TABLE} style="margin:6px 0 0;border-collapse:separate"><tr><td class="ec-pill ec-${tone}" bgcolor="${t.bg}"${title} style="background-color:${t.bg};color:${t.fg};border-radius:999px;padding:3px 10px;font-size:13px;line-height:18px;font-weight:bold;white-space:nowrap">${e(`${changeText(c, true)}${tail}`)}</td></tr></table>`;
}

// ---- Bars ----------------------------------------------------------------------------------------------------

/** Whether a change unit gets a bar pair: not position (lower is better) and not the signed Search Satisfaction score. */
export const barPairFits = (unit: ChangeUnit): boolean => unit !== "positions" && unit !== "points";

/**
 * Widths of a bar pair in percent of the larger value, each 0 to 100; a positive value is at least 1 so it stays
 * visible. Null when a value is missing or negative, or both are 0: no bar pair is drawn then.
 */
export function barWidths(current: number | null | undefined, baseline: number | null | undefined): { current: number; baseline: number } | null {
	if (!finite(current) || !finite(baseline) || current < 0 || baseline < 0) return null;
	const top = Math.max(current, baseline);
	if (top <= 0) return null;
	const w = (v: number) => (v <= 0 ? 0 : Math.min(100, Math.max(1, Math.round((v / top) * 100))));
	return { current: w(current), baseline: w(baseline) };
}

/** Width of a share bar in percent of `top` (the largest value of the table), 0 to 100; null when it cannot be drawn. */
export function shareWidth(value: unknown, top: number): number | null {
	if (!finite(value) || value < 0 || !finite(top) || top <= 0) return null;
	return value <= 0 ? 0 : Math.min(100, Math.max(1, Math.round((value / top) * 100)));
}

/** One horizontal bar `pct` percent wide on a rail, `height` px tall: a one row table of two `bgcolor` cells. */
function barTable(pct: number, cls: string, color: string, height: number): string {
	const cell = (c: string, bg: string, w: string) => `<td class="${c}"${w} height="${height}" bgcolor="${bg}" style="${w ? `width:${pct}%;` : ""}height:${height}px;background-color:${bg};font-size:1px;line-height:1px">&nbsp;</td>`;
	const fill = pct > 0 ? cell(cls, color, ` width="${pct}%"`) : "";
	const rail = pct < 100 ? cell("ec-rail", EMAIL_COLORS.rail, "") : "";
	return `<table ${TABLE} width="100%" style="border-collapse:collapse"><tr>${fill}${rail}</tr></table>`;
}

/** One side of a bar pair: its label ("This period", "Before"), its value and the value as printed. */
export interface BarSide {
	label: string;
	value: number | null;
	text: string;
}

/**
 * Two horizontal bars, current (solid) over baseline (muted), each labeled with its name and printed figure, so the
 * bars repeat what the text says. Empty string when `barWidths` returns null. Callers skip it for units where
 * `barPairFits` is false.
 */
export function barPair(current: BarSide, baseline: BarSide): string {
	const w = barWidths(current.value, baseline.value);
	if (!w) return "";
	const row = (s: BarSide, pct: number, cls: string, color: string) =>
		`<tr><td class="ec-muted" style="padding:2px 8px 2px 0;width:1%;white-space:nowrap;color:${EMAIL_COLORS.muted};font-size:12px;line-height:16px">${e(s.label)}: ${e(s.text)}</td><td style="padding:2px 0;width:99%">${barTable(pct, cls, color, 8)}</td></tr>`;
	return `<table ${TABLE} class="ec-bars" width="100%" style="margin:6px 0 0;border-collapse:collapse">${row(current, w.current, "ec-now", EMAIL_COLORS.now)}${row(baseline, w.baseline, "ec-base", EMAIL_COLORS.base)}</table>`;
}

/**
 * A thin bar for a breakdown row: `value` in percent of `top`, 6 px tall; empty string when `shareWidth` is null.
 * The cell that holds it takes the class `SHARE_COLUMN_CLASS`, so the column hides under 480 px.
 */
export function shareBar(value: unknown, top: number): string {
	const w = shareWidth(value, top);
	return w === null ? "" : `<div class="ec-share">${barTable(w, "ec-now", EMAIL_COLORS.now, 6)}</div>`;
}

/** Class of a table cell that holds a share bar: hidden on narrow screens where the style block is kept. */
export const SHARE_COLUMN_CLASS = "ec-sharecol";

// ---- Sparklines ----------------------------------------------------------------------------------------------

/** Most columns of a sparkline. */
export const MAX_SPARK_COLUMNS = 14;
/** Default height of a sparkline in px. */
export const SPARK_HEIGHT = 32;
const SPARK_COL_WIDTH = 10;
const BLOCKS = ["\u2581", "\u2582", "\u2583", "\u2584", "\u2585", "\u2586", "\u2587", "\u2588"] as const;

/** Options of `bucketSeries`: `max` columns (default 14); `step` the preferred bucket size, such as 7 for daily points. */
export interface BucketOpts {
	max?: number;
	step?: number;
}

/**
 * Columns of a sparkline: the series itself when it has at most `max` points, else buckets of `step` points when
 * that fits (a daily series by week), else of `ceil(n / max)` points. Buckets end at the latest point, so the last
 * column is always complete; the first may hold fewer points. A bucket's value is the mean of its finite points,
 * null when it has none. `start` is the index of the bucket's first point in `values`.
 */
export function bucketSeries(values: ReadonlyArray<number | null>, opts: BucketOpts = {}): Array<{ value: number | null; start: number }> {
	const max = Math.max(1, opts.max ?? MAX_SPARK_COLUMNS);
	const n = values.length;
	const size = n <= max ? 1 : opts.step && opts.step > 1 && Math.ceil(n / opts.step) <= max ? opts.step : Math.ceil(n / max);
	const out: Array<{ value: number | null; start: number }> = [];
	for (let end = n; end > 0; end -= size) {
		const start = Math.max(0, end - size);
		const vs = values.slice(start, end).filter(finite);
		out.unshift({ value: vs.length ? vs.reduce((a, b) => a + b, 0) / vs.length : null, start });
	}
	return out;
}

/**
 * Column heights in px, 1 to `height`, measured from the lower of 0 and the smallest value, so a signed series
 * (the Search Satisfaction score) is drawn too; a series of zeros is 1 px everywhere. Null for a missing value.
 */
export function sparkHeights(values: ReadonlyArray<number | null>, height = SPARK_HEIGHT): Array<number | null> {
	const vs = values.filter(finite);
	if (!vs.length) return values.map(() => null);
	const lo = Math.min(0, ...vs);
	const span = Math.max(0, ...vs) - lo;
	return values.map((v) => (finite(v) ? (span > 0 ? Math.max(1, Math.round(((v - lo) / span) * height)) : 1) : null));
}

/** Input of `sparkColumns`: the series, the first index drawn in the accent color (default 0, every column), the height. */
export interface SparkInput extends BucketOpts {
	values: ReadonlyArray<number | null>;
	/** Columns whose bucket starts at or after this index of `values` use the accent color; earlier ones are muted. */
	accentFrom?: number;
	height?: number;
}

/**
 * A sparkline of at most 14 columns: fixed width cells, bottom aligned, each holding a `bgcolor` cell of its height.
 * Decorative (`aria-hidden`): the figures it shows are in the text next to it. Empty string without a finite value.
 */
export function sparkColumns(input: SparkInput): string {
	const cols = bucketSeries(input.values, input);
	if (!cols.some((c) => c.value !== null)) return "";
	const height = input.height ?? SPARK_HEIGHT;
	const hs = sparkHeights(
		cols.map((c) => c.value),
		height,
	);
	const accentFrom = input.accentFrom ?? 0;
	const cells = cols.map((c, i) => {
		const h = hs[i] ?? null;
		const [cls, color] = c.start >= accentFrom ? ["ec-now", EMAIL_COLORS.now] : ["ec-base", EMAIL_COLORS.base];
		const inner = h === null ? "&nbsp;" : `<table ${TABLE} width="100%"><tr><td class="${cls}" height="${h}" bgcolor="${color}" style="height:${h}px;background-color:${color};font-size:1px;line-height:1px">&nbsp;</td></tr></table>`;
		return `<td valign="bottom" width="${SPARK_COL_WIDTH}" height="${height}" style="width:${SPARK_COL_WIDTH}px;height:${height}px;padding:0 1px;vertical-align:bottom;font-size:1px;line-height:1px">${inner}</td>`;
	});
	return `<table ${TABLE} class="ec-spark" aria-hidden="true" style="margin:6px 0 2px;border-collapse:collapse"><tr>${cells.join("")}</tr></table>`;
}

/** The same columns as block characters for the plain text part (U+2581 to U+2588); a space for a missing value. */
export function sparkText(values: ReadonlyArray<number | null>, opts: BucketOpts = {}): string {
	const cols = bucketSeries(values, opts);
	return sparkHeights(
		cols.map((c) => c.value),
		BLOCKS.length,
	)
		.map((h) => (h === null ? " " : BLOCKS[h - 1]))
		.join("");
}

// ---- Layout --------------------------------------------------------------------------------------------------

/**
 * Number tiles side by side: a row of two equal columns that stack under 480 px where the style block is kept. One
 * cell fills the row alone. `cells` are escaped HTML.
 */
export function gridRow(cells: readonly string[]): string {
	if (cells.length < 2) return cells[0] ?? "";
	const [a, b] = cells;
	const col = (html: string | undefined, pad: string) => `<td class="ec-col" width="50%" valign="top" style="width:50%;vertical-align:top;${pad}">${html ?? ""}</td>`;
	return `<table ${TABLE} class="ec-grid" width="100%" style="border-collapse:collapse"><tr>${col(a, "padding-right:8px")}${col(b, "padding-left:8px")}</tr></table>`;
}

/** One body row of the card with a rule above it; `html` is escaped HTML. */
export const sectionRow = (html: string): string =>
	`<tr><td class="ec-text ec-rule ec-wrap" style="padding:14px 20px;border-top:1px solid ${EMAIL_COLORS.border};color:${EMAIL_COLORS.text};font-family:Arial,Helvetica,sans-serif">${html}</td></tr>`;

/** The one link of an email as a button with a tap area of at least 40 px; `href` and `label` are escaped here. */
export const linkButton = (href: string, label: string): string =>
	`<table ${TABLE} style="margin:12px 0 4px;border-collapse:separate"><tr><td class="ec-link" bgcolor="${EMAIL_COLORS.accent}" style="background-color:${EMAIL_COLORS.accent};color:#ffffff;border-radius:6px"><a class="ec-link" href="${e(href)}" style="display:inline-block;padding:11px 18px;color:#ffffff;background-color:${EMAIL_COLORS.accent};border-radius:6px;font-size:14px;line-height:18px;font-weight:bold;text-decoration:none">${e(label)}</a></td></tr></table>`;

/**
 * Why the reader gets the email and how to stop it. `site`: the site's name ("this site" when absent); `place`: where
 * an administrator removes the address, for example "Dashboards, Schedule email".
 */
export const recipientLine = (input: { site?: string | undefined; place: string }): string =>
	`You receive this because an administrator of ${input.site || "this site"} added your address. To stop it, ask them to remove it under ${input.place}.`;

/** Most characters of the preheader. */
export const PREHEADER_MAX = 140;

/** Input of `emailShell`. Text fields are escaped here; `rows` and `footer` are escaped HTML. */
export interface ShellInput {
	/** Document title, usually the subject. */
	title: string;
	/** Inbox preview line (the headline figures), hidden in the body; cut to 140 characters. */
	preheader: string;
	/** Small line above the heading, such as the site name; left out when empty. */
	eyebrow?: string | undefined;
	heading: string;
	/** Line under the heading: range and update time. */
	sub: string;
	/** Body rows, each from `sectionRow`. */
	rows: string;
	/** Content of the last row: caveats, the link and the recipient line. */
	footer: string;
}

/**
 * The full document: color scheme meta tags, the `EMAIL_STYLE` block, the hidden preheader, a card of at most
 * 640 px (a fixed 640 px table in Outlook for Windows) with a header band, the body rows and the footer row.
 */
export function emailShell(input: ShellInput): string {
	const pre = input.preheader.length > PREHEADER_MAX ? `${input.preheader.slice(0, PREHEADER_MAX - 3).trimEnd()}...` : input.preheader;
	const c = EMAIL_COLORS;
	const eyebrow = input.eyebrow ? `<p class="ec-muted" style="margin:0 0 4px;color:${c.muted};font-size:12px;line-height:16px;text-transform:uppercase;letter-spacing:0.5px">${e(input.eyebrow)}</p>` : "";
	const head = `<tr><td class="ec-text ec-wrap" style="padding:18px 20px 14px;border-top:4px solid ${c.accent};color:${c.text};font-family:Arial,Helvetica,sans-serif">${eyebrow}<h1 class="ec-text" style="margin:0 0 4px;color:${c.text};font-size:20px;line-height:26px">${e(input.heading)}</h1><p class="ec-muted" style="margin:0;color:${c.muted};font-size:13px;line-height:18px">${e(input.sub)}</p></td></tr>`;
	return (
		`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark"><meta name="supported-color-schemes" content="light dark"><title>${e(input.title)}</title><style>${EMAIL_STYLE}</style></head>` +
		`<body class="ec-page ec-text" style="margin:0;padding:0;background-color:${c.page};color:${c.text};font-family:Arial,Helvetica,sans-serif">` +
		`<div style="display:none;max-height:0;max-width:0;overflow:hidden;opacity:0;mso-hide:all;font-size:1px;line-height:1px">${e(pre)}</div>` +
		`<table ${TABLE} class="ec-page" width="100%" bgcolor="${c.page}" style="background-color:${c.page}"><tr><td align="center" style="padding:16px 8px">` +
		`<!--[if mso]><table ${TABLE} width="640" align="center"><tr><td><![endif]-->` +
		`<table ${TABLE} class="ec-card" width="100%" bgcolor="${c.card}" style="max-width:640px;margin:0 auto;background-color:${c.card};border:1px solid ${c.border};border-collapse:collapse;text-align:left">` +
		`${head}${input.rows}${sectionRow(input.footer)}</table>` +
		`<!--[if mso]></td></tr></table><![endif]--></td></tr></table></body></html>`
	);
}
