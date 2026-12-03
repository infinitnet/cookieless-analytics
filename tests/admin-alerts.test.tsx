// @vitest-environment jsdom
/** Alerts page: the descriptor entry, list states, the row menu, the editor and the stored shape it builds, presets, preview, validation, Send test, remote sites. */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AlertBodies, type AlertView, type Condition, type Group, parseAlertDraft, parseAlertInput, ruleSentence } from "../src/alerts/schema.js";
import { resetSearchStatus } from "../src/admin/api.js";
import { pages } from "../src/admin/index.js";
import { ALERT_OPTIONS, blankCondition, draftOf, presetDraft, saveProblem, setMetric, setTestChoice, setWindow, testedText, testChoiceOf } from "../src/admin/components/AlertEditor.js";
import { WIKI_PAGES } from "../src/admin/docs-links.js";
import Alerts, { ALERTS_TEXT, duplicateDraft, statusOf, stamp } from "../src/admin/pages/Alerts.js";
import { ADMIN_PAGES } from "../src/index.js";

type Body = Record<string, any>;
let calls: Array<{ route: string; body: Body }> = [];
let items: AlertView[] = [];
let provider = true;
let usable = false;
let admin = true;

const ok = (data: unknown) => new Response(JSON.stringify({ success: true, data }), { status: 200, headers: { "content-type": "application/json" } });
const fail = (status: number, message: string) => new Response(JSON.stringify({ error: { code: "ERR", message } }), { status, headers: { "content-type": "application/json" } });
const src = (id: "google" | "bing", configured: boolean) => ({ id, configured, property: configured ? "sc-domain:example.com" : "", lastRun: null, status: "ok", lastError: null, lastErrorAt: null, syncing: false, rows: 10, firstDay: "2026-03-01", lastDay: "2026-03-11", backfill: null });

const DROP: Condition = { signal: { report: "overview", metric: "sessions" }, window: 7, baseline: "previous", test: { of: "change_pct", cmp: "lt", value: -30 } };
const T0 = Date.UTC(2026, 2, 10, 7, 40) / 1000;
function view(id: string, name: string, extra: Partial<AlertView> = {}): AlertView {
	const when: Group = extra.when ?? { op: "and", items: [DROP] };
	const recipients = admin ? ["ops@example.com", "team@example.com"] : undefined;
	return { id, site: "main", v: 1, name, enabled: true, when, cooldownDays: 0, notifyRecovery: false, created: T0, updated: T0, ...(recipients ? { recipients } : {}), recipientCount: 2, sentence: ruleSentence({ when }), ...extra };
}
function fixture(): AlertView[] {
	return [
		view("aaaaaaaaaaaa", "Traffic drop", { state: { status: "ok", since: T0, checked: T0, notified: undefined } }),
		view("bbbbbbbbbbbb", "Recording stopped", { when: { op: "and", items: [{ signal: { report: "overview", metric: "sessions" }, window: 1, baseline: "none", test: { of: "value", cmp: "lt", value: 1 } }] }, state: { status: "firing", since: T0, checked: T0 + 3600, notified: T0 + 3600 } }),
		view("cccccccccccc", "Score watch", { when: { op: "and", items: [{ signal: { report: "satisfaction", metric: "score" }, window: 7, baseline: "previous", test: { of: "change_abs", cmp: "lt", value: -5 } }] }, state: { status: "no_data", since: T0, checked: T0 } }),
		view("dddddddddddd", "Paused one", { enabled: false }),
		view("eeeeeeeeeeee", "Brand new"),
	];
}

const PREVIEW = {
	result: true,
	status: "firing",
	message: "This rule would notify now.",
	wouldNotify: true,
	sentence: "",
	statements: 10,
	budget: 36,
	conditions: [{ index: 0, sentence: "Sessions fall by more than 30% in the last 7 days compared with the 7 days before", result: true, reason: null, value: 1204, previous: 1825, tested: -34.03, unit: "percent", periods: { current: { from: "2026-03-03", to: "2026-03-09" }, baseline: { from: "2026-02-24", to: "2026-03-02" } }, floor: { base: "sessions", min: 30, current: 1204, baseline: 1825 }, through: "2026-03-09" }],
};

