/** Alert routes: permissions, site binding, remote refusal, recipients below Admin, limits, preview, send test. */
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { alertDeps } from "../src/alerts/run.js";
import { STORAGE } from "../src/index.js";
import { ALERT_MESSAGES, ALERT_STATEMENT_BUDGET, type AlertPreviewAnswer, type AlertView, type Condition, MAX_ALERTS_PER_INSTALL, MAX_ALERTS_PER_SITE } from "../src/alerts/schema.js";
import { invalidateRegistry } from "../src/multisite/registry.js";
import { type AlertsCtx, alertRoutes } from "../src/routes/alerts.js";
import { clearReportCache } from "../src/query/reports/index.js";
import type { Settings } from "../src/settings.js";
import { alertsColl, memColl, T0 } from "./agent.helpers.js";
import { seed } from "./fixtures/seed.js";
import { hostColl, MemoryKv, schemaDb, sitesColl } from "./helpers.js";

const ADMIN = { email: "owner@example.com", role: 50 };
const EDITOR = { email: "editor@example.com", role: 40 };
const drop: Condition = { signal: { report: "overview", metric: "sessions" }, window: 1, baseline: "previous", test: { of: "change_pct", cmp: "lt", value: -30 } };
const live: Condition = { signal: { report: "overview", metric: "sessions" }, window: 1, baseline: "none", test: { of: "value", cmp: "gt", value: 0 } };
const rule = (over: Record<string, unknown> = {}) => ({ name: "Traffic drop", when: { op: "and", items: [drop] }, recipients: ["ops@example.com", "boss@example.com"], ...over });

let env: Awaited<ReturnType<typeof schemaDb>>;
let full: Settings;
let storage: AlertsCtx["storage"];
let kv: MemoryKv;
let clock = T0 + 8 * 3600;
let sent: Array<{ to: string; subject: string; text: string; html?: string }>;
const provider = { send: async (m: { to: string; subject: string; text: string; html?: string }) => void sent.push(m) };
const routes = alertRoutes({
	settings: async () => ({ siteId: "default" }),
	remoteIds: () => ["shop"],
	now: () => clock,
	deps: async (ctx) => alertDeps({ db: async () => env.db, settings: async () => full }, { input: null, storage: { goals: memColl(), segments: memColl(), funnels: memColl(), annotations: memColl(), sites: ctx.storage.sites }, kv: env.kv }, full, "https://example.org", "Example"),
});
type Name = keyof typeof routes;
const call = <T = Record<string, unknown>>(name: Name, input: unknown, user: { email: string; role: number } | undefined = ADMIN, email: typeof provider | undefined = provider) =>
	routes[name].handler({ input, storage, user, kv, email } as AlertsCtx) as Promise<T>;
const fails = (name: Name, input: unknown, user?: { email: string; role: number }, email?: typeof provider) => call(name, input, user, email).then(() => null, (e: { code?: string }) => e.code ?? String(e));

beforeAll(async () => {
	env = await schemaDb();
	full = await seed(env, "UTC");
});
beforeEach(() => {
	invalidateRegistry();
	clearReportCache();
	clock = T0 + 8 * 3600;
	sent = [];
	kv = new MemoryKv();
	storage = { alerts: alertsColl(), sites: sitesColl([{ id: "blog", label: "The Blog" }]) } as AlertsCtx["storage"];
});

