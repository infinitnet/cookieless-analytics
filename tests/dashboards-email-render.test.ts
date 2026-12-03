/** Dashboard email body: table based HTML from the email kit and a text part, escaped, no images, scripts or remote URLs. */
import { beforeAll, describe, expect, it } from "vitest";
import { describeChange } from "../src/charts/change.js";
import { FORBIDDEN_PUBLIC_WORDS, PLUGIN_ID } from "../src/contract.js";
import { BUDGET_LINE, EMAIL_TABLE_FIGURES, type EmailTile, RECIPIENT_PLACE, renderEmail } from "../src/dashboards/email.js";
import {
	barPair,
	barPairFits,
	barWidths,
	bucketSeries,
	DARK_COLORS,
	deltaPill,
	EMAIL_COLORS,
	EMAIL_STYLE,
	emailShell,
	gridRow,
	MAX_SPARK_COLUMNS,
	PILL_TONES,
	pillTone,
	PREHEADER_MAX,
	recipientLine,
	shareBar,
	shareWidth,
	sparkColumns,
	sparkHeights,
	sparkText,
} from "../src/dashboards/email-kit.js";
import { adminUrl, composeEmail, mailDeps } from "../src/dashboards/mail.js";
import { type Dashboard, MAIL_MAX_HTML_BYTES, readDashboard } from "../src/dashboards/schema.js";
import { readTemplate } from "../src/dashboards/templates.js";
import type { TileData } from "../src/dashboards/tiles.js";
import { clearReportCache } from "../src/query/reports/index.js";
import type { Settings } from "../src/settings.js";
import { memColl, T0 } from "./agent.helpers.js";
import { seedRevenue } from "./fixtures/revenue.js";
import { seed } from "./fixtures/seed.js";
import { schemaDb } from "./helpers.js";

const ADMIN = adminUrl("https://example.org", { id: "abcdefabcdef", site: "default" }, "default");
const STYLE_TAG = `<style>${EMAIL_STYLE}</style>`;

/**
 * No image, script, svg, link, iframe or form; exactly one style block, the kit's constant; no remote URL but the admin
 * link; no forbidden word or plugin id outside it; no long dashes.
 */
function clean(s: string, html = true) {
	const lower = s.toLowerCase();
	// The text part is plain text: a visitor's path such as "<img src=x>" is shown as written, never interpreted.
	if (html) {
		for (const bad of ["<svg", "<img", "<script", "<link", "<iframe", "<form", "<object", "<video", "url("]) expect(lower, bad).not.toContain(bad);
		expect(s.split("<style").length - 1, "one style block").toBe(1);
		expect(s).toContain(STYLE_TAG);
	}
	expect(s.split("http").length - 1, "one URL").toBe(1);
	const rest = s.replaceAll(ADMIN, "").toLowerCase();
	expect(rest).not.toContain(PLUGIN_ID);
	for (const w of FORBIDDEN_PUBLIC_WORDS) expect(rest, w).not.toContain(w);
	expect(s).not.toMatch(/[\u2013\u2014]/);
}

