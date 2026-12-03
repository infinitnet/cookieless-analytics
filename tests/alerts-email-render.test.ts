/** Alert email: kit based HTML and a text part, escaped, no images, scripts or remote URLs, the same figures in both parts. */
import { describe, expect, it } from "vitest";
import { ALERT_RECIPIENT_PLACE, type AlertEmailItem, alertSubject, conditionFigures, renderAlertEmail } from "../src/alerts/email.js";
import { adminLink } from "../src/alerts/run.js";
import type { Condition, ConditionReport } from "../src/alerts/schema.js";
import { FORBIDDEN_PUBLIC_WORDS, PLUGIN_ID } from "../src/contract.js";
import { EMAIL_STYLE, MAX_SPARK_COLUMNS, recipientLine } from "../src/dashboards/email-kit.js";
import { MAIL_MAX_HTML_BYTES } from "../src/dashboards/limits.js";

const ORIGIN = "https://example.org";
const REPORT = adminLink(ORIGIN, "/", "default", "default");
const ALERTS = adminLink(ORIGIN, "/alerts", "default", "default");
const STYLE_TAG = `<style>${EMAIL_STYLE}</style>`;
const T = Date.parse("2026-12-03T07:40:00Z") / 1000;

/** No image, script, svg, link, iframe or form; one style block, the kit's constant; no URL but the admin links; no forbidden word; no long dash. */
function clean(s: string, html = true) {
	const lower = s.toLowerCase();
	if (html) {
		for (const bad of ["<svg", "<img", "<script", "<link", "<iframe", "<form", "<object", "<video", "url("]) expect(lower, bad).not.toContain(bad);
		expect(s.split("<style").length - 1, "one style block").toBe(1);
		expect(s).toContain(STYLE_TAG);
	}
	const rest = s.replaceAll(REPORT, "").replaceAll(ALERTS, "");
	expect(rest, "only admin URLs").not.toContain("http");
	expect(rest.toLowerCase()).not.toContain(PLUGIN_ID);
	for (const w of FORBIDDEN_PUBLIC_WORDS) expect(rest.toLowerCase(), w).not.toContain(w);
	expect(s).not.toMatch(/[\u2013\u2014]/);
}

const drop: Condition = { signal: { report: "overview", metric: "sessions" }, window: 7, baseline: "previous", test: { of: "change_pct", cmp: "lt", value: -30 } };
const report = (over: Partial<ConditionReport> = {}): ConditionReport => ({
	index: 0,
	sentence: "Sessions fell by more than 30% in the last 7 days compared with the 7 days before",
	result: true,
	reason: null,
	value: 1204,
	previous: 1825,
	tested: -34.03,
	unit: "percent",
	periods: { current: { from: "2026-11-26", to: "2026-12-02" }, baseline: { from: "2026-11-19", to: "2026-11-25" } },
	floor: { base: "sessions", min: 30, current: 1204, baseline: 1825 },
	through: "2026-12-02",
	...over,
});
const item = (over: Partial<AlertEmailItem> = {}): AlertEmailItem => ({
	id: "abcdefabcdef",
	name: "Traffic drop",
	kind: "fired",
	since: T,
	sentence: "Sessions fell by more than 30% in the last 7 days compared with the 7 days before.",
	conditions: [{ condition: drop, report: report(), label: "Sessions", series: { values: Array.from({ length: 14 }, (_, i) => (i < 7 ? 260 : 172)), accentFrom: 7 } }],
	annotations: [{ day: "2026-11-28", text: "Theme release" }],
	reportUrl: REPORT,
	...over,
});

