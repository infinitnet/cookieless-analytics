/** The `alerts` cron tick: one site per tick, the statement budget, the lock, the send order, the digest, retries, no provider, remote sites; and real reads. */
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { alertDeps, type AlertTickCtx, dueRules, figuresOf, nextCheck, previewRule, runAlertTick, type SignalReader } from "../src/alerts/run.js";
import { ALERT_DUE_HOUR, ALERT_MAX_EMAILS_PER_TICK, ALERT_STATEMENT_BUDGET, ALERT_TICK_OVERHEAD, type AlertRule, type Condition, checkStatements, type Group, MAX_ALERTS_PER_INSTALL, MAX_ALERTS_PER_SITE, parseAlertInput, readAlert, ruleStatements } from "../src/alerts/schema.js";
import { zonedToEpoch } from "../src/core/time.js";
import type { Db } from "../src/db/adapter.js";
import { clearReportCache } from "../src/query/reports/index.js";
import type { Settings } from "../src/settings.js";
import { alertsColl, memColl, T0 } from "./agent.helpers.js";
import { seed, seedSearch } from "./fixtures/seed.js";
import { STORAGE } from "../src/index.js";
import { hostColl, MemoryKv, schemaDb } from "./helpers.js";

const NOW = zonedToEpoch("2026-12-03", 7, "UTC") + 40 * 60;
const drop = (): Condition => ({ signal: { report: "overview", metric: "sessions" }, window: 7, baseline: "previous", test: { of: "change_pct", cmp: "lt", value: -30 } });
const value = (): Condition => ({ signal: { report: "overview", metric: "sessions" }, window: 1, baseline: "none", test: { of: "value", cmp: "lt", value: 1 } });
let n = 0;
const ruleRec = (over: Partial<AlertRule> = {}): AlertRule =>
	readAlert({
		id: `rule${String(++n).padStart(8, "0")}`,
		site: "default",
		v: 1,
		name: `Rule ${n}`,
		enabled: true,
		when: { op: "and", items: [drop()] },
		cooldownDays: 0,
		notifyRecovery: false,
		recipients: ["ops@example.com"],
		created: 1,
		updated: 1,
		next: NOW - 3600 + n,
		...over,
	});

/** A database that counts statements; every report read costs `perRead` statements. */
function fakeDb() {
	let statements = 0;
	const db: Db = { dialect: "sqlite", all: async () => (statements++, []), run: async () => (statements++, { changes: 0 }) as never, batch: async (s) => void (statements += s.length) };
	return { db, used: () => statements };
}

/** A reader whose reports answer `sessions` per window: the current window `cur`, any earlier window `prev`. */
function fakeEnv(opts: { cur?: number; prev?: number; perRead?: number } = {}) {
	const base = fakeDb();
	const reads: string[] = [];
	const reader = async (site: string, db: Db, _now: number, take: (n: number) => void): Promise<SignalReader> => ({
		async dispatch(body) {
			for (let i = 0; i < (opts.perRead ?? 4); i++) await db.all("SELECT 1", []);
			reads.push(`${site}:${body.report}:${body.query.from}`);
			const current = body.query.to === "2026-12-02";
			return { data: { totals: { sessions: current ? (opts.cur ?? 10) : (opts.prev ?? 100) }, series: [] }, notices: [] } as never;
		},
		lastFinal: async () => "2026-11-30",
		annotations: async () => (take(1), [{ day: "2026-11-28", text: "Theme release" }]),
		goalName: async () => undefined,
		funnelName: async () => undefined,
		segmentName: async () => undefined,
	});
	return { reads, base, env: { tz: "UTC", minMeasured: 30, db: async () => base.db, reader } };
}

function tickCtx(alerts: AlertTickCtx["alerts"], over: Partial<AlertTickCtx> & { env?: ReturnType<typeof fakeEnv> } = {}) {
	const f = over.env ?? fakeEnv();
	const sent: Array<{ to: string; subject: string; text: string; html?: string }> = [];
	const kv = new MemoryKv();
	const ctx: AlertTickCtx = {
		...f.env,
		now: NOW,
		kv,
		alerts,
		email: { send: async (m) => void sent.push(m) },
		reportUrl: () => "https://example.org/_emdash/admin/plugins/cookieless-analytics/",
		alertsUrl: () => "https://example.org/_emdash/admin/plugins/cookieless-analytics/alerts",
		siteName: async () => "Example",
		...over,
	};
	return { ctx, sent, kv, f };
}
const stored = (alerts: ReturnType<typeof memColl>, id: string) => readAlert(alerts.items.get(id));