beforeEach(() => {
	resetSearchStatus();
	// Node's own storage globals hide jsdom's under vitest; plain in-memory stores stand in (the shell keeps its view there).
	for (const name of ["localStorage", "sessionStorage"]) {
		const m = new Map<string, string>();
		vi.stubGlobal(name, { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) });
	}
	calls = [];
	provider = true;
	usable = false;
	admin = true;
	items = fixture();
	window.history.replaceState(null, "", "/_emdash/admin/plugins/x/alerts");
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: string, init: RequestInit) => {
			const route = url.split("/plugins/")[1]?.split("/").slice(1).join("/") ?? "";
			const body = JSON.parse(String(init.body ?? "{}")) as Body;
			calls.push({ route, body });
			switch (route) {
				case "sites/list":
					return ok({ sites: [{ id: "main", label: "This site", local: true, kind: "local", timezone: "UTC" }, { id: "far", label: "Far", kind: "remote", origin: "https://far.example.com", timezone: "UTC" }] });
				case "search/status":
					return ok({ site: "main", kind: "local", sources: [src("google", usable), src("bing", false)], provisional: null });
				case "config/goals/list":
					return ok({ items: [{ id: "g1", data: { name: "Signup", type: "event", match: "is", value: "signup" } }], cursor: null });
				case "config/funnels/list":
					return ok({ items: [{ id: "f1", data: { name: "Pricing to signup", mode: "sequential", steps: [{}, {}, {}] } }], cursor: null });
				case "config/segments/list":
					return ok({ items: [{ id: "s1", data: { name: "Mobile", filters: [{ dim: "device", op: "is", values: ["mobile"] }] } }], cursor: null });
				case "alerts/list":
					return ok({ site: "main", items, limit: 10, provider });
				case "alerts/save": {
					const b = AlertBodies.save.safeParse(body);
					if (!b.success) return fail(400, "bad body");
					try {
						parseAlertInput(body.rule);
					} catch (e) {
						return fail(400, (e as Error).message);
					}
					return ok({ ...body.rule, id: body.rule.id ?? "ffffffffffff" });
				}
				case "alerts/delete":
					return AlertBodies.delete.safeParse(body).success ? ok({ deleted: true }) : fail(400, "bad body");
				case "alerts/preview":
					if (!AlertBodies.preview.safeParse(body).success) return fail(400, "bad body");
					parseAlertDraft(body.rule);
					return ok(PREVIEW);
				case "alerts/send-test":
					return AlertBodies.sendTest.safeParse(body).success ? ok({ to: "me@example.com" }) : fail(400, "bad body");
				case "data/query":
					return ok({ report: body.report, range: { from: "2026-03-01", to: "2026-03-31" }, compare: "none", compareRange: null, notices: [], data: { rows: [] } });
				default:
					return ok({ items: [] });
			}
		}),
	);
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

const sent = (route: string) => calls.filter((c) => c.route === route).map((c) => c.body);
const rowOf = (name: string) => screen.getByRole("button", { name, hidden: true }).closest("tr") as HTMLElement;
const editor = () => screen.getByRole("form", { name: /alert rule/ });
const select = (name: string) => within(editor()).getByRole("combobox", { name }) as HTMLSelectElement;
const openMenu = async (name: string) => {
	const button = within(rowOf(name)).getByRole("button", { name: `Actions for ${name}` });
	act(() => button.focus());
	fireEvent.click(button);
	await waitFor(() => expect(button.getAttribute("aria-expanded")).toBe("true"));
	return button;
};
const menuItem = (label: string) => [...document.querySelectorAll('[role="menu"] [role="menuitem"]')].find((e) => e.textContent === label) as HTMLElement;

