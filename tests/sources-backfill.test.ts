/** Search backfill per site: start, validation, progress, crash resume, cancel. */
import { beforeEach, describe, expect, it } from "vitest";
import { backfillStatus, cancelBackfill, searchHoles, startBackfill } from "../src/sources/backfill.js";
import { clearTokenCache } from "../src/sources/gsc-auth.js";
import { backfillKey, type BackfillState, runSearchTick, stateKey, type SyncCtx } from "../src/sources/sync.js";
import { fakeGoogle, googleSettings } from "./gsc.helpers.js";
import { MemoryKv, schemaDb } from "./helpers.js";

const T0 = 1_773_360_000_000; // 2026-03-13T00:00:00Z
const TODAY = "2026-03-13";

describe("search backfill", () => {
	beforeEach(() => clearTokenCache());

	it("validates the range", async () => {
		const kv = new MemoryKv();
		await expect(startBackfill(kv, "default", "google", "2026-02-10", "2026-02-01", TODAY)).rejects.toMatchObject({ code: "invalid_range" });
		await expect(startBackfill(kv, "default", "google", "2026-03-01", TODAY, TODAY)).rejects.toMatchObject({ code: "invalid_range" });
		await expect(startBackfill(kv, "default", "google", "2024-01-01", "2024-02-01", TODAY)).rejects.toMatchObject({ code: "invalid_range" });
		expect(await startBackfill(kv, "default", "google", "2026-02-01", "2026-02-10", TODAY)).toMatchObject({ days: 10, completed: 0, done: false, cursor: "2026-02-01" });
		expect(await cancelBackfill(kv, "default", "google")).toEqual({ canceled: true });
		expect(await backfillStatus(kv, "default", "google")).toBeNull();
	});

	it("a cancel keeps the days it left out, until a later backfill loads them", async () => {
		const kv = new MemoryKv();
		await startBackfill(kv, "default", "google", "2026-02-01", "2026-02-10", TODAY);
		expect(await searchHoles(kv, "default")).toEqual([{ source: "google", from: "2026-02-01", to: "2026-02-10" }]);
		await cancelBackfill(kv, "default", "google");
		expect(await searchHoles(kv, "default")).toEqual([{ source: "google", from: "2026-02-01", to: "2026-02-10" }]);
		expect(await cancelBackfill(kv, "default", "google")).toEqual({ canceled: false });
		await startBackfill(kv, "default", "google", "2026-02-05", "2026-02-10", TODAY);
		expect(await backfillStatus(kv, "default", "google")).toMatchObject({ done: false, cursor: "2026-02-05" });
		const finish = async () => {
			const b = (await kv.get<BackfillState>(backfillKey("default", "google"))) as BackfillState;
			await kv.set(backfillKey("default", "google"), { ...b, cursor: "2026-02-11", done: true });
		};
		await finish();
		expect(await searchHoles(kv, "default")).toEqual([{ source: "google", from: "2026-02-01", to: "2026-02-04" }]);
		// Dismissing the finished one keeps what is missing.
		await cancelBackfill(kv, "default", "google");
		expect(await backfillStatus(kv, "default", "google")).toBeNull();
		expect(await searchHoles(kv, "default")).toEqual([{ source: "google", from: "2026-02-01", to: "2026-02-04" }]);
		await startBackfill(kv, "default", "google", "2026-01-20", "2026-02-10", TODAY);
		await finish();
		expect(await searchHoles(kv, "default")).toEqual([]);
		expect(await cancelBackfill(kv, "default", "google")).toEqual({ canceled: true });
		expect(await kv.get(backfillKey("default", "google"))).toBeNull();
	});

	it("a tick leaves a canceled backfill alone", async () => {
		const env = await schemaDb();
		const g = fakeGoogle();
		let calls = 0;
		const ctx: SyncCtx = { http: { fetch: (url, init) => (calls++, g.http.fetch(url, init)) }, kv: env.kv, db: env.db, settings: googleSettings(), clients: [], cron: { schedule: async () => undefined }, now: () => T0 };
		await env.kv.set(stateKey("default", "google"), { lastRun: new Date(T0).toISOString() });
		await startBackfill(env.kv, "default", "google", "2026-01-01", "2026-01-05", TODAY);
		await cancelBackfill(env.kv, "default", "google");
		await runSearchTick(ctx);
		expect(calls).toBe(0);
		expect(env.raw.prepare("SELECT COUNT(*) AS n FROM ca_search_daily").get()).toEqual({ n: 0 });
	});

	it("advances per site inside the tick budget, resumes from its cursor after a crash, and reports progress", async () => {
		const env = await schemaDb();
		const g = fakeGoogle();
		let crash = false;
		let now = T0;
		const ctx: SyncCtx = {
			http: {
				fetch: async (url, init) => {
					if (crash && url.includes("searchAnalytics") && String(init?.body).includes('"device"')) throw new Error("isolate killed");
					return g.http.fetch(url, init);
				},
			},
			kv: env.kv,
			db: env.db,
			settings: googleSettings({ syncSubrequestBudget: 25 }),
			clients: [],
			cron: { schedule: async () => undefined },
			now: () => now,
		};
		// The sync window is done, so the whole budget goes to the backfill.
		await env.kv.set(stateKey("default", "google"), { lastRun: new Date(T0).toISOString() });
		await startBackfill(env.kv, "default", "google", "2026-01-01", "2026-01-20", TODAY);
		// A budget of 25 fits one window of 8 days.
		const first = await runSearchTick(ctx);
		expect(first.used).toBeLessThanOrEqual(25);
		expect(await backfillStatus(env.kv, "default", "google")).toMatchObject({ cursor: "2026-01-09", completed: 8, days: 20, done: false, window: 16 });
		expect(env.raw.prepare("SELECT COUNT(DISTINCT day) AS n, MIN(day) AS a, MAX(day) AS b FROM ca_search_daily").get()).toEqual({ n: 8, a: "2026-01-01", b: "2026-01-08" });

		// A crash in the middle of a window: nothing of it is stored and the cursor stays.
		crash = true;
		now += 60_000;
		await runSearchTick(ctx);
		const b = await env.kv.get<BackfillState>(backfillKey("default", "google"));
		expect(b).toMatchObject({ cursor: "2026-01-09", done: false, error: expect.stringMatching(/^The pull failed \(Error: isolate killed\)/) });
		expect(env.raw.prepare("SELECT COUNT(*) AS n FROM ca_search_daily WHERE day >= '2026-01-09'").get()).toEqual({ n: 0 });

		crash = false;
		now += 60_000;
		await runSearchTick(ctx);
		expect(await backfillStatus(env.kv, "default", "google")).toMatchObject({ completed: 20, done: true, error: null });
		expect(env.raw.prepare("SELECT COUNT(DISTINCT day) AS n, MAX(provisional) AS p FROM ca_search_daily").get()).toEqual({ n: 20, p: 0 });
		// Another site's backfill record is separate.
		expect(await backfillStatus(env.kv, "blog", "google")).toBeNull();
	});
	it("treats the platform request limit as an exhausted tick, not as an error", async () => {
		const env = await schemaDb();
		const g = fakeGoogle();
		let searches = 0;
		const ctx: SyncCtx = {
			http: {
				fetch: async (url, init) => {
					if (url.includes("searchAnalytics") && ++searches === 3) throw new Error("Too many subrequests by single Worker invocation.");
					return g.http.fetch(url, init);
				},
			},
			kv: env.kv,
			db: env.db,
			settings: googleSettings(),
			clients: [],
			cron: { schedule: async () => undefined },
			now: () => T0,
		};
		await env.kv.set(stateKey("default", "google"), { lastRun: new Date(T0).toISOString() });
		await startBackfill(env.kv, "default", "google", "2026-01-01", "2026-01-05", TODAY);
		await runSearchTick(ctx);
		const b = await env.kv.get<BackfillState>(backfillKey("default", "google"));
		expect(b?.error ?? null).toBeNull();
		expect(b?.done).toBe(false);
		const st = await env.kv.get<{ status?: string; lastError?: string | null }>(stateKey("default", "google"));
		expect(st?.lastError ?? null).toBeNull();
	});
	it("treats the D1 queries limit on a stored rows read as an exhausted tick, not as an error", async () => {
		const env = await schemaDb();
		let refuse = true;
		const ctx: SyncCtx = {
			http: fakeGoogle().http,
			kv: env.kv,
			db: {
				...env.db,
				dialect: env.db.dialect,
				run: (sql, p) => env.db.run(sql, p),
				batch: (stmts) => env.db.batch(stmts),
				all: async (sql, p) => {
					if (refuse && /SELECT day, COUNT\(\*\) AS n FROM ca_search_daily/.test(sql)) {
						refuse = false;
						throw new Error("D1_ERROR: Too many API requests by single Worker invocation.");
					}
					return env.db.all(sql, p);
				},
			},
			settings: googleSettings(),
			clients: [],
			cron: { schedule: async () => undefined },
			now: () => T0,
		};
		await env.kv.set(stateKey("default", "google"), { lastRun: new Date(T0).toISOString() });
		await startBackfill(env.kv, "default", "google", "2026-01-01", "2026-01-05", TODAY);
		const r = await runSearchTick(ctx);
		expect(refuse).toBe(false);
		expect(r).toMatchObject({ done: false, continued: true });
		const b = await env.kv.get<BackfillState>(backfillKey("default", "google"));
		expect(b).toMatchObject({ cursor: "2026-01-01", done: false });
		expect(b?.error ?? null).toBeNull();
		expect(b?.retryAt ?? 0).toBe(0);
		const st = await env.kv.get<{ status?: string; lastError?: string | null }>(stateKey("default", "google"));
		expect(st?.lastError ?? null).toBeNull();
		await runSearchTick(ctx);
		expect(await backfillStatus(env.kv, "default", "google")).toMatchObject({ completed: 5, done: true, error: null });
	});
});