beforeEach(() => {
	n = 0;
	clearReportCache();
});

describe("alerts tick", () => {
	it("checks one site per tick, oldest due first, and advances next to the due hour", async () => {
		const a = ruleRec({ next: NOW - 100 });
		const b = ruleRec({ site: "blog", next: NOW - 200 });
		const c = ruleRec({ next: NOW - 50 });
		const later = ruleRec({ next: NOW + 100 });
		const alerts = alertsColl(Object.fromEntries([a, b, c, later].map((r) => [r.id, r])));
		const { ctx } = tickCtx(alerts);
		const res = await runAlertTick(ctx);
		expect(res.site).toBe("blog");
		expect(res.checked).toEqual([b.id]);
		expect(stored(alerts, b.id).next).toBe(nextCheck("UTC", NOW));
		expect(nextCheck("UTC", NOW)).toBe(zonedToEpoch("2026-12-04", ALERT_DUE_HOUR, "UTC"));
		const second = await runAlertTick(ctx);
		expect(second.site).toBe("default");
		expect(second.checked).toEqual([a.id, c.id]);
		expect(stored(alerts, later.id).state).toBeUndefined();
		expect((await runAlertTick(ctx)).skipped).toBe("nothing_due");
	});

	it("never exceeds the statement budget: a rule that does not fit waits, its next unchanged", async () => {
		const rules = Array.from({ length: 6 }, () => ruleRec({ when: { op: "and", items: [drop(), drop()] } }));
		const alerts = alertsColl(Object.fromEntries(rules.map((r) => [r.id, r])));
		const { ctx, f } = tickCtx(alerts);
		const res = await runAlertTick(ctx);
		expect(res.statements).toBeLessThanOrEqual(ALERT_STATEMENT_BUDGET);
		expect(f.base.used()).toBeLessThanOrEqual(ALERT_STATEMENT_BUDGET);
		expect(res.checked.length).toBeGreaterThan(0);
		expect(res.waiting.length).toBeGreaterThan(0);
		expect(res.checked.length + res.waiting.length).toBe(6);
		for (const id of res.waiting) expect(stored(alerts, id).next).toBe(rules.find((r) => r.id === id)?.next);
		// The next tick goes on with the waiting ones.
		const again = await runAlertTick(ctx);
		expect(again.checked[0]).toBe(res.waiting[0]);
	});

	it("a rule whose reads overrun the budget alone is noted and moved on, never stuck", async () => {
		const r = ruleRec({ when: { op: "and", items: [drop()] } });
		const alerts = alertsColl({ [r.id]: r });
		const { ctx } = tickCtx(alerts, { env: fakeEnv({ perRead: 30 }) });
		const res = await runAlertTick(ctx);
		expect(res.checked).toEqual([r.id]);
		expect(stored(alerts, r.id).state?.error).toBe("This rule needs more queries than one check allows.");
		expect(stored(alerts, r.id).next).toBe(nextCheck("UTC", NOW));
	});

	it("skips the site while another isolate holds its lock", async () => {
		const r = ruleRec();
		const alerts = alertsColl({ [r.id]: r });
		const { ctx, kv, sent } = tickCtx(alerts);
		await kv.set("alerts:lock", { until: NOW + 100 });
		expect(await runAlertTick(ctx)).toMatchObject({ skipped: "locked", checked: [] });
		expect(sent).toEqual([]);
		// A stale lock is cleared.
		await kv.set("alerts:lock", { until: NOW - 1 });
		expect((await runAlertTick(ctx)).checked).toEqual([r.id]);
		expect(await kv.get("alerts:lock")).toBeNull();
	});

	it("advances next before sending, and sends one message per recipient listing every fired rule", async () => {
		const a = ruleRec({ name: "Traffic drop", recipients: ["ops@example.com", "boss@example.com"] });
		const b = ruleRec({ name: "Stopped", when: { op: "and", items: [{ ...value(), test: { of: "value", cmp: "lt", value: 50 } }] }, recipients: ["ops@example.com"] });
		const alerts = alertsColl({ [a.id]: a, [b.id]: b });
		const seenNext: Array<number | undefined> = [];
		const sent: Array<{ to: string; subject: string; text: string }> = [];
		const { ctx } = tickCtx(alerts, {
			email: {
				send: async (m) => {
					seenNext.push(stored(alerts, a.id).next, stored(alerts, b.id).next);
					sent.push(m);
				},
			},
		});
		const res = await runAlertTick(ctx);
		expect(res).toMatchObject({ notices: 2, sent: 2, failed: [] });
		expect(seenNext.every((x) => x !== undefined && x > NOW)).toBe(true);
		expect(sent.map((m) => m.to).sort()).toEqual(["boss@example.com", "ops@example.com"]);
		const ops = sent.find((m) => m.to === "ops@example.com");
		expect(ops?.subject).toBe("Example: 2 alerts");
		expect(ops?.text).toContain("TRAFFIC DROP");
		expect(ops?.text).toContain("STOPPED");
		expect(ops?.text).toContain("Theme release");
		expect(sent.find((m) => m.to === "boss@example.com")?.subject).toBe("Example: Traffic drop");
		expect(stored(alerts, a.id).state).toMatchObject({ status: "firing", notified: NOW, since: NOW });
		// While it stays firing, the next day sends nothing (cooldown 0).
		const next = tickCtx(alerts, { now: NOW + 86_400, email: { send: async (m) => void sent.push(m) } });
		await runAlertTick(next.ctx);
		expect(sent).toHaveLength(2);
	});

	it("retries failed addresses on the next ticks, twice, then waits for the next notice", async () => {
		const r = ruleRec({ recipients: ["ok@example.com", "bad@example.com"] });
		const alerts = alertsColl({ [r.id]: r });
		const sent: string[] = [];
		const email = { send: async (m: { to: string }) => (m.to === "bad@example.com" ? Promise.reject(new Error("mailbox unavailable")) : void sent.push(m.to)) };
		const t1 = await runAlertTick(tickCtx(alerts, { email }).ctx);
		expect(t1).toMatchObject({ sent: 1, failed: ["bad@example.com"] });
		expect(stored(alerts, r.id).state).toMatchObject({ pending: ["bad@example.com"], retries: 1, error: "mailbox unavailable" });
		expect(stored(alerts, r.id).next).toBe(NOW + 60);
		// Next tick: only the pending address, still failing.
		const t2 = await runAlertTick(tickCtx(alerts, { now: NOW + 3600, email }).ctx);
		expect(t2.failed).toEqual(["bad@example.com"]);
		expect(sent).toEqual(["ok@example.com"]);
		expect(stored(alerts, r.id).state).toMatchObject({ pending: ["bad@example.com"], retries: 2 });
		const t3 = await runAlertTick(tickCtx(alerts, { now: NOW + 7200, email }).ctx);
		expect(t3.failed).toEqual(["bad@example.com"]);
		expect(stored(alerts, r.id).state?.pending).toBeUndefined();
		expect(stored(alerts, r.id).next).toBe(nextCheck("UTC", NOW + 7200));
		// A retry that succeeds clears the pending list.
		const r2 = ruleRec({ recipients: ["bad@example.com"] });
		const alerts2 = alertsColl({ [r2.id]: r2 });
		await runAlertTick(tickCtx(alerts2, { email }).ctx);
		const ok = { send: async (m: { to: string }) => void sent.push(m.to) };
		const t4 = await runAlertTick(tickCtx(alerts2, { now: NOW + 3600, email: ok }).ctx);
		expect(t4.sent).toBe(1);
		expect(stored(alerts2, r2.id).state?.pending).toBeUndefined();
	});

	it("without a provider checks and stores the status, sends nothing and records no notice", async () => {
		const r = ruleRec();
		const alerts = alertsColl({ [r.id]: r });
		const { ctx } = tickCtx(alerts, { email: undefined });
		const res = await runAlertTick(ctx);
		expect(res).toMatchObject({ checked: [r.id], notices: 0, sent: 0 });
		expect(stored(alerts, r.id).state).toMatchObject({ status: "firing", since: NOW });
		expect(stored(alerts, r.id).state?.notified).toBeUndefined();
	});

	it("refuses the rules of a remote site: noted and taken off the due list", async () => {
		const r = ruleRec({ site: "shop" });
		const alerts = alertsColl({ [r.id]: r });
		const { ctx, sent, f } = tickCtx(alerts, { isRemote: (s) => s === "shop" });
		await runAlertTick(ctx);
		expect(stored(alerts, r.id).next).toBeUndefined();
		expect(stored(alerts, r.id).state?.error).toContain("remote site");
		expect(f.reads).toEqual([]);
		expect(sent).toEqual([]);
	});

	it("a paused rule leaves the due list", async () => {
		const r = ruleRec({ enabled: false });
		const alerts = alertsColl({ [r.id]: r });
		await runAlertTick(tickCtx(alerts).ctx);
		expect(stored(alerts, r.id).next).toBeUndefined();
	});
});