describe("descriptor", () => {
	it("Alerts is a sidebar page right after Annotations, Settings stays last, with a host icon and a wiki page", () => {
		const paths = ADMIN_PAGES.map((p) => p.path);
		expect(paths[paths.indexOf("/annotations") + 1]).toBe("/alerts");
		expect(paths.at(-1)).toBe("/settings");
		expect(ADMIN_PAGES.find((p) => p.path === "/alerts")).toEqual({ path: "/alerts", label: "Alerts", icon: "bell", group: "Analytics" });
		expect(pages["/alerts"]).toBe(Alerts);
		expect(WIKI_PAGES).toContain("Alerts");
	});
});

describe("helpers", () => {
	it("status words carry the state as text; times read in the site timezone", () => {
		expect(statusOf({ enabled: false, state: undefined }, "UTC").label).toBe("Paused");
		expect(statusOf({ enabled: true, state: undefined }, "UTC").label).toBe("Not checked yet");
		expect(statusOf({ enabled: true, state: { status: "firing", since: T0, checked: T0 } }, "UTC")).toEqual({ label: "Firing since 2026-03-10", variant: "warning" });
		expect(statusOf({ enabled: true, state: { status: "no_data", since: T0, checked: T0 } }, "UTC").label).toBe("Not enough data");
		expect(statusOf({ enabled: true, state: { status: "ok", since: T0, checked: T0 } }, "UTC")).toEqual({ label: "OK", variant: "success" });
		expect(stamp(T0, "UTC")).toBe("2026-03-10 07:40");
		expect(stamp(T0, "Asia/Tokyo")).toBe("2026-03-10 16:40");
		expect(stamp(undefined, "UTC")).toBe("-");
	});

	it("the test choice maps onto quantity, comparison and sign; a rate offers only its change in points", () => {
		expect(testChoiceOf(DROP)).toBe("falls");
		const above = setTestChoice(DROP, "above");
		expect(above).toMatchObject({ baseline: "none", test: { of: "value", cmp: "gt", value: 30 } });
		const rises = setTestChoice(above, "rises");
		expect(rises).toMatchObject({ baseline: "previous", test: { of: "change_pct", cmp: "gt", value: 30 } });
		const rate = setMetric(DROP, "overview:bounce_rate");
		expect(rate.test.of).toBe("change_abs");
		expect(rate.signal).toEqual({ report: "overview", metric: "bounce_rate" });
		const pos = setMetric(DROP, "search_overview:position");
		expect(pos.test.of).toBe("change_abs");
		// A signal read from detailed data only cannot compare with a year earlier.
		expect(setMetric({ ...DROP, baseline: "year" }, "not_found:hits").baseline).toBe("previous");
		// A one-day window compares with the same weekday a week earlier.
		expect(setWindow(DROP, 1).baseline).toBe("week_ago");
		expect(testedText(-34.03, "percent", "change_pct")).toBe("-34%");
		expect(testedText(2.5, "pp", "change_abs")).toBe("+2.5 pp");
		expect(testedText(null, "count", "value")).toBe("-");
	});

	it("the picker offers funnel steps and not found pages besides the annotation targets", () => {
		const ids = ALERT_OPTIONS.map((o) => `${o[1]}:${o[2]}`);
		expect(ids).toEqual(expect.arrayContaining(["overview:sessions", "satisfaction:score", "funnels:drop_off", "funnels:sessions", "not_found:hits", "search_overview:clicks"]));
		expect(new Set(ALERT_OPTIONS.map((o) => o[0]))).toEqual(new Set(["Traffic", "Pages", "Channels", "Goals", "Events", "Revenue", "Search", "Search Satisfaction", "Funnels", "Not found"]));
	});

	it("save problems name the first missing piece; a rule over the query budget is refused before the server", () => {
		const d = presetDraft("traffic_drop");
		expect(saveProblem(d)).toBe("add at least one recipient.");
		expect(saveProblem({ ...d, recipients: "not an address" })).toMatch(/plain email address/);
		expect(saveProblem({ ...d, recipients: "ops@example.com" })).toBeNull();
		expect(saveProblem({ ...d, name: " ", recipients: "ops@example.com" })).toBe("give the rule a name.");
		expect(saveProblem({ ...presetDraft("goal_conversion_drop"), recipients: "ops@example.com" })).toBe("Pick a goal.");
		const five = { ...d, recipients: "ops@example.com", when: { op: "and" as const, items: Array.from({ length: 5 }, blankCondition) } };
		// The server's figure: the check's own 8 statements plus the rule's 2 and 8 per condition with a baseline.
		expect(saveProblem(five)).toMatch(/needs about 50 queries per check; one check allows 36/);
		// 4 conditions with a baseline fit the rule's own estimate (34) but not the check (42): Save stays off.
		const four = { ...five, when: { op: "and" as const, items: Array.from({ length: 4 }, blankCondition) } };
		expect(saveProblem(four)).toMatch(/needs about 42 queries per check/);
		const three = { ...five, when: { op: "and" as const, items: Array.from({ length: 3 }, blankCondition) } };
		expect(saveProblem(three)).toBeNull();
	});

	it("a duplicate is a new draft named as a copy, the original untouched", () => {
		const v = fixture()[0] as AlertView;
		const d = duplicateDraft(v);
		expect(d.id).toBeUndefined();
		expect(d.name).toBe("Traffic drop (copy)");
		expect(d.when).toEqual(v.when);
		expect(d.when).not.toBe(v.when);
		expect(d.recipients).toBe("ops@example.com\nteam@example.com");
		expect(duplicateDraft({ ...v, name: "x".repeat(80) }).name).toHaveLength(80);
		expect(draftOf(v).id).toBe(v.id);
	});
});