describe("alert routes", () => {
	it("reads under plugins:read and writes under plugins:manage", () => {
		expect(Object.fromEntries(Object.entries(routes).map(([n, r]) => [n, r.permission]))).toEqual({
			"alerts/list": "plugins:read",
			"alerts/status": "plugins:read",
			"alerts/save": "plugins:manage",
			"alerts/delete": "plugins:manage",
			"alerts/preview": "plugins:read",
			"alerts/send-test": "plugins:manage",
		});
	});

	it("saves, lists, updates and deletes per site; a remote site is refused with a typed error", async () => {
		const a = await call<AlertView>("alerts/save", { rule: rule() });
		expect(a).toMatchObject({ site: "default", v: 1, name: "Traffic drop", enabled: true, cooldownDays: 0, notifyRecovery: false, recipientCount: 2, next: clock });
		expect(a.sentence).toBe("Sessions fell by more than 30% yesterday compared with the day before.");
		const b = await call<AlertView>("alerts/save", { rule: rule({ name: "Blog" }), site: "blog" });
		expect(b.site).toBe("blog");
		expect((await call<{ items: AlertView[] }>("alerts/list", {})).items.map((x) => x.name)).toEqual(["Traffic drop"]);
		expect((await call<{ items: AlertView[] }>("alerts/list", { site: "blog" })).items.map((x) => x.name)).toEqual(["Blog"]);
		expect(await fails("alerts/save", { rule: rule(), site: "shop" })).toBe("remote_site_not_alertable");
		expect(await fails("alerts/preview", { rule: rule(), site: "shop" })).toBe("remote_site_not_alertable");
		expect(await call("alerts/list", { site: "shop" })).toMatchObject({ items: [], remote: true });
		expect(await fails("alerts/list", { site: "nope" })).toBe("unknown_site");
		// Another site's rule is not found here.
		expect(await fails("alerts/delete", { id: b.id })).toBe("not_found");
		// Pause: next goes; resume: due on the next tick.
		const paused = await call<AlertView>("alerts/save", { rule: rule({ id: a.id, enabled: false }) });
		expect(paused.next).toBeUndefined();
		expect(paused.created).toBe(a.created);
		clock += 10;
		const resumed = await call<AlertView>("alerts/save", { rule: rule({ id: a.id }) });
		expect(resumed.next).toBe(clock);
		expect(await call("alerts/delete", { id: a.id })).toEqual({ id: a.id, deleted: true });
		expect((await call<{ items: unknown[] }>("alerts/list", {})).items).toEqual([]);
	});

	it("keeps the status while the conditions stay, and starts over when they change", async () => {
		const a = await call<AlertView>("alerts/save", { rule: rule() });
		const coll = storage.alerts as ReturnType<typeof memColl>;
		const state = { status: "firing", since: 5, checked: 6, through: "2026-03-12", values: [] };
		coll.items.set(a.id, { ...(coll.items.get(a.id) as object), state, next: 999 });
		const renamed = await call<AlertView>("alerts/save", { rule: rule({ id: a.id, name: "Renamed" }) });
		expect(renamed.state).toMatchObject({ status: "firing", since: 5 });
		expect(renamed.next).toBe(999);
		const changed = await call<AlertView>("alerts/save", { rule: rule({ id: a.id, when: { op: "and", items: [live] } }) });
		expect(changed.state).toBeUndefined();
		expect(changed.next).toBe(clock);
	});

	it("a saved recipient change drops the removed addresses from the pending retries", async () => {
		const a = await call<AlertView>("alerts/save", { rule: rule() });
		const coll = storage.alerts as ReturnType<typeof memColl>;
		coll.items.set(a.id, { ...(coll.items.get(a.id) as object), state: { status: "firing", since: 1, checked: 1, pending: ["ops@example.com", "boss@example.com"], retries: 1 } });
		await call("alerts/save", { rule: rule({ id: a.id, recipients: ["OPS@example.com", "new@example.com"] }) });
		expect((coll.items.get(a.id) as { state?: unknown }).state).toMatchObject({ status: "firing", pending: ["ops@example.com"], retries: 1 });
		await call("alerts/save", { rule: rule({ id: a.id, recipients: ["new@example.com"] }) });
		const state = (coll.items.get(a.id) as { state?: Record<string, unknown> }).state;
		expect(state).toMatchObject({ status: "firing" });
		expect(state).not.toHaveProperty("pending");
		expect(state).not.toHaveProperty("retries");
	});

	it("the rule sentence names goals, funnels and segments, not their ids", async () => {
		storage.goals = memColl({ g1: { site: "default", name: "Signup" }, g2: { site: "blog", name: "Other site" } });
		storage.funnels = memColl({ f1: { site: "default", name: "Checkout", steps: [] } });
		storage.segments = memColl({ s1: { site: "default", name: "Mobile" } });
		const when = {
			op: "and",
			items: [
				{ signal: { report: "goals", metric: "completions", params: { goal: "g1" }, segment: "s1" }, window: 7, baseline: "none", test: { of: "value", cmp: "lt", value: 1 } },
				{ signal: { report: "funnels", metric: "sessions", params: { funnel: "f1", key: "1" } }, window: 7, baseline: "none", test: { of: "value", cmp: "lt", value: 1 } },
			],
		};
		const saved = await call<AlertView>("alerts/save", { rule: rule({ when }) });
		expect(saved.sentence).toContain("Goal completions of Signup in segment Mobile");
		const [item] = (await call<{ items: AlertView[] }>("alerts/list", {})).items;
		expect(item?.sentence).toContain("Goal completions of Signup in segment Mobile");
		expect(item?.sentence).toContain("Funnel sessions at step 1 of Checkout");
		// A rule without a goal, funnel or segment keeps the plain sentence.
		storage.goals = undefined;
		await call("alerts/delete", { id: saved.id });
		await call("alerts/save", { rule: rule() });
		expect((await call<{ items: AlertView[] }>("alerts/list", {})).items[0]?.sentence).toBe("Sessions fell by more than 30% yesterday compared with the day before.");
	});

	it("shows recipients to Admins only, with the count for other roles", async () => {
		const a = await call<AlertView>("alerts/save", { rule: rule() });
		expect(a.recipients).toEqual(["ops@example.com", "boss@example.com"]);
		const asEditor = (await call<{ items: AlertView[] }>("alerts/list", {}, EDITOR)).items[0];
		expect(asEditor?.recipients).toBeUndefined();
		expect(asEditor?.recipientCount).toBe(2);
		expect(JSON.stringify(asEditor)).not.toContain("@example.com");
		// Pending addresses of a failed notice are counted, never listed.
		const coll = storage.alerts as ReturnType<typeof memColl>;
		coll.items.set(a.id, { ...(coll.items.get(a.id) as object), state: { status: "firing", since: 1, checked: 1, pending: ["ops@example.com"], retries: 1 } });
		const admin = (await call<{ items: AlertView[] }>("alerts/list", {})).items[0];
		expect(admin?.state).toMatchObject({ pendingCount: 1 });
		expect(admin?.state).not.toHaveProperty("pending");
	});

	it("limits the rules per site and answers the schema's typed errors", async () => {
		for (let i = 0; i < MAX_ALERTS_PER_SITE; i++) await call("alerts/save", { rule: rule({ name: `R${i}` }) });
		expect(await fails("alerts/save", { rule: rule() })).toBe("too_many_alerts");
		// The other site has its own limit.
		expect(await fails("alerts/save", { rule: rule(), site: "blog" })).toBe(null);
		expect(await fails("alerts/save", { rule: rule({ recipients: [] }), site: "blog" })).toBe("invalid_alert");
		const heavy = { op: "and", items: Array.from({ length: 6 }, () => drop) };
		expect(await fails("alerts/save", { rule: rule({ when: heavy }), site: "blog" })).toBe("alert_over_budget");
		expect(await fails("alerts/save", { rule: rule({ id: "zzzzzzzzzzzz" }), site: "blog" })).toBe("not_found");
	});

	it("lists, counts and caps rules on the host's storage without an index: one read for every site", async () => {
		const h = hostColl("alerts", [...STORAGE.alerts.indexes]);
		storage.alerts = h.coll as never;
		// Other sites already hold all but 3 rules of the install.
		for (let i = 0; i < MAX_ALERTS_PER_INSTALL - 3; i++) await h.coll.put(`other${String(i).padStart(7, "0")}`, { site: `other${Math.floor(i / MAX_ALERTS_PER_SITE)}`, name: "Other" });
		const a = await call<AlertView>("alerts/save", { rule: rule() });
		clock += 1;
		await call<AlertView>("alerts/save", { rule: rule({ name: "Blog" }), site: "blog" });
		clock += 1;
		await call<AlertView>("alerts/save", { rule: rule({ name: "Second" }) });
		h.reset();
		expect((await call<{ items: AlertView[] }>("alerts/list", {})).items.map((x) => x.name)).toEqual(["Traffic drop", "Second"]);
		expect(h.statements()).toBe(1);
		expect(await call("alerts/status", { site: "blog" })).toMatchObject({ rules: 1, enabled: 1 });
		// The install is full: a new rule is refused for every site, with the install's limit in the message.
		await expect(call("alerts/save", { rule: rule(), site: "blog" })).rejects.toMatchObject({ code: "too_many_alerts", message: ALERT_MESSAGES.installRules });
		// An edit is no new rule.
		expect(await fails("alerts/save", { rule: rule({ id: a.id, name: "Renamed" }) })).toBe(null);
		await call("alerts/delete", { id: a.id });
		expect(await fails("alerts/save", { rule: rule({ name: "Room again" }), site: "blog" })).toBe(null);
	});

	it("an event's rate is refused: the event narrows the sessions, so it is always 100%", async () => {
		const rate: Condition = { signal: { report: "events", metric: "rate", params: { key: "signup" } }, window: 7, baseline: "none", test: { of: "value", cmp: "lt", value: 50 } };
		await expect(call("alerts/save", { rule: rule({ when: { op: "and", items: [rate] } }) })).rejects.toMatchObject({ code: "invalid_alert", message: `when.items.0.signal.metric: ${ALERT_MESSAGES.eventRate}` });
		expect(await fails("alerts/preview", { rule: rule({ when: { op: "and", items: [rate] } }) })).toBe("invalid_alert");
		expect(await fails("alerts/save", { rule: rule({ when: { op: "and", items: [{ ...rate, signal: { ...rate.signal, metric: "events" }, test: { of: "value", cmp: "lt", value: 1 } }] } }) })).toBe(null);
	});

	it("a preview or test send whose reads run past the budget answers alert_over_budget", async () => {
		const heavy = alertRoutes({
			settings: async () => ({ siteId: "default" }),
			now: () => clock,
			deps: async (ctx) => {
				const d = alertDeps({ db: async () => env.db, settings: async () => full }, { input: null, storage: { goals: memColl(), segments: memColl(), funnels: memColl(), annotations: memColl(), sites: ctx.storage.sites }, kv: env.kv }, full, "https://example.org", "Example");
				return { ...d, reader: async (site, db, now, take) => ({ ...(await d.reader(site, db, now, take)), dispatch: async () => { for (;;) await db.all("SELECT 1", []); } }) };
			},
		});
		const run = (name: "alerts/preview" | "alerts/send-test") =>
			heavy[name].handler({ input: { rule: rule() }, storage, user: ADMIN, kv, email: provider } as AlertsCtx).then(() => null, (e: { code?: string; message?: string; status?: number }) => [e.code, e.status, e.message]);
		expect(await run("alerts/preview")).toEqual(["alert_over_budget", 400, ALERT_MESSAGES.budgetRun]);
		expect(await run("alerts/send-test")).toEqual(["alert_over_budget", 400, ALERT_MESSAGES.budgetRun]);
		expect(sent).toEqual([]);
	});

	it("previews a draft or a stored rule under the budget", async () => {
		const p = await call<AlertPreviewAnswer>("alerts/preview", { rule: { name: "Live", when: { op: "and", items: [live] } } });
		expect(p).toMatchObject({ result: true, status: "firing", wouldNotify: true, message: "This rule would notify now.", budget: ALERT_STATEMENT_BUDGET });
		expect(p.statements).toBeLessThanOrEqual(ALERT_STATEMENT_BUDGET);
		expect(p.conditions[0]).toMatchObject({ index: 0, result: true, unit: "count", periods: { current: { from: "2026-03-12", to: "2026-03-12" } } });
		const a = await call<AlertView>("alerts/save", { rule: rule() });
		const q = await call<AlertPreviewAnswer>("alerts/preview", { id: a.id }, EDITOR);
		expect(q.conditions).toHaveLength(1);
		expect(q.conditions[0]?.periods.baseline).toEqual({ from: "2026-03-11", to: "2026-03-11" });
		// Under the count floor: not enough data, and why.
		expect(q).toMatchObject({ result: null, status: "no_data", wouldNotify: false });
		expect(q.message).toMatch(/^Not enough data/);
		expect(await fails("alerts/preview", { rule: { name: "x", when: { op: "and", items: [] } } })).toBe("invalid_alert");
		expect(await fails("alerts/preview", { id: a.id, rule: rule() })).not.toBe(null);
	});

	it("send-test goes to the caller only, needs a user and a provider, once a minute", async () => {
		const a = await call<AlertView>("alerts/save", { rule: rule() });
		expect(await call("alerts/send-test", { id: a.id, to: "someone@example.com" })).toEqual({ sent: true, to: "owner@example.com" });
		expect(sent.map((m) => m.to)).toEqual(["owner@example.com"]);
		expect(sent[0]?.subject).toBe("Test: Example: Traffic drop");
		expect(sent[0]?.text).toContain("This is a test send");
		expect(await fails("alerts/send-test", { id: a.id })).toBe("too_many_requests");
		// The rate limit key holds the site and a time, no address.
		expect([...kv.data.keys()]).toEqual(["alerts:test:default"]);
		expect([...kv.data.values()].join(" ")).not.toContain("@");
		clock += 61;
		expect(await call("alerts/send-test", { rule: rule({ name: "Draft", recipients: [] }) })).toMatchObject({ sent: true });
		expect(sent[1]?.subject).toBe("Test: Example: Draft");
		clock += 61;
		const noUser = await routes["alerts/send-test"].handler({ input: { id: a.id }, storage, kv, email: provider } as AlertsCtx).then(() => null, (e: { code?: string }) => e.code);
		expect(noUser).toBe("no_user");
		const noProvider = await routes["alerts/send-test"].handler({ input: { id: a.id }, storage, user: ADMIN, kv } as AlertsCtx).then(() => null, (e: { code?: string }) => e.code);
		expect(noProvider).toBe("no_provider");
		expect(await fails("alerts/send-test", { id: a.id, site: "shop" })).toBe("remote_site_not_alertable");
		expect(sent).toHaveLength(2);
	});

	it("a client site's test email carries the client site's name", async () => {
		const b = await call<AlertView>("alerts/save", { rule: rule({ name: "Blog", when: { op: "and", items: [live] } }), site: "blog" });
		await call("alerts/send-test", { id: b.id, site: "blog" });
		expect(sent[0]?.subject).toBe("Test: The Blog: Blog");
		expect(sent[0]?.text).toContain("The Blog");
	});

	it("status reports the provider, the counts and the due hour", async () => {
		await call("alerts/save", { rule: rule() });
		await call("alerts/save", { rule: rule({ enabled: false }) });
		expect(await call("alerts/status", {})).toEqual({ provider: true, rules: 2, enabled: 1, firing: 0, limit: MAX_ALERTS_PER_SITE, dueHour: 7 });
		const off = await routes["alerts/status"].handler({ input: {}, storage, kv } as AlertsCtx);
		expect(off).toMatchObject({ provider: false, message: "No email provider is configured. Install and activate an email provider plugin, then select it in Settings > Email." });
		expect(await call("alerts/status", { site: "shop" })).toMatchObject({ rules: 0, remote: true });
	});
});