/** A collection and a key store that count every call, as the host's database queries. */
function countedColl(seed: Record<string, unknown>) {
	const inner = alertsColl(seed);
	let ops = 0;
	return {
		items: inner.items,
		ops: () => ops,
		query: (o?: Parameters<typeof inner.query>[0]) => (ops++, inner.query(o)),
		get: (id: string) => (ops++, inner.get(id)),
		put: (id: string, d: unknown) => (ops++, inner.put(id, d)),
		updateIf: (id: string, a: Parameters<typeof inner.updateIf>[1]) => (ops++, inner.updateIf(id, a)),
		delete: (id: string) => (ops++, inner.delete(id)),
	};
}
class CountedKv extends MemoryKv {
	ops = 0;
	override async get<T>(key: string) {
		this.ops++;
		return super.get<T>(key);
	}
	override async set(key: string, value: unknown) {
		this.ops++;
		return super.set(key, value);
	}
	override async delete(key: string) {
		this.ops++;
		return super.delete(key);
	}
	override async compareAndSet(key: string, expected: string | null, value: unknown) {
		this.ops++;
		return super.compareAndSet(key, expected, value);
	}
}

describe("alerts tick: budget, concurrent edits, send cap", () => {
	const failing = { send: async () => Promise.reject(new Error("provider down")) };

	for (const count of [6, 10])
		it(`the real calls of a tick stay within the budget while every send fails (${count} firing rules)`, async () => {
			const rules = Array.from({ length: count }, () => ruleRec({ when: { op: "and", items: [value()] } }));
			const alerts = countedColl(Object.fromEntries(rules.map((r) => [r.id, r])));
			const f = fakeEnv({ cur: 0 });
			let storageReads = 0;
			const reader: typeof f.env.reader = async (site, db, now, take) => ({ ...(await f.env.reader(site, db, now, take)), annotations: async () => (take(1), storageReads++, []) });
			const kv = new CountedKv();
			const res = await runAlertTick({ ...tickCtx(alerts, { env: f }).ctx, reader, kv, alerts, email: failing });
			const real = f.base.used() + alerts.ops() + kv.ops + storageReads;
			expect(res.failed.length).toBeGreaterThan(0);
			expect(real).toBeLessThanOrEqual(ALERT_STATEMENT_BUDGET);
			expect(res.statements).toBeGreaterThanOrEqual(real);
			// The retry state of every notified rule was written, and the lock is gone.
			for (const id of res.checked) expect(stored(alerts as never, id).state).toMatchObject({ pending: ["ops@example.com"], retries: 1 });
			expect(await kv.get("alerts:lock")).toBeNull();
		});

	it("a stale lock's delete is charged too", async () => {
		const r = ruleRec({ when: { op: "and", items: [value()] } });
		const alerts = countedColl({ [r.id]: r });
		const kv = new CountedKv();
		await kv.set("alerts:lock", { until: NOW - 1 });
		kv.ops = 0;
		const f = fakeEnv({ cur: 0 });
		const res = await runAlertTick({ ...tickCtx(alerts, { env: f }).ctx, kv, alerts, email: failing });
		expect(res.statements).toBeGreaterThanOrEqual(f.base.used() + alerts.ops() + kv.ops);
	});

	it("a rule deleted while the tick reads is never written back and notifies nobody", async () => {
		const a = ruleRec({ when: { op: "and", items: [value()] } });
		const b = ruleRec({ when: { op: "and", items: [value()] }, recipients: ["removed@example.com"] });
		const alerts = alertsColl({ [a.id]: a, [b.id]: b });
		const f = fakeEnv({ cur: 0 });
		let once = true;
		const reader: typeof f.env.reader = async (site, db, now, take) => {
			const r = await f.env.reader(site, db, now, take);
			return {
				...r,
				async dispatch(body) {
					if (once) {
						once = false;
						alerts.items.delete(b.id);
					}
					return r.dispatch(body);
				},
			};
		};
		const { ctx, sent } = tickCtx(alerts, { env: f });
		const res = await runAlertTick({ ...ctx, reader });
		expect(alerts.items.has(b.id)).toBe(false);
		expect(res.checked).toEqual([a.id]);
		expect(sent.map((m) => m.to)).toEqual(["ops@example.com"]);
	});

	it("a rule paused or edited while the tick reads keeps what the admin saved", async () => {
		const paused = ruleRec({ when: { op: "and", items: [value()] }, recipients: ["paused@example.com"] });
		const edited = ruleRec({ when: { op: "and", items: [value()] }, recipients: ["old@example.com"] });
		const alerts = alertsColl({ [paused.id]: paused, [edited.id]: edited });
		const f = fakeEnv({ cur: 0 });
		let once = true;
		const reader: typeof f.env.reader = async (site, db, now, take) => {
			const r = await f.env.reader(site, db, now, take);
			return {
				...r,
				async dispatch(body) {
					if (once) {
						once = false;
						// The admin pauses one rule and changes the recipients and name of the other (same conditions, same next).
						const { next: _n, ...rest } = paused;
						alerts.items.set(paused.id, { ...rest, enabled: false, updated: NOW });
						alerts.items.set(edited.id, { ...edited, name: "Renamed", recipients: ["new@example.com"], updated: NOW });
					}
					return r.dispatch(body);
				},
			};
		};
		const { ctx, sent } = tickCtx(alerts, { env: f });
		await runAlertTick({ ...ctx, reader });
		expect(stored(alerts, paused.id)).toMatchObject({ enabled: false });
		expect(stored(alerts, paused.id).next).toBeUndefined();
		expect(stored(alerts, paused.id).state).toBeUndefined();
		// The edit is kept; only the status and the next check are written onto it, and the current recipients get the notice.
		expect(stored(alerts, edited.id)).toMatchObject({ name: "Renamed", recipients: ["new@example.com"], state: { status: "firing" } });
		expect(sent.map((m) => m.to)).toEqual(["new@example.com"]);
		expect(sent[0]?.subject).toBe("Example: Renamed");
	});

	it("a retry never mails a recipient removed since the failed send", async () => {
		const r = ruleRec({ when: { op: "and", items: [value()] }, recipients: ["keep@example.com", "gone@example.com"] });
		const alerts = alertsColl({ [r.id]: r });
		await runAlertTick(tickCtx(alerts, { env: fakeEnv({ cur: 0 }), email: failing }).ctx);
		expect(stored(alerts, r.id).state?.pending).toEqual(["keep@example.com", "gone@example.com"]);
		alerts.items.set(r.id, { ...stored(alerts, r.id), recipients: ["keep@example.com"] });
		const { ctx, sent } = tickCtx(alerts, { env: fakeEnv({ cur: 0 }), now: NOW + 3600 });
		await runAlertTick(ctx);
		expect(sent.map((m) => m.to)).toEqual(["keep@example.com"]);
		expect(stored(alerts, r.id).state?.pending).toBeUndefined();
	});

	it(`sends at most ${ALERT_MAX_EMAILS_PER_TICK} messages per tick; the other recipients get theirs on the next tick without using a retry`, async () => {
		const a = ruleRec({ when: { op: "and", items: [value()] }, recipients: ["a1@example.com", "a2@example.com", "a3@example.com", "a4@example.com"] });
		const b = ruleRec({ when: { op: "and", items: [value()] }, recipients: ["b1@example.com", "b2@example.com", "b3@example.com", "a1@example.com"] });
		const alerts = alertsColl({ [a.id]: a, [b.id]: b });
		const first = tickCtx(alerts, { env: fakeEnv({ cur: 0 }) });
		const t1 = await runAlertTick(first.ctx);
		expect(t1.sent).toBe(ALERT_MAX_EMAILS_PER_TICK);
		expect(new Set(first.sent.map((m) => m.to)).size).toBe(ALERT_MAX_EMAILS_PER_TICK);
		expect(stored(alerts, b.id).state).toMatchObject({ pending: ["b2@example.com", "b3@example.com"], retries: 0 });
		expect(stored(alerts, b.id).next).toBe(NOW + 60);
		expect(stored(alerts, a.id).state?.pending).toBeUndefined();
		const second = tickCtx(alerts, { env: fakeEnv({ cur: 0 }), now: NOW + 3600 });
		const t2 = await runAlertTick(second.ctx);
		expect(second.sent.map((m) => m.to)).toEqual(["b2@example.com", "b3@example.com"]);
		expect(t2.sent).toBe(2);
		expect(stored(alerts, b.id).state?.pending).toBeUndefined();
		// Every address got exactly one message.
		expect([...first.sent, ...second.sent].map((m) => m.to).sort()).toEqual(["a1@example.com", "a2@example.com", "a3@example.com", "a4@example.com", "b1@example.com", "b2@example.com", "b3@example.com"]);
	});

	it("a goal conversion rate rests on the window's sessions: a tiny sample is Not enough data", async () => {
		const goal: Condition = { signal: { report: "goals", metric: "conversion_rate", params: { goal: "g1" } }, window: 7, baseline: "previous", test: { of: "change_abs", cmp: "lt", value: -1 } };
		expect(figuresOf(goal, { rows: [{ key: "g1", conversion_rate: 0.5 }], total_sessions: 2 } as never)).toEqual({ value: 0.5, base: 2 });
		// One conversion of two sessions, then none of three: never a notice.
		const r = ruleRec({ when: { op: "and", items: [goal] } });
		const alerts = alertsColl({ [r.id]: r });
		const f = fakeEnv();
		const reader: typeof f.env.reader = async (site, db, now, take) => ({
			...(await f.env.reader(site, db, now, take)),
			async dispatch(body) {
				const current = body.query.to === "2026-12-02";
				return { data: { rows: [{ key: "g1", conversion_rate: current ? 0 : 0.5 }], total_sessions: current ? 3 : 2 }, notices: [] } as never;
			},
		});
		const { ctx, sent } = tickCtx(alerts, { env: f });
		await runAlertTick({ ...ctx, reader });
		expect(stored(alerts, r.id).state).toMatchObject({ status: "no_data", values: [{ result: null, reason: "below_floor" }] });
		expect(sent).toEqual([]);
	});
});