describe("list", () => {
	it("one row per rule: the name, the rule as a sentence, a labeled status, last checked and notified, the recipient count", async () => {
		render(<Alerts />);
		await screen.findByRole("table");
		const r = rowOf("Recording stopped");
		const cells = within(r).getAllByRole("cell").map((c) => c.textContent);
		expect(cells.slice(1, 6)).toEqual([items[1]?.sentence, "Firing since 2026-03-10", "2026-03-10 08:40", "2026-03-10 08:40", "2"]);
		// The sentence is the server's (`ruleSentence`), shown as sent.
		expect(within(rowOf("Traffic drop")).getAllByRole("cell")[1]?.textContent).toBe(items[0]?.sentence);
		expect(items[0]?.sentence).toMatch(/^Sessions .* by more than 30% in the last 7 days compared with the 7 days before\.$/);
		expect(within(rowOf("Traffic drop")).getByText("OK")).toBeTruthy();
		expect(within(rowOf("Score watch")).getByText("Not enough data")).toBeTruthy();
		expect(within(rowOf("Paused one")).getByText("Paused")).toBeTruthy();
		expect(within(rowOf("Brand new")).getByText("Not checked yet")).toBeTruthy();
		expect(screen.getByText("5 of 10 rules")).toBeTruthy();
		expect(sent("alerts/list")).toEqual([{}]);
	});

	it("a click anywhere on a row opens its editor", async () => {
		render(<Alerts />);
		await screen.findByRole("table");
		fireEvent.click(within(rowOf("Traffic drop")).getAllByRole("cell")[1] as HTMLElement);
		expect(await screen.findByRole("form", { name: "Edit alert rule" })).toBeTruthy();
		expect((within(editor()).getByRole("textbox", { name: "Name" }) as HTMLInputElement).value).toBe("Traffic drop");
	});

	it("the row menu works from the keyboard: arrow keys move, Escape closes and returns focus", async () => {
		render(<Alerts />);
		await screen.findByRole("table");
		const button = await openMenu("Traffic drop");
		const menu = document.querySelector('[role="menu"]') as HTMLElement;
		const labels = [...menu.querySelectorAll('[role="menuitem"]')].map((e) => e.textContent);
		expect(labels).toEqual(["Edit", "Duplicate", "Pause", "Delete"]);
		fireEvent.keyDown(menu, { key: "ArrowDown" });
		await waitFor(() => expect(labels).toContain(document.activeElement?.textContent));
		const first = document.activeElement;
		fireEvent.keyDown(document.activeElement as HTMLElement, { key: "ArrowDown" });
		await waitFor(() => expect(document.activeElement).not.toBe(first));
		fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Escape" });
		await waitFor(() => expect(button.getAttribute("aria-expanded")).toBe("false"));
		await waitFor(() => expect(document.activeElement).toBe(button));
	});

	it("Delete arms a confirmation that names the rule; only Confirm delete sends it", async () => {
		render(<Alerts />);
		await screen.findByRole("table");
		await openMenu("Score watch");
		fireEvent.click(menuItem("Delete"));
		expect(await screen.findByText(ALERTS_TEXT.confirm("Score watch"))).toBeTruthy();
		expect(sent("alerts/delete")).toEqual([]);
		fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
		expect(screen.queryByText(ALERTS_TEXT.confirm("Score watch"))).toBeNull();
		await openMenu("Score watch");
		fireEvent.click(menuItem("Delete"));
		fireEvent.click(await screen.findByRole("button", { name: "Confirm delete" }));
		await screen.findByText(ALERTS_TEXT.deleted("Score watch"));
		expect(sent("alerts/delete")).toEqual([{ id: "cccccccccccc" }]);
	});

	it("Pause saves the stored rule turned off; Resume turns it on", async () => {
		render(<Alerts />);
		await screen.findByRole("table");
		await openMenu("Traffic drop");
		fireEvent.click(menuItem("Pause"));
		await screen.findByText(ALERTS_TEXT.paused("Traffic drop"));
		expect(sent("alerts/save")[0]).toEqual({ rule: { id: "aaaaaaaaaaaa", name: "Traffic drop", enabled: false, when: { op: "and", items: [DROP] }, cooldownDays: 0, notifyRecovery: false, recipients: ["ops@example.com", "team@example.com"] } });
		await openMenu("Paused one");
		fireEvent.click(menuItem("Resume"));
		await screen.findByText(ALERTS_TEXT.resumed("Paused one"));
		// A resumed rule is due at once (the save sets next to now), so the hourly check picks it up.
		expect(ALERTS_TEXT.resumed("Paused one")).toBe("Resumed Paused one. It is checked again within the hour.");
		expect(sent("alerts/save")[1]?.rule.enabled).toBe(true);
	});

	it("Duplicate opens a new rule; saving it sends no id", async () => {
		render(<Alerts />);
		await screen.findByRole("table");
		await openMenu("Traffic drop");
		fireEvent.click(menuItem("Duplicate"));
		await screen.findByRole("form", { name: "New alert rule" });
		expect((within(editor()).getByRole("textbox", { name: "Name" }) as HTMLInputElement).value).toBe("Traffic drop (copy)");
		fireEvent.click(within(editor()).getByRole("button", { name: "Save rule" }));
		await screen.findByText(ALERTS_TEXT.saved);
		const rule = sent("alerts/save")[0]?.rule;
		expect(rule.id).toBeUndefined();
		expect(rule.name).toBe("Traffic drop (copy)");
	});

	it("below Admin the recipients are a count: Pause is not offered and the editor says why it needs the addresses", async () => {
		admin = false;
		items = fixture();
		render(<Alerts />);
		await screen.findByRole("table");
		await openMenu("Traffic drop");
		expect([...document.querySelectorAll('[role="menu"] [role="menuitem"]')].map((e) => e.textContent)).toEqual(["Edit", "Duplicate", "Delete"]);
		expect(screen.getByText(ALERTS_TEXT.hiddenPause)).toBeTruthy();
		fireEvent.click(menuItem("Edit"));
		await screen.findByRole("form", { name: "Edit alert rule" });
		expect(within(editor()).getByRole("textbox", { name: /Recipients/ }).getAttribute("placeholder")).toBe("2 recipients, visible to Admins only. Enter the addresses again to save.");
	});

	it("a full site offers no new rule and says how to free a slot", async () => {
		items = Array.from({ length: 10 }, (_, i) => view(`r${String(i).padStart(11, "0")}`, `Rule ${i}`));
		render(<Alerts />);
		await screen.findByRole("table");
		expect((screen.getByRole("button", { name: ALERTS_TEXT.add }) as HTMLButtonElement).disabled).toBe(true);
		expect(screen.getByText(ALERTS_TEXT.full(10))).toBeTruthy();
	});

	it("without an email provider a notice says rules are checked but nothing is sent", async () => {
		provider = false;
		render(<Alerts />);
		expect(await screen.findByText(ALERTS_TEXT.noProvider)).toBeTruthy();
	});

	it("a remote site shows the remote notice and loads no rules", async () => {
		window.history.replaceState(null, "", "/_emdash/admin/plugins/x/alerts?site=far");
		render(<Alerts />);
		expect(await screen.findByText(/Configuration is managed on the selected site/)).toBeTruthy();
		expect(screen.getByRole("link", { name: "Open the admin of Far" }).getAttribute("href")).toBe("https://far.example.com/_emdash/admin/plugins/cookieless-analytics/alerts");
		expect(sent("alerts/list")).toEqual([]);
	});
});