describe("alert email", () => {
	it("dates the status in the site timezone", () => {
		// 22:40 UTC on December 2 is 07:40 on December 3 in Tokyo.
		const since = Date.parse("2026-12-02T22:40:00Z") / 1000;
		const tokyo = renderAlertEmail({ site: "Example", tz: "Asia/Tokyo", items: [item({ since })], alertsUrl: ALERTS, generatedAt: T });
		expect(tokyo.text).toContain("Firing since 2026-12-03.");
		expect(tokyo.html).toContain("Firing since 2026-12-03.");
		const recovered = renderAlertEmail({ tz: "Asia/Tokyo", items: [item({ since, kind: "recovered" })], alertsUrl: ALERTS, generatedAt: T });
		expect(recovered.text).toContain("Back to normal since 2026-12-03.");
		expect(renderAlertEmail({ items: [item({ since })], alertsUrl: ALERTS, generatedAt: T }).text).toContain("Firing since 2026-12-02.");
	});

	it("says the figures as the plan's sentence, with pill, bars and sparkline", () => {
		const out = renderAlertEmail({ site: "Example", items: [item()], alertsUrl: ALERTS, generatedAt: T });
		clean(out.html);
		clean(out.text, false);
		expect(out.subject).toBe("Example: Traffic drop");
		const lines = conditionFigures(item().conditions[0] as AlertEmailItem["conditions"][number]).lines;
		expect(lines).toEqual(["Sessions, last 7 days (2026-11-26 to 2026-12-02): 1,204.", "Down 34.0% from 1,825 in the 7 days before.", "Rule: falls by more than 30%."]);
		for (const l of lines) {
			expect(out.text).toContain(l);
			expect(out.html).toContain(l);
		}
		// Pill with arrow, label and judgment; bar pair; sparkline columns of at most 14; annotations; floor base line.
		expect(out.html).toContain("\u2193 -34.0% worse");
		expect(out.html).toContain("This period: 1,204");
		expect(out.html).toContain("7 days before: 1,825");
		expect(out.html.split('class="ec-spark"').length - 1).toBe(1);
		const columns = out.html.split('<td valign="bottom"').length - 1;
		expect(columns).toBeLessThanOrEqual(MAX_SPARK_COLUMNS);
		expect(columns).toBe(14);
		expect(out.html).toContain("Changes in this period");
		expect(out.html).toContain("2026-11-28: Theme release");
		expect(out.text).toContain("- 2026-11-28: Theme release");
		expect(out.html).toContain("Based on 1,204 sessions (1,825 before); the rule needs at least 30.");
		expect(out.html).toContain("Firing since 2026-12-03.");
		// The text part carries the sparkline as block characters.
		expect(out.text).toMatch(/[\u2581-\u2588]{14}/);
		// Why the reader gets it.
		expect(out.html).toContain(recipientLine({ site: "Example", place: ALERT_RECIPIENT_PLACE }));
		expect(out.text).toContain("You receive this because an administrator of Example added your address. To stop it, ask them to remove it under Alerts.");
	});

	it("bar widths stay in range and are never negative", () => {
		const out = renderAlertEmail({ site: "Example", items: [item()], alertsUrl: ALERTS, generatedAt: T });
		const widths = [...out.html.matchAll(/width="(\d+)%"/g)].map((m) => Number(m[1]));
		expect(widths.length).toBeGreaterThan(0);
		for (const w of widths) expect(w >= 0 && w <= 100).toBe(true);
		// No bar pair for a position or the score, the pill and figures only.
		const pos: Condition = { signal: { report: "search_overview", metric: "position" }, window: 7, baseline: "previous", test: { of: "change_abs", cmp: "gt", value: 2 } };
		const p = renderAlertEmail({ items: [item({ conditions: [{ condition: pos, report: report({ value: 10.4, previous: 8.2, unit: "positions", tested: 2.2 }), label: "Search position" }] })], alertsUrl: ALERTS, generatedAt: T });
		expect(p.html).not.toContain("This period:");
		expect(p.html).toContain("Up 2.2 positions from 8.20 in the 7 days before.");
		expect(p.html).toContain(CAVEAT_SEARCH);
	});

	it("lists several rules in one message and names the count in the subject", () => {
		const two = renderAlertEmail({ site: "Example", items: [item(), item({ id: "bbbbbbbbbbbb", name: "Score down", kind: "reminder" })], alertsUrl: ALERTS, generatedAt: T });
		expect(two.subject).toBe("Example: 2 alerts");
		expect(two.text).toContain("TRAFFIC DROP");
		expect(two.text).toContain("SCORE DOWN");
		expect(two.text).toContain("Still firing since 2026-12-03.");
		expect(alertSubject({ items: [item({ kind: "recovered" })] })).toBe("Traffic drop is back to normal");
		expect(alertSubject({ site: "A\u0007B", items: [item({ name: "x".repeat(120) })] })).toHaveLength(80);
		expect(alertSubject({ site: "A\u0007B", items: [item()] })).toBe("A B: Traffic drop");
		expect(alertSubject({ site: "Example", items: [item()], test: true })).toBe("Test: Example: Traffic drop");
	});

	it("escapes names, paths and annotation texts", () => {
		const nasty = '<img src=x onerror="alert(1)">';
		const out = renderAlertEmail({
			site: `Site ${nasty}`,
			items: [item({ name: `Rule ${nasty}`, sentence: `Sessions for ${nasty}`, annotations: [{ day: "2026-11-28", text: nasty }], conditions: [{ condition: { ...drop, signal: { report: "pages", metric: "pageviews", params: { key: nasty } } }, report: report(), label: `Pageviews for ${nasty}` }] })],
			alertsUrl: ALERTS,
			generatedAt: T,
		});
		clean(out.html);
		expect(out.html).not.toContain(nasty);
		expect(out.html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
	});

	it("names Search Satisfaction and adds its estimate caveat; says why a condition has no result", () => {
		const score: Condition = { signal: { report: "satisfaction", metric: "score" }, window: 7, baseline: "previous", test: { of: "change_abs", cmp: "lt", value: -5 } };
		const out = renderAlertEmail({
			items: [
				item({
					conditions: [
						{ condition: score, report: report({ value: 0.14, previous: 0.2, unit: "points", tested: -6, floor: { base: "measured sessions", min: 30, current: 200, baseline: 210 } }), label: "Search Satisfaction score" },
						{ condition: drop, report: report({ result: null, reason: "below_floor", value: 12, previous: 20 }), label: "Sessions" },
					],
				}),
			],
			alertsUrl: ALERTS,
			generatedAt: T,
		});
		clean(out.html);
		expect(out.text).toContain("Search Satisfaction score, last 7 days (2026-11-26 to 2026-12-02): 14.");
		expect(out.text).toContain("Down 6 points from 20 in the 7 days before.");
		expect(out.text).toContain("Pogo-sticking, returned from search, search re-entry and back/forward loads are estimates");
		expect(out.text).toContain("[Not enough data]");
		expect(out.text).toContain("Not enough data: too few sessions, impressions or counts to judge.");
		expect(out.html).not.toContain("This period: 14");
		expect(out.text).not.toMatch(/Search satisfaction/);
	});

	it("drops the indicators first, then the details, to stay under the size cap", () => {
		const many = Array.from({ length: 6 }, (_, i) =>
			item({ id: `r${String(i).padStart(11, "0")}`, name: `Rule ${i}`, annotations: Array.from({ length: 5 }, (_, j) => ({ day: "2026-11-28", text: "x".repeat(400 + j) })), conditions: Array.from({ length: 6 }, () => item().conditions[0] as AlertEmailItem["conditions"][number]) }),
		);
		const out = renderAlertEmail({ site: "Example", items: many, alertsUrl: ALERTS, generatedAt: T });
		expect(new TextEncoder().encode(out.html).length).toBeLessThanOrEqual(MAIL_MAX_HTML_BYTES);
		clean(out.html);
		// The text part keeps every figure.
		expect(out.text.split("Down 34.0% from 1,825").length - 1).toBe(36);
	});
});

const CAVEAT_SEARCH = "Search data arrives 2 to 3 days late.";