describe("alerts over real reports", () => {
	let env: Awaited<ReturnType<typeof schemaDb>>;
	let full: Settings;
	beforeAll(async () => {
		env = await schemaDb();
		full = await seed(env, "UTC");
		await seedSearch(env);
	});
	const deps = (profile: Settings["capacityProfile"] = "standard") => {
		const s: Settings = { ...full, capacityProfile: profile };
		return alertDeps({ db: async () => env.db, settings: async () => s }, { input: null, storage: { goals: memColl(), segments: memColl(), funnels: memColl(), annotations: memColl() }, kv: env.kv }, s, "https://example.org", "Example");
	};

	it("reads the seeded sessions of yesterday and judges the value test", async () => {
		const when: Group = { op: "and", items: [{ ...value(), test: { of: "value", cmp: "gt", value: 0 } }] };
		const p = await previewRule(deps(), "default", when, T0 + 8 * 3600);
		expect(p.conditions[0]?.periods.current).toEqual({ from: "2026-03-12", to: "2026-03-12" });
		expect(p.conditions[0]?.value).toBeGreaterThan(0);
		expect(p).toMatchObject({ result: true, status: "firing", wouldNotify: true, message: "This rule would notify now." });
		expect(p.statements).toBeLessThanOrEqual(ALERT_STATEMENT_BUDGET);
	});

	it("a Search window with days that a backfill has not stored has no figure, inside the charged statements", async () => {
		const when: Group = { op: "and", items: [{ signal: { report: "search_overview", metric: "clicks" }, window: 1, baseline: "previous", test: { of: "change_pct", cmp: "lt", value: -30 } }] };
		const preview = async () => {
			clearReportCache();
			const p = await previewRule(deps(), "default", when, T0 + 8 * 3600);
			expect(p.statements).toBeLessThanOrEqual(checkStatements(when));
			return p.conditions[0];
		};
		const whole = await preview();
		expect(whole?.value).not.toBeNull();
		const { from, to } = whole?.periods.baseline as { from: string; to: string };
		await env.db.run("DELETE FROM ca_search_daily WHERE source = 'google' AND day = ?", [from]);
		await env.kv.set("search:backfill:default:google", { from: "2026-01-01", to, cursor: from, done: false, error: null });
		try {
			expect(await preview()).toMatchObject({ value: whole?.value, previous: null, result: null });
		} finally {
			await env.kv.delete("search:backfill:default:google");
		}
	});

	it("reads funnel steps and not found hits as signals", async () => {
		const funnels = memColl({ f1: { site: "default", name: "Pricing", steps: [{ type: "page", match: "is", value: "/" }, { type: "page", match: "is", value: "/pricing" }] } });
		const s = full;
		const d = alertDeps({ db: async () => env.db, settings: async () => s }, { input: null, storage: { goals: memColl(), segments: memColl(), funnels, annotations: memColl() }, kv: env.kv }, s, "https://example.org", "Example");
		const when: Group = {
			op: "and",
			items: [
				{ signal: { report: "funnels", metric: "conversion", params: { funnel: "f1", key: "2" } }, window: 7, baseline: "none", test: { of: "value", cmp: "gt", value: 1 } },
				{ signal: { report: "funnels", metric: "sessions", params: { funnel: "f1", key: "1" } }, window: 7, baseline: "none", test: { of: "value", cmp: "gt", value: 0 } },
				{ signal: { report: "not_found", metric: "hits" }, window: 7, baseline: "none", test: { of: "value", cmp: "gte", value: 1 } },
				{ signal: { report: "not_found", metric: "hits", params: { key: "/missing" } }, window: 7, baseline: "none", test: { of: "value", cmp: "gte", value: 1 } },
			],
		};
		expect(() => parseAlertInput({ name: "Signals", when, recipients: ["a@example.com"] })).not.toThrow();
		const p = await previewRule(d, "default", when, T0 + 8 * 3600);
		const [conv, first, hits, missing] = p.conditions;
		expect(conv?.value).toBeGreaterThan(0);
		expect(conv?.value).toBeLessThanOrEqual(1);
		// Conversion of a step rests on the sessions of step 1.
		expect(conv?.floor).toMatchObject({ base: "sessions", current: first?.value });
		expect(first?.value).toBeGreaterThan(0);
		expect(hits?.value).toBe(3);
		expect(missing?.value).toBe(2);
		expect(p.sentence).toContain("Funnel conversion at step 2 of Pricing");
		expect(p.sentence).toContain("Not found hits for /missing");
		expect(p.statements).toBeLessThanOrEqual(ALERT_STATEMENT_BUDGET);
	});

	// The costliest rule a save accepts: baseline reads of the costliest reports, a Search signal, a value test.
	const COSTLY: Condition[] = [
		{ signal: { report: "satisfaction", metric: "score" }, window: 1, baseline: "previous", test: { of: "change_abs", cmp: "lt", value: -5 } },
		{ signal: { report: "pages", metric: "avg_time", params: { key: "/pricing" } }, window: 1, baseline: "previous", test: { of: "change_pct", cmp: "lt", value: -30 } },
		{ signal: { report: "search_overview", metric: "clicks" }, window: 1, baseline: "previous", test: { of: "change_pct", cmp: "gt", value: -30 } },
	];
	for (const profile of ["small", "standard"] as const)
		it(`a tick with the costliest accepted rule stays inside the budget (${profile})`, async () => {
			let when: Group = { op: "and", items: [...COSTLY] };
			// Fill with value tests while a save accepts it.
			while (ALERT_TICK_OVERHEAD + ruleStatements({ op: "and", items: [...when.items, value()] }) <= ALERT_STATEMENT_BUDGET) when = { op: "and", items: [...when.items, value()] };
			expect(() => parseAlertInput({ name: "Costly", when, recipients: ["a@example.com"] })).not.toThrow();
			const r = ruleRec({ when, next: T0 });
			const alerts = alertsColl({ [r.id]: r });
			const sent: string[] = [];
			clearReportCache();
			const res = await runAlertTick({ ...deps(profile), now: T0 + 8 * 3600, kv: new MemoryKv(), alerts, email: { send: async (m) => void sent.push(m.to) } });
			expect(res.checked).toEqual([r.id]);
			expect(stored(alerts, r.id).state?.error).toBeUndefined();
			expect(res.statements).toBeLessThanOrEqual(ALERT_STATEMENT_BUDGET);
			// The windows hold data (yesterday and the day before), so the reads ran.
			const values = stored(alerts, r.id).state?.values ?? [];
			expect(values.filter((v) => v.value !== null).length).toBeGreaterThanOrEqual(3);
		});

	// Five regex filters on each window: every one reads the distinct values its pattern is matched against.
	const REGEX = [
		{ dim: "page", op: "regex", values: ["^/p"] },
		{ dim: "country", op: "regex", values: ["^D"] },
		{ dim: "device", op: "not_regex", values: ["^x"] },
		{ dim: "browser", op: "regex", values: ["."] },
		{ dim: "source", op: "regex", values: ["."] },
	] as Condition["signal"]["filters"];
	for (const profile of ["small", "standard"] as const)
		it(`a regex filter is charged per window, so an accepted rule with regex filters fits a tick (${profile})`, async () => {
			const filtered = (window: 1 | 7): Condition => ({ signal: { report: "overview", metric: "sessions", filters: REGEX }, window, baseline: "previous", test: { of: "change_pct", cmp: "lt", value: -30 } });
			// The estimate counts 1 per regex filter and window: 2 windows times 5 filters on top of the plain condition.
			const plain: Group = { op: "and", items: [{ ...filtered(7), signal: { report: "overview", metric: "sessions" } }] };
			expect(checkStatements({ op: "and", items: [filtered(7)] }) - checkStatements(plain)).toBe(10);
			// Three such conditions are over the budget, and the refusal names the regex filters.
			expect(() => parseAlertInput({ name: "Regex", when: { op: "or", items: [filtered(1), filtered(7), filtered(7)] }, recipients: ["a@example.com"] })).toThrow(/fewer regex filters/);
			let when: Group = { op: "and", items: [filtered(7)] };
			while (ALERT_TICK_OVERHEAD + ruleStatements({ op: "and", items: [...when.items, value()] }) <= ALERT_STATEMENT_BUDGET) when = { op: "and", items: [...when.items, value()] };
			expect(() => parseAlertInput({ name: "Regex", when, recipients: ["a@example.com"] })).not.toThrow();
			const r = ruleRec({ when, next: T0 });
			const alerts = alertsColl({ [r.id]: r });
			clearReportCache();
			const res = await runAlertTick({ ...deps(profile), now: T0 + 8 * 3600, kv: new MemoryKv(), alerts, email: { send: async () => {} } });
			expect(res.checked).toEqual([r.id]);
			expect(stored(alerts, r.id).state?.error).toBeUndefined();
			expect(res.statements).toBeLessThanOrEqual(ALERT_STATEMENT_BUDGET);
			// The same rule previews inside the budget too.
			clearReportCache();
			const p = await previewRule(deps(profile), "default", when, T0 + 8 * 3600);
			expect(p.statements).toBeLessThanOrEqual(checkStatements(when));
		});
});