describe("empty state and presets", () => {
	it("explains alerts and offers the presets as whole-card buttons; Search presets only with Search connected", async () => {
		items = [];
		render(<Alerts />);
		expect(await screen.findByText(ALERTS_TEXT.emptyTitle)).toBeTruthy();
		expect(screen.getByText(ALERTS_TEXT.emptyHint)).toBeTruthy();
		const cards = screen.getByRole("list", { name: "Start from a preset" });
		const names = within(cards).getAllByRole("button").map((b) => b.getAttribute("aria-label") ?? b.textContent);
		expect(names).toContain("Start from Traffic drop");
		expect(names).toContain("Start from Search Satisfaction score down 5 points");
		expect(names).not.toContain("Start from Search clicks drop");
		for (const b of within(cards).getAllByRole("button")) expect(b.className).toContain("ca-stretch");
	});

	it("a preset fills the editor: metric, window, test, threshold with its unit, baseline", async () => {
		items = [];
		render(<Alerts />);
		fireEvent.click(await screen.findByRole("button", { name: "Start from Traffic drop" }));
		await screen.findByRole("form", { name: "New alert rule" });
		expect((within(editor()).getByRole("textbox", { name: "Name" }) as HTMLInputElement).value).toBe("Traffic drop");
		expect(select("Metric, condition 1").value).toBe("overview:sessions");
		expect(select("Window, condition 1").value).toBe("7");
		expect(select("Test, condition 1").value).toBe("falls");
		expect((within(editor()).getByRole("spinbutton", { name: "Threshold, condition 1" }) as HTMLInputElement).value).toBe("30");
		expect(select("Unit, condition 1").value).toBe("change_pct");
		expect(select("Compared with, condition 1").value).toBe("previous");
		expect(select("Start from").value).toBe("traffic_drop");
	});

	it("a funnel preset asks for the funnel; its steps follow the funnel", async () => {
		items = [];
		render(<Alerts />);
		fireEvent.click(await screen.findByRole("button", { name: "Start from Funnel step drop-off rise" }));
		await screen.findByRole("form", { name: "New alert rule" });
		expect(within(editor()).getByText("Pick a funnel.")).toBeTruthy();
		await waitFor(() => expect(within(select("Funnel, condition 1")).getAllByRole("option")).toHaveLength(2));
		fireEvent.change(select("Funnel, condition 1"), { target: { value: "f1" } });
		expect(within(editor()).queryByText("Pick a funnel.")).toBeNull();
		expect(within(select("Step, condition 1")).getAllByRole("option").map((o) => o.textContent)).toEqual(["Choose a step", "Step 1", "Step 2", "Step 3"]);
		expect(select("Step, condition 1").value).toBe("2");
		// A rate's change is in percentage points.
		expect(within(editor()).getByText("pp")).toBeTruthy();
	});
});