/** Start tags with their attributes (attribute values are escaped, so they hold no raw `>`). */
function tags(html: string): Array<{ name: string; attrs: Record<string, string> }> {
	return [...html.matchAll(/<([a-z][a-z0-9]*)\b([^>]*)>/gi)].map((m) => ({
		name: (m[1] ?? "").toLowerCase(),
		attrs: Object.fromEntries([...(m[2] ?? "").matchAll(/([a-z-]+)="([^"]*)"/gi)].map((a) => [(a[1] ?? "").toLowerCase(), a[2] ?? ""])),
	}));
}
const classes = (t: { attrs: Record<string, string> }) => (t.attrs.class ?? "").split(/\s+/).filter(Boolean);
const withClass = (html: string, c: string) => tags(html).filter((t) => classes(t).includes(c));

/**
 * The design holds with inline styles alone, and every inline color has a dark counterpart: an element with an
 * inline text color, background or border color carries a class of `DARK_COLORS` for it (the accent rule is kept).
 */
function inlineAndDark(html: string) {
	for (const t of tags(html)) {
		const style = t.attrs.style ?? "";
		const cls = classes(t);
		const dark = cls.map((c) => DARK_COLORS[c]).filter(Boolean);
		const where = `<${t.name} class="${t.attrs.class ?? ""}" style="${style}">`;
		if (/(^|;)color:/.test(style)) expect(dark.some((d) => d?.fg), where).toBe(true);
		if (/background-color:/.test(style) || t.attrs.bgcolor) expect(dark.some((d) => d?.bg), where).toBe(true);
		const border = [...style.matchAll(/border(?:-[a-z]+)?:[^;]*solid (#[0-9a-f]{6})/gi)].map((m) => m[1]);
		if (border.some((b) => b !== EMAIL_COLORS.accent)) expect(dark.some((d) => d?.bd), where).toBe(true);
		// A dark class never stands alone: the light value it overrides is inline.
		for (const c of cls) {
			const d = DARK_COLORS[c];
			if (d?.fg) expect(style, `${c} ${where}`).toMatch(/(^|;)color:#/);
			if (d?.bg) expect(!!t.attrs.bgcolor || /background-color:#/.test(style), `${c} ${where}`).toBe(true);
		}
		if (cls.includes("ec-col")) expect(style).toContain("width:50%");
	}
}

/** Widths in percent of the filled cells of bar tables, current bars before baseline bars. */
const fills = (html: string) => withClass(html, "ec-now").concat(withClass(html, "ec-base")).map((t) => t.attrs.width ?? "");

const asDashboard = (builtin: string): Dashboard => {
	const { kind: _k, description: _d, dependencies: _x, ...t } = readTemplate({ builtin });
	return readDashboard({ ...t, id: "abcdefabcdef", site: "default", v: 1, created: 1, updated: 1 });
};

const td = (o: Partial<TileData>): TileData => ({ kind: "table", metric: null, value: null, buckets: [], lines: [], rows: [], columns: [], notices: [], ...o });
const bytes = (s: string) => new TextEncoder().encode(s).length;

/** WCAG contrast ratio of two #rrggbb colors. */
function contrast(a: string, b: string): number {
	const lum = (hex: string) => {
		const [r, g, bl] = [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)) as [number, number, number];
		return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
	};
	const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p) as [number, number];
	return (x + 0.05) / (y + 0.05);
}

describe("email kit", () => {
	const up = describeChange("visitors", 1234, 1102, { format: "number" });
	const down = describeChange("visitors", 900, 1102, { format: "number" });
	const small = describeChange("visitors", 20, 10, { format: "number" });
	const none = describeChange("visitors", 20, null, { format: "number", reason: "Before <b> & after" });

	it("has one style block under 2 KB with stacking, dark colors and the Outlook.com markers, and valid nesting", () => {
		expect(bytes(EMAIL_STYLE)).toBeLessThan(2048);
		expect(EMAIL_STYLE).toContain("@media screen and (max-width:480px){.ec-col{display:block!important;width:100%!important");
		expect(EMAIL_STYLE).toContain("@media (prefers-color-scheme:dark){.ec-page{");
		expect(EMAIL_STYLE).toContain("[data-ogsc] .ec-text{color:");
		expect(EMAIL_STYLE).toContain("[data-ogsb] .ec-card{background-color:");
		expect(EMAIL_STYLE.split("{").length).toBe(EMAIL_STYLE.split("}").length);
		// Gmail discards the block on syntax it cannot parse, and the block holds no URL, import or comment.
		expect(EMAIL_STYLE).not.toMatch(/@import|url\(|\/\*|:root|:is\(|:where\(|>=|<=/);
	});

	it("keeps every text color at 4.5:1 or more, light and dark", () => {
		const dark = (c: string) => DARK_COLORS[c] as { bg?: string; fg?: string };
		const card = dark("ec-card").bg as string;
		expect(contrast(EMAIL_COLORS.text, EMAIL_COLORS.card)).toBeGreaterThanOrEqual(4.5);
		expect(contrast(EMAIL_COLORS.muted, EMAIL_COLORS.card)).toBeGreaterThanOrEqual(4.5);
		expect(contrast("#ffffff", EMAIL_COLORS.accent)).toBeGreaterThanOrEqual(4.5);
		for (const t of Object.values(PILL_TONES)) expect(contrast(t.fg, t.bg), t.fg).toBeGreaterThanOrEqual(4.5);
		expect(contrast(dark("ec-text").fg as string, card)).toBeGreaterThanOrEqual(4.5);
		expect(contrast(dark("ec-muted").fg as string, card)).toBeGreaterThanOrEqual(4.5);
		for (const c of ["ec-better", "ec-worse", "ec-neutral", "ec-link"]) expect(contrast(dark(c).fg as string, dark(c).bg as string), c).toBeGreaterThanOrEqual(4.5);
	});

	it("pills: arrow, label and word in the tone of the judgment; neutral without comparison or with small numbers; escaped", () => {
		expect([up, down, small, none].map(pillTone)).toEqual(["better", "worse", "neutral", "neutral"]);
		expect(deltaPill(up)).toContain('class="ec-pill ec-better"');
		expect(deltaPill(up)).toContain(`>\u2191 +12.0% better</td>`);
		expect(deltaPill(down)).toContain(`>\u2193 -18.3% worse</td>`);
		expect(deltaPill(small, " (x)")).toContain(`>\u2191 +10 better (small numbers) (x)</td>`);
		expect(deltaPill(none)).toContain('title="Before &lt;b&gt; &amp; after"');
		expect(deltaPill(none)).toContain(">No comparison</td>");
		expect(deltaPill(null)).toBe("");
		inlineAndDark(deltaPill(up) + deltaPill(none));
	});

	it("bar widths: percent of the larger value, at least 1 for a positive value, none for a missing, negative or zero pair", () => {
		expect(barWidths(1234, 1102)).toEqual({ current: 100, baseline: 89 });
		expect(barWidths(1, 100000)).toEqual({ current: 1, baseline: 100 });
		expect(barWidths(0, 10)).toEqual({ current: 0, baseline: 100 });
		for (const [a, b] of [[0, 0], [-1, 5], [5, null], [Number.NaN, 1], [1, Number.POSITIVE_INFINITY]] as const) expect(barWidths(a, b), `${a} ${b}`).toBeNull();
		expect(["count", "pp", "duration", "decimal", "money:USD"].every((u) => barPairFits(u as never))).toBe(true);
		expect(barPairFits("positions")).toBe(false);
		expect(barPairFits("points")).toBe(false);
		const html = barPair({ label: "This period", value: 50, text: "<50>" }, { label: "Previous", value: 100, text: "100" });
		expect(fills(html)).toEqual(["50%", "100%"]);
		expect(html).toContain("This period: &lt;50&gt;");
		expect(withClass(html, "ec-rail")).toHaveLength(1);
		expect(barPair({ label: "a", value: -1, text: "" }, { label: "b", value: 1, text: "" })).toBe("");
		inlineAndDark(html);
	});

	it("share bars: width of the top value, never negative or above 100", () => {
		expect(shareWidth(20, 50)).toBe(40);
		expect(shareWidth(80, 50)).toBe(100);
		expect(shareWidth(0, 50)).toBe(0);
		expect(shareWidth(-3, 50)).toBeNull();
		expect(shareWidth("9", 50)).toBeNull();
		expect(shareWidth(3, 0)).toBeNull();
		expect(fills(shareBar(20, 50))).toEqual(["40%"]);
		expect(shareBar(-1, 50)).toBe("");
	});

	it("sparklines: at most 14 columns, daily series by week ending on the latest day, signed values, text blocks", () => {
		const short = [1, 2, null, 4];
		expect(bucketSeries(short)).toEqual(short.map((value, start) => ({ value, start })));
		const days = Array.from({ length: 30 }, (_, i) => i + 1);
		const weeks = bucketSeries(days, { step: 7 });
		expect(weeks).toHaveLength(5);
		expect(weeks.map((w) => w.start)).toEqual([0, 2, 9, 16, 23]);
		expect(weeks[4]?.value).toBe(27);
		expect(weeks[0]?.value).toBe(1.5);
		// A step that does not fit falls back to an even split.
		expect(bucketSeries(Array.from({ length: 365 }, () => 1), { step: 7 }).length).toBeLessThanOrEqual(MAX_SPARK_COLUMNS);
		expect(bucketSeries(Array.from({ length: 100 }, () => 1)).length).toBeLessThanOrEqual(MAX_SPARK_COLUMNS);
		expect(bucketSeries([null, null, null], { max: 2 })).toEqual([{ value: null, start: 0 }, { value: null, start: 1 }]);
		expect(sparkHeights([0, 5, 10], 10)).toEqual([1, 5, 10]);
		expect(sparkHeights([-0.2, 0, 0.3], 10)).toEqual([1, 4, 10]);
		expect(sparkHeights([3, 3], 10)).toEqual([10, 10]);
		expect(sparkHeights([0, 0], 10)).toEqual([1, 1]);
		expect(sparkHeights([null, 2], 10)).toEqual([null, 10]);
		expect(sparkText([0, 1, 2, 3, 4, 5, 6, 7, null, 8])).toBe("\u2581\u2581\u2582\u2583\u2584\u2585\u2586\u2587 \u2588");
		const html = sparkColumns({ values: days, step: 7, accentFrom: 16 });
		expect(withClass(html, "ec-spark")).toHaveLength(1);
		expect(html).toContain('aria-hidden="true"');
		// Buckets start at 0, 2, 9, 16 and 23: the last two are in the highlighted window.
		expect(withClass(html, "ec-base")).toHaveLength(3);
		expect(withClass(html, "ec-now")).toHaveLength(2);
		const cols = sparkColumns({ values: Array.from({ length: 98 }, (_, i) => i) });
		expect(tags(cols).filter((t) => t.name === "td" && t.attrs.valign === "bottom")).toHaveLength(MAX_SPARK_COLUMNS);
		for (const t of withClass(cols, "ec-now")) expect(Number(t.attrs.height)).toBeGreaterThanOrEqual(1);
		expect(sparkColumns({ values: [null, null] })).toBe("");
		inlineAndDark(html);
	});

	it("grid, recipient line and shell: two columns that stack, escaped text, a cut preheader", () => {
		expect(gridRow(["<b>a</b>"])).toBe("<b>a</b>");
		expect(withClass(gridRow(["a", "b"]), "ec-col")).toHaveLength(2);
		expect(recipientLine({ place: RECIPIENT_PLACE })).toBe("You receive this because an administrator of this site added your address. To stop it, ask them to remove it under Dashboards, Schedule email.");
		expect(recipientLine({ site: "Shop", place: "Alerts" })).toContain("an administrator of Shop added");
		const html = emailShell({ title: "<t>", preheader: "x".repeat(300), eyebrow: "A & B", heading: "<h>", sub: "s", rows: "", footer: "" });
		expect(html).toContain("<title>&lt;t&gt;</title>");
		expect(html).toContain(">A &amp; B</p>");
		expect(html).toContain(">&lt;h&gt;</h1>");
		expect(html).toContain(`>${"x".repeat(PREHEADER_MAX - 3)}...</div>`);
		expect(html).toContain('<meta name="color-scheme" content="light dark"><meta name="supported-color-schemes" content="light dark">');
		expect(html).toContain("<!--[if mso]>");
		inlineAndDark(html);
	});
});

describe("renderEmail of every tile kind", () => {
	const dashboard = readDashboard({
		id: "abcdefabcdef",
		site: "default",
		v: 1,
		name: `Team <view> & "friends"`,
		tiles: [
			{ id: "k00001", report: "overview", kind: "kpi", metric: "visitors", w: 1 },
			{ id: "l00001", report: "timeseries", kind: "line", metrics: ["visitors"], w: 3 },
			{ id: "a00001", report: "timeseries", kind: "area", metrics: ["sessions"], w: 2, title: "Sessions <b>" },
			{ id: "b00001", report: "pages", kind: "bars", w: 1 },
			{ id: "d00001", report: "devices", kind: "donut", w: 1 },
			{ id: "t00001", report: "pages", kind: "table", w: 2, limit: 10 },
			{ id: "s00001", report: "search_position_bands_series", kind: "stacked", metric: "queries", w: 3 },
			{ id: "e00001", report: "channels", kind: "table", w: 1 },
		],
		defaults: { range: "30d", compare: "none", filters: [] },
		viewer: { ranges: ["30d"], compare: false },
		created: 1,
		updated: 1,
	});
	const buckets = ["2026-03-10", "2026-03-11"];
	const values = [10, 20];
	const tiles: EmailTile[] = [
		{ data: td({ kind: "kpi", metric: "visitors", value: 1234, compare: { visitors: 1102 } }) },
		{ data: td({ kind: "line", metric: "visitors", buckets, lines: [{ key: "visitors", values, compare: [5, 16] }], notices: ["summary"] }) },
		{ data: td({ kind: "area", metric: "sessions", buckets, lines: [{ key: "sessions", values, compare: null }] }) },
		{ data: td({ kind: "bars", metric: "visitors", rows: [{ label: "<img src=x>", value: 50 }, { label: "/b", value: 20 }] }) },
		{ data: td({ kind: "donut", metric: "visitors", rows: [{ label: "desktop", value: 70 }] }) },
		{ data: td({ kind: "table", columns: ["key", "visitors", "bounce_rate"], rows: Array.from({ length: 10 }, (_, i) => ({ key: `/post-${i}/"q"&<x>`, visitors: 100 - i, bounce_rate: 0.3 })) }) },
		{ data: td({ kind: "stacked", stack: { keys: ["b1"], labels: ["Positions 1 to 3"], series: [{ t: "2026-03-09", values: { b1: 4 } }] } }) },
		{ data: null, budget: true },
	];
	const out = renderEmail({ dashboard, tiles, range: "30d", compare: true, adminUrl: ADMIN, generatedAt: T0 });

	it("has no svg, image, script, remote URL or forbidden word, one style block, and stays under the size cap", () => {
		clean(out.html);
		clean(out.text, false);
		expect(bytes(out.html)).toBeLessThan(MAIL_MAX_HTML_BYTES);
		expect(out.html).toContain("<table");
	});

	it("renders with inline styles alone, and every inline color has a dark counterpart", () => {
		inlineAndDark(out.html);
		const stripped = out.html.replace(STYLE_TAG, "");
		expect(stripped).not.toContain("<style");
		inlineAndDark(stripped);
		// The figures are in the HTML without the style block.
		for (const s of ["1,234", "\u2191 +12.0% better", "Latest: 20, previous: 16", "/post-9/"]) expect(stripped).toContain(s);
	});

	it("escapes every dynamic string: a row key <img src=x> appears escaped", () => {
		expect(out.html).toContain("&lt;img src=x&gt;");
		expect(out.html).not.toContain("<img src=x>");
		expect(out.html).toContain("Team &lt;view&gt; &amp; &quot;friends&quot;");
		expect(out.html).toContain("Sessions &lt;b&gt;");
		expect(out.html).toContain("/post-0/&quot;q&quot;&amp;&lt;x&gt;");
		expect(out.subject).toBe(`Team <view> & "friends": Last 30 days`);
	});

	it("shows KPI value and change, series as latest, previous and change, tables, the budget line and the caveats", () => {
		expect(out.text).toContain("1,234\n\u2191 +12.0% better, +132, from 1,102");
		// Small numbers stay muted in words; the judgment still reads.
		expect(out.text).toContain("Latest: 20, previous: 16, change: \u2191 +4 better (small numbers)");
		expect(out.text).toContain("Latest: 20, previous: 10, change: \u2191 +10 better (small numbers)");
		expect(out.text).toContain("- <img src=x>: Visitors 50");
		expect(out.html).toContain(BUDGET_LINE);
		expect(out.text).toContain("Distinct visitors per day");
		expect(out.text).toContain("daily summaries");
		expect(out.text.trim().endsWith(ADMIN)).toBe(true);
	});

	it("a number tile: pill in the judgment tone, detail, bar pair of this period and the previous one", () => {
		const pill = withClass(out.html, "ec-pill");
		expect(pill).toHaveLength(1);
		expect(classes(pill[0] as never)).toContain("ec-better");
		expect(out.html).toContain(`>\u2191 +12.0% better</td>`);
		expect(out.html).toContain(">+132, from 1,102</p>");
		const start = out.html.indexOf('class="ec-bars"');
		const bars = out.html.slice(start, out.html.indexOf("</td></tr></table></td></tr></table>", start));
		expect(bars).toContain("This period: 1,234");
		expect(bars).toContain("Previous: 1,102");
		expect(fills(bars)).toEqual(["100%", "89%"]);
	});

	it("series tiles: one sparkline per metric, and the trend as block characters in the text part", () => {
		expect(withClass(out.html, "ec-spark")).toHaveLength(2);
		expect(out.text).toContain("Trend: \u2584\u2588");
	});

	it("breakdowns: a share bar after the name in percent of the top row; rates get none", () => {
		const bars = out.html.slice(out.html.indexOf(">&lt;img src=x&gt;<"), out.html.indexOf(">desktop<"));
		expect(withClass(bars, "ec-share")).toHaveLength(2);
		expect(fills(bars)).toEqual(["100%", "40%"]);
		const rate = renderEmail({
			dashboard: { name: "R", tiles: [{ id: "b00002", report: "pages", kind: "bars", metric: "bounce_rate", w: 1 } as Dashboard["tiles"][number]] },
			tiles: [{ data: td({ kind: "bars", metric: "bounce_rate", rows: [{ label: "/a", value: 0.4 }] }) }],
			range: "7d",
			compare: false,
			adminUrl: ADMIN,
			generatedAt: T0,
		});
		expect(withClass(rate.html, "ec-share")).toHaveLength(0);
		expect(rate.html).toContain("40.0%");
	});

	it("number tiles sit two per row in a grid that stacks; other tiles take a row each", () => {
		const two = renderEmail({
			dashboard: { name: "K", tiles: [dashboard.tiles[0], { ...dashboard.tiles[0], id: "k00002", metric: "sessions" }, dashboard.tiles[5]] as Dashboard["tiles"] },
			tiles: [tiles[0] as EmailTile, { data: td({ kind: "kpi", metric: "sessions", value: 2000, compare: { sessions: 2500 } }) }, tiles[5] as EmailTile],
			range: "7d",
			compare: true,
			adminUrl: ADMIN,
			generatedAt: T0,
		});
		expect(withClass(two.html, "ec-grid")).toHaveLength(1);
		expect(withClass(two.html, "ec-col")).toHaveLength(2);
		expect(classes(withClass(two.html, "ec-pill")[1] as never)).toContain("ec-worse");
		expect(withClass(out.html, "ec-grid")).toHaveLength(0);
	});

	it("tables show the name and three figures in the HTML, every column in the text part", () => {
		const cols = ["key", "visitors", "sessions", "pageviews", "bounce_rate", "avg_duration"];
		const one = renderEmail({
			dashboard: { name: "T", tiles: [{ id: "t00002", report: "pages", kind: "table", w: 3, columns: cols.slice(1) } as Dashboard["tiles"][number]] },
			tiles: [{ data: td({ kind: "table", columns: cols, rows: [{ key: "/a", visitors: 5, sessions: 6, pageviews: 7, bounce_rate: 0.5, avg_duration: 42 }] }) }],
			range: "7d",
			compare: false,
			adminUrl: ADMIN,
			generatedAt: T0,
		});
		expect(tags(one.html).filter((t) => t.name === "th")).toHaveLength(1 + 1 + EMAIL_TABLE_FIGURES);
		expect(one.html).toContain(">7</td>");
		expect(one.html).not.toContain(">Bounce rate<");
		expect(one.html).toContain("2 more columns in the admin and in the text version of this email.");
		expect(one.text).toContain("- /a: Visitors 5, Sessions 6, Pageviews 7, Bounce rate 50.0%, Avg. session duration 42s");
	});

	it("leads with a hidden preheader of the headline figures, and ends with the link and the recipient line", () => {
		expect(out.html).toMatch(/<div style="display:none;[^"]*">Visitors 1,234 \(\u2191 \+12\.0% better\)<\/div>/);
		expect(withClass(out.html, "ec-link").some((t) => t.name === "a" && t.attrs.href === ADMIN)).toBe(true);
		const line = recipientLine({ place: RECIPIENT_PLACE });
		expect(out.html).toContain(line);
		expect(out.text).toContain(`${line}\n\nOpen this dashboard in the admin: ${ADMIN}`);
		const named = renderEmail({ dashboard, tiles, range: "30d", compare: true, adminUrl: ADMIN, generatedAt: T0, site: "Shop <1>" });
		expect(named.html).toContain(">Shop &lt;1&gt;</p>");
		expect(named.html).toContain("an administrator of Shop &lt;1&gt; added your address");
		expect(named.text.startsWith("Shop <1>\nTeam <view>")).toBe(true);
	});

	it("prints the hidden term count of a site search tile and caps the HTML size", () => {
		const one = renderEmail({ dashboard: { name: "S", tiles: [dashboard.tiles[5] as Dashboard["tiles"][number]] }, tiles: [{ data: tiles[5]?.data ?? null, hiddenTerms: 3 }], range: "7d", compare: false, adminUrl: ADMIN, generatedAt: T0 });
		expect(one.html).toContain("3 search terms used in only one session are not shown.");
		const huge = td({ kind: "table", columns: ["key", "visitors"], rows: Array.from({ length: 25 }, (_, i) => ({ key: `/${"x".repeat(500)}${i}`, visitors: i })) });
		const big = renderEmail({
			dashboard: { name: "Big", tiles: Array.from({ length: 12 }, () => dashboard.tiles[5] as Dashboard["tiles"][number]) },
			tiles: Array.from({ length: 12 }, () => ({ data: huge })),
			range: "7d",
			compare: false,
			adminUrl: ADMIN,
			generatedAt: T0,
		});
		expect(bytes(big.html)).toBeLessThanOrEqual(MAIL_MAX_HTML_BYTES);
		clean(big.html);
	});

	it("drops bars and sparklines first when the HTML passes the cap, and keeps every figure", () => {
		const keys = ["visitors", "sessions", "pageviews", "views_per_session"];
		const hours = Array.from({ length: 90 }, (_, i) => `2026-01-01 ${String(i).padStart(2, "0")}`);
		const line = td({ kind: "line", metric: "visitors", granularity: "hour", buckets: hours, lines: keys.map((k, j) => ({ key: k, values: hours.map((_, i) => ((i * 7 + j) % 13) + 1), compare: null })) });
		const tile = { id: "l00002", report: "timeseries", kind: "line", metrics: keys, w: 3 } as Dashboard["tiles"][number];
		const mail = (n: number) => renderEmail({ dashboard: { name: "Many", tiles: Array.from({ length: n }, () => tile) }, tiles: Array.from({ length: n }, () => ({ data: line })), range: "90d", compare: false, adminUrl: ADMIN, generatedAt: T0 });
		const one = mail(1);
		expect(withClass(one.html, "ec-spark")).toHaveLength(4);
		const perTile = bytes(one.html) - bytes(mail(0).html);
		const n = Math.ceil(MAIL_MAX_HTML_BYTES / perTile) + 1;
		expect(n).toBeLessThanOrEqual(12);
		const many = mail(n);
		expect(bytes(many.html)).toBeLessThanOrEqual(MAIL_MAX_HTML_BYTES);
		expect(many.html).not.toContain("ec-spark");
		expect(many.html.split("Visitors, latest:").length - 1).toBe(n);
		expect(many.html).not.toContain("too large for an email");
		expect(many.text.split("Visitors trend:").length - 1).toBe(n);
	});
});

describe("Search Satisfaction score in the email", () => {
	const dashboard = readDashboard({
		id: "abcdefabcdef",
		site: "default",
		v: 1,
		name: "Search",
		tiles: [
			{ id: "k00001", report: "satisfaction", kind: "kpi", metric: "score", w: 1 },
			{ id: "t00001", report: "satisfaction", kind: "table", w: 2, columns: ["score", "measured"], params: { rank: "worst" } },
		],
		defaults: { range: "30d", compare: "none", filters: [] },
		viewer: { ranges: ["30d"], compare: false },
		created: 1,
		updated: 1,
	});
	const tiles: EmailTile[] = [
		{ data: td({ kind: "kpi", metric: "score", value: 0.24, note: "Low sample: under 30 measured sessions, the sample minimum." }) },
		{ data: td({ kind: "table", columns: ["key", "score", "measured"], rows: [{ key: "/a", score: 0.5, measured: 12, low_sample: "yes" }, { key: "/b", score: -0.157, measured: 80, low_sample: "no" }] }) },
	];

	it("prints the score in points, \"low sample\" under a low sample score and the line under the number tile", () => {
		const m = renderEmail({ dashboard, tiles, range: "30d", compare: false, generatedAt: 1_793_000_000, adminUrl: ADMIN });
		clean(m.html);
		clean(m.text, false);
		expect(m.text).toContain("24\nLow sample: under 30 measured sessions, the sample minimum.");
		expect(m.text).toContain("- /a: Score 50 (low sample), Measured 12");
		expect(m.text).toContain("- /b: Score -16, Measured 80");
		expect(m.html).toMatch(/>50<p class="ec-muted" style="[^"]*">low sample<\/p><\/td>/);
		expect(m.html).toContain("Low sample: under 30 measured sessions, the sample minimum.");
		// A signed score gets no share bar.
		expect(withClass(m.html, "ec-share")).toHaveLength(0);
	});

	it("a score change is a points pill without a bar pair", () => {
		const m = renderEmail({ dashboard, tiles: [{ data: td({ kind: "kpi", metric: "score", value: 0.25, compare: { score: 0.21, sessions: 400 } }) }, tiles[1] as EmailTile], range: "30d", compare: true, generatedAt: 1_793_000_000, adminUrl: ADMIN });
		expect(m.html).toContain(`>\u2191 +4 points better</td>`);
		expect(m.text).toContain("25\n\u2191 +4 points better, from 21");
		expect(withClass(m.html, "ec-bars")).toHaveLength(0);
	});
});

describe("impact tiles in the email", () => {
	const LOW = "Low sample: under 30 measured sessions, the sample minimum.";
	const impactTile = (id: string, metric: string, report: string, kind = "kpi") => ({ id, report: "impact", kind, metric, w: kind === "kpi" ? 1 : 3, params: { annotation: "latest", report } }) as unknown as Dashboard["tiles"][number];
	const impact = (o: Partial<NonNullable<TileData["impact"]>> = {}) => ({ before: 0.21, after: 0.25, complete: true, daysAfter: 14, day: "2026-03-10", ...o });
	const mail = (tile: Dashboard["tiles"][number], data: TileData) => renderEmail({ dashboard: { name: "Impact", tiles: [tile] }, tiles: [{ data }], range: "30d", compare: false, adminUrl: ADMIN, generatedAt: T0 });

	it("the Search Satisfaction score: change in points, no bar pair", () => {
		const m = mail(impactTile("i00001", "score", "satisfaction"), td({ kind: "kpi", metric: "score", value: 0.25, compare: { score: 0.21 }, impact: impact() }));
		clean(m.html);
		inlineAndDark(m.html);
		expect(m.text).toContain("After 2026-03-10: 25, before: 21 (\u2191 +4 points better)");
		expect(m.html).toContain(`>\u2191 +4 points better</td>`);
		expect(m.html).toContain(">After 2026-03-10: 25, before: 21</p>");
		expect(withClass(m.html, "ec-bars")).toHaveLength(0);
		expect(m.html).toMatch(/<div class="ec-text" style="[^"]*">25<\/div>/);
	});

	it("a low sample window: no comparison, and the note line in both parts", () => {
		const m = mail(impactTile("i00001", "score", "satisfaction"), td({ kind: "kpi", metric: "score", value: 0.25, compare: { score: 0.21, low_sample: true }, impact: impact(), note: LOW }));
		clean(m.html);
		expect(m.text).toContain(`After 2026-03-10: 25, before: 21 (No comparison)\n${LOW}`);
		expect(classes(withClass(m.html, "ec-pill")[0] as never)).toContain("ec-neutral");
		expect(m.html).toContain(">No comparison</td>");
		expect(m.html).toContain(`>${LOW}</p>`);
	});

	it("a count: bar pair of after and before, the not notable mark and the partial window line", () => {
		const m = mail(impactTile("i00002", "visitors", "overview"), td({ kind: "kpi", metric: "visitors", value: 1300, compare: { visitors: 1000 }, impact: impact({ before: 1000, after: 1300, complete: false, daysAfter: 5, notable: false }) }));
		clean(m.html);
		expect(m.text).toContain("After 2026-03-10: 1,300, before: 1,000 (\u2191 +30.0% better (not notable))\nThe after window has 5 days so far; numbers will change.");
		expect(m.html).toContain("After: 1,300");
		expect(m.html).toContain("Before: 1,000");
		expect(fills(m.html)).toEqual(["100%", "77%"]);
	});

	it("a line tile: the impact figures, the note and a sparkline muted up to the annotation day", () => {
		const buckets = ["2026-03-08", "2026-03-09", "2026-03-10", "2026-03-11", "2026-03-12"];
		const data = td({ kind: "line", metric: "score", value: 0.25, compare: { score: 0.21, low_sample: true }, impact: impact(), note: LOW, buckets, lines: [{ key: "score", values: [0.2, 0.22, 0.21, 0.24, 0.26], compare: null }] });
		const m = mail(impactTile("i00003", "score", "satisfaction", "line"), data);
		clean(m.html);
		expect(m.text).toContain(`After 2026-03-10: 25, before: 21 (No comparison)\n${LOW}`);
		expect(m.html).toContain(`>${LOW}</p>`);
		expect(withClass(m.html, "ec-spark")).toHaveLength(1);
		expect(withClass(m.html, "ec-base")).toHaveLength(3);
		expect(withClass(m.html, "ec-now")).toHaveLength(2);
	});
});

describe("rendered email of the built-in templates", () => {
	let env: Awaited<ReturnType<typeof schemaDb>>;
	let empty: Awaited<ReturnType<typeof schemaDb>>;
	let settings: Settings;
	beforeAll(async () => {
		env = await schemaDb();
		settings = await seed(env, "UTC");
		seedRevenue(env.raw);
		empty = await schemaDb();
	});
	const compose = (e: typeof env, d: Dashboard, compare: boolean) => {
		clearReportCache();
		const deps = mailDeps({ db: async () => e.db, settings: async () => settings }, { input: null, storage: { segments: memColl(), goals: memColl() }, kv: e.kv }, settings, "https://example.org");
		return composeEmail({ ...deps, now: T0 + 3600 }, d, { range: "30d", compare });
	};

	it("the weekly digest: figures, no svg, image, script, second URL, forbidden word or long dash", async () => {
		const m = await compose(env, asDashboard("weekly-digest"), true);
		clean(m.html);
		clean(m.text, false);
		inlineAndDark(m.html);
		expect(m.text).toContain("VISITORS");
		expect(m.text).toContain("TOP PAGES");
		expect(m.text).not.toContain("could not be loaded");
		expect(withClass(m.html, "ec-pill").length).toBeGreaterThan(0);
		expect(bytes(m.html)).toBeLessThan(MAIL_MAX_HTML_BYTES);
	});

	it("the Revenue template shows amounts with the currency code", async () => {
		const m = await compose(env, asDashboard("revenue"), false);
		clean(m.html);
		clean(m.text, false);
		inlineAndDark(m.html);
		expect(m.text).toMatch(/REVENUE \(USD\)/);
		expect(m.text).toContain("Amounts in USD.");
		expect(m.text).not.toContain("could not be loaded");
	});

	it("omits revenue tiles on a site without revenue", async () => {
		const m = await compose(empty, asDashboard("revenue"), false);
		clean(m.html);
		expect(m.text).not.toMatch(/REVENUE|ORDERS/);
		expect(m.html).not.toContain("No revenue recorded yet");
	});
});