describe("alerts tick on the host's storage, without an index", () => {
	it("reads every rule of a full install with one statement and checks the site due longest", async () => {
		expect(STORAGE.alerts.indexes).toEqual([]);
		const h = hostColl("alerts", [...STORAGE.alerts.indexes]);
		// Ten sites at the per site limit fill the install; the site stored seventh is due longest.
		const rules: AlertRule[] = [];
		for (let s = 0; s < MAX_ALERTS_PER_INSTALL / MAX_ALERTS_PER_SITE; s++)
			for (let i = 0; i < MAX_ALERTS_PER_SITE; i++) rules.push(ruleRec({ site: `site${s}`, when: { op: "and", items: [value()] }, next: s === 6 ? NOW - 5000 + (MAX_ALERTS_PER_SITE - i) : NOW - 1000 + i }));
		for (const r of rules) await h.coll.put(r.id, r);
		expect(rules).toHaveLength(MAX_ALERTS_PER_INSTALL);
		// The host refuses the indexed due query of a collection that declares none.
		await expect(h.coll.query({ where: { next: { lte: NOW } }, orderBy: { next: "asc" } })).rejects.toThrow();
		h.reset();
		const { ctx } = tickCtx(h.coll as never);
		const res = await runAlertTick(ctx);
		expect(res.site).toBe("site6");
		const site6 = rules.filter((r) => r.site === "site6").sort((a, b) => (a.next ?? 0) - (b.next ?? 0));
		// Longest due first: the order of `next`, not the order the host stored them in.
		expect([...res.checked, ...res.waiting]).toEqual(site6.map((r) => r.id));
		expect(res.checked.length).toBeGreaterThan(0);
		expect(res.statements).toBeLessThanOrEqual(ALERT_STATEMENT_BUDGET);
		// One read of the whole collection, then one guarded write per checked rule.
		expect(h.statements()).toBe(1 + res.checked.length);
		for (const id of res.checked) expect(readAlert(await h.coll.get(id)).next).toBe(nextCheck("UTC", NOW));
		for (const id of res.waiting) expect(readAlert(await h.coll.get(id)).next).toBe(site6.find((r) => r.id === id)?.next);
	});

	it("keeps due rules only, longest due first, ties by id", () => {
		const rec = (id: string, next?: unknown) => ({ id, data: { next } });
		expect(dueRules([rec("b", NOW - 10), rec("a", NOW - 10), rec("c", NOW + 1), rec("d"), rec("e", "1"), rec("f", NOW - 20), rec("g", NOW)], NOW).map((x) => x.id)).toEqual(["f", "a", "b", "g"]);
	});
});