describe("editor", () => {
	it("builds the stored shape: groups with All or Any, a nested group, a value test without baseline, the advanced options", async () => {
		render(<Alerts />);
		fireEvent.click(await screen.findByRole("button", { name: ALERTS_TEXT.add }));
		await screen.findByRole("form", { name: "New alert rule" });
		const e = editor();
		fireEvent.change(within(e).getByRole("textbox", { name: "Name" }), { target: { value: "Bad week" } });
		// Condition 1: bounce rate above 70% (a rate value is in percent, without baseline).
		fireEvent.change(select("Metric, condition 1"), { target: { value: "overview:bounce_rate" } });
		fireEvent.change(select("Test, condition 1"), { target: { value: "above" } });
		fireEvent.change(within(e).getByRole("spinbutton", { name: "Threshold, condition 1" }), { target: { value: "70" } });
		expect(within(e).queryByRole("combobox", { name: "Compared with, condition 1" })).toBeNull();
		// A nested group of any of two conditions.
		fireEvent.click(within(e).getByRole("button", { name: "Add group" }));
		fireEvent.click(within(e).getByRole("button", { name: "Add condition to this group" }));
		fireEvent.change(select("Window, condition 3"), { target: { value: "1" } });
		fireEvent.change(select("Metric, condition 3"), { target: { value: "goals:completions" } });
		fireEvent.change(within(e).getByRole("combobox", { name: "Goal" }), { target: { value: "g1" } });
		fireEvent.click(within(within(e).getByRole("radiogroup", { name: "Group 2 matches" })).getByRole("radio", { name: "All of these" }));
		fireEvent.click(within(within(e).getByRole("radiogroup", { name: "Notify when" })).getByRole("radio", { name: "Any of these" }));
		// Advanced: a minimum volume on condition 2, re-notify every 3 days, a recovery notice.
		fireEvent.click(within(e).getByRole("button", { name: "Advanced" }));
		fireEvent.change(within(e).getByRole("spinbutton", { name: "Minimum volume, condition 2 (optional)" }), { target: { value: "200" } });
		fireEvent.change(within(e).getByRole("combobox", { name: "Repeat" }), { target: { value: "3" } });
		fireEvent.click(within(e).getByRole("checkbox", { name: /Send a notice when the rule recovers/ }));
		fireEvent.change(within(e).getByRole("textbox", { name: /Recipients/ }), { target: { value: "ops@example.com\nteam@example.com" } });
		fireEvent.click(within(e).getByRole("button", { name: "Save rule" }));
		await screen.findByText(ALERTS_TEXT.saved);
		expect(sent("alerts/save")).toEqual([
			{
				rule: {
					name: "Bad week",
					enabled: true,
					when: {
						op: "or",
						items: [
							{ signal: { report: "overview", metric: "bounce_rate" }, window: 7, baseline: "none", test: { of: "value", cmp: "gt", value: 70 } },
							{
								op: "and",
								items: [
									{ ...blankCondition(), minBase: 200 },
									{ signal: { report: "goals", metric: "completions", params: { goal: "g1" } }, window: 1, baseline: "week_ago", test: { of: "change_pct", cmp: "lt", value: -30 } },
								],
							},
						],
					},
					cooldownDays: 3,
					notifyRecovery: true,
					recipients: ["ops@example.com", "team@example.com"],
				},
			},
		]);
	});

	it("validation: a bad address, a missing row and the reason Save is off", async () => {
		render(<Alerts />);
		fireEvent.click(await screen.findByRole("button", { name: ALERTS_TEXT.add }));
		const e = await screen.findByRole("form", { name: "New alert rule" });
		const save = within(e).getByRole("button", { name: "Save rule" }) as HTMLButtonElement;
		expect(save.disabled).toBe(true);
		expect(within(e).getByText("Save is off: give the rule a name.")).toBeTruthy();
		fireEvent.change(within(e).getByRole("textbox", { name: "Name" }), { target: { value: "Pages" } });
		expect(within(e).getByText("Save is off: add at least one recipient.")).toBeTruthy();
		fireEvent.change(within(e).getByRole("textbox", { name: /Recipients/ }), { target: { value: "not-an-address" } });
		expect(within(e).getAllByText(/Use a plain email address/).length).toBeGreaterThan(0);
		fireEvent.change(within(e).getByRole("textbox", { name: /Recipients/ }), { target: { value: "ops@example.com" } });
		fireEvent.change(select("Metric, condition 1"), { target: { value: "pages:exit_rate" } });
		expect(within(e).getByRole("alert").textContent).toBe("Pick the row to measure (a channel, a page, an event or a query).");
		expect(save.disabled).toBe(true);
		fireEvent.change(within(e).getByRole("combobox", { name: "Page" }), { target: { value: "/pricing" } });
		expect(save.disabled).toBe(false);
	});

	it("the preview runs on the draft and shows each condition's figures and whether the rule would notify now", async () => {
		render(<Alerts />);
		fireEvent.click(await screen.findByRole("button", { name: ALERTS_TEXT.add }));
		const e = await screen.findByRole("form", { name: "New alert rule" });
		const preview = within(e).getByRole("region", { name: "Preview" });
		expect(await within(preview).findByText("This rule would notify now.", undefined, { timeout: 3000 })).toBeTruthy();
		const rows = within(within(preview).getByRole("table")).getAllByRole("row");
		expect(within(rows[1] as HTMLElement).getAllByRole("cell").map((c) => c.textContent)).toEqual([
			"Sessions fall by more than 30% in the last 7 days compared with the 7 days before Floor: 30 sessions; 1,204 now, 1,825 before.",
			"1,204",
			"1,825",
			"-34%",
			"Met",
		]);
		// The estimate the server checks a save against: 8 for the check, 2 for the rule, 8 for the condition.
		expect(within(preview).getByText("About 18 of 36 queries per check.")).toBeTruthy();
		const body = sent("alerts/preview")[0];
		expect(body?.rule.when).toEqual({ op: "and", items: [blankCondition()] });
		expect(body?.rule.recipients).toEqual([]);
	});

	it("Send test sends the draft to the caller's own address and says where it went", async () => {
		render(<Alerts />);
		fireEvent.click(await screen.findByRole("button", { name: ALERTS_TEXT.add }));
		const e = await screen.findByRole("form", { name: "New alert rule" });
		fireEvent.click(within(e).getByRole("button", { name: "Send test" }));
		expect(await within(e).findByText("A test email was sent to me@example.com.")).toBeTruthy();
		expect(sent("alerts/send-test")[0]?.rule.recipients).toEqual([]);
	});

	it("labels every control; no control in the editor lacks an accessible name", async () => {
		render(<Alerts />);
		fireEvent.click(await screen.findByRole("button", { name: ALERTS_TEXT.add }));
		const e = await screen.findByRole("form", { name: "New alert rule" });
		fireEvent.click(within(e).getByRole("button", { name: "Advanced" }));
		fireEvent.click(within(e).getByRole("button", { name: "Filters and segment" }));
		for (const el of e.querySelectorAll("input, select, textarea, button")) {
			const named = el.getAttribute("aria-label") || el.closest("label")?.textContent?.trim() || el.textContent?.trim() || (el.id && document.querySelector(`label[for="${el.id}"]`));
			expect(named, el.outerHTML.slice(0, 120)).toBeTruthy();
		}
	});
});
