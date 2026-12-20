/**
 * What a Search sync tick really costs on Cloudflare Workers. EmDash's plugin `ctx.http.fetch` resolves the
 * target host over DNS over HTTPS (one A and one AAAA lookup, each a `fetch()` of its own, no cache) before
 * it sends the request, so one provider call is three subrequests. Statements and storage calls count against
 * D1's own queries per invocation. The tick's meters must count both as the platform does, and a tick must stay
 * inside `syncSubrequestBudget` on each.
 */
import { readFileSync } from "node:fs";
import { createHttpAccess } from "emdash";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { KvLike } from "../src/core/crypto.js";
import type { Db } from "../src/db/adapter.js";
import type { ClientSite } from "../src/multisite/registry.js";
import { ALLOWED_HOSTS } from "../src/index.js";
import { normalizeSettings, settingsSchema } from "../src/settings.js";
import { startBackfill } from "../src/sources/backfill.js";
import { BING_API } from "../src/sources/bing.js";
import { clearTokenCache, getAccessToken, TOKEN_URL, tokenCached } from "../src/sources/gsc-auth.js";
import { GSC_GRAINS, queryUrl } from "../src/sources/gsc.js";
import { type BackfillState, backfillKey, FETCH_SUBREQUESTS, makeBudget, runSearchTick, stateKey, type SyncCtx } from "../src/sources/sync.js";
import { BudgetExhausted } from "../src/sources/types.js";
import { addDays } from "../src/core/time.js";
import { googleSettings, HOST_FETCH_SUBREQUESTS, SMALL_SITE, type SyntheticSize, syntheticGoogle } from "./gsc.helpers.js";
import { schemaDb } from "./helpers.js";

const T0 = 1_773_360_000_000; // 2026-03-13T00:00:00Z
const TODAY = "2026-03-13";
const FREE_LIMIT = 50;
const BING_KEY = "FixtureBingApiKeyPlaceholder0001";
const bingFx = (m: string) => JSON.parse(readFileSync(new URL(`./fixtures/bing/${m}.json`, import.meta.url), "utf8")) as unknown;

describe("EmDash plugin HTTP cost on Workers", () => {
	afterEach(() => vi.unstubAllGlobals());

	it("sends two DNS over HTTPS lookups plus the request for every provider call, with no cache between calls", async () => {
		const seen: string[] = [];
		vi.stubGlobal("navigator", { userAgent: "Cloudflare-Workers" });
		vi.stubGlobal("fetch", async (input: string | URL) => {
			const url = new URL(String(input));
			seen.push(url.hostname === "cloudflare-dns.com" ? `dns:${url.searchParams.get("type")}` : url.hostname);
			if (url.hostname !== "cloudflare-dns.com") return new Response("{}", { headers: { "content-type": "application/json" } });
			const aaaa = url.searchParams.get("type") === "AAAA";
			return new Response(JSON.stringify({ Status: 0, Answer: [aaaa ? { type: 28, data: "2001:4860:4860::8888" } : { type: 1, data: "8.8.8.8" }] }), { headers: { "content-type": "application/dns-json" } });
		});
		const http = createHttpAccess("cookieless-analytics", [...ALLOWED_HOSTS]);
		const urls = [TOKEN_URL, queryUrl("sc-domain:example.com"), queryUrl("sc-domain:example.com"), `${BING_API}GetQueryStats?siteUrl=x`];
		for (const url of urls) await http.fetch(url, { method: "GET" });
		expect(seen.filter((s) => s.startsWith("dns:")).sort()).toEqual(Array.from({ length: urls.length }, () => ["dns:A", "dns:AAAA"]).flat().sort());
		expect(seen).toHaveLength(urls.length * HOST_FETCH_SUBREQUESTS);
		expect(FETCH_SUBREQUESTS).toBe(HOST_FETCH_SUBREQUESTS);
	});
});

/** One invocation as the platform counts it: subrequests (a fetch at the host's cost) and D1 queries (statements and storage calls), each refused above `limit`. */
function workersMeter(limit = Number.POSITIVE_INFINITY) {
	const t = { fetches: 0, statements: 0, kv: 0, tokens: 0 };
	const subrequests = () => t.fetches * HOST_FETCH_SUBREQUESTS;
	const queries = () => t.statements + t.kv;
	const hit = (k: "fetches" | "statements" | "kv") => {
		t[k]++;
		if (subrequests() > limit) throw new Error("Too many subrequests by single Worker invocation.");
		if (queries() > limit) throw new Error("Too many API requests by single Worker invocation.");
	};
	return {
		t,
		subrequests,
		queries,
		reset: () => void Object.assign(t, { fetches: 0, statements: 0, kv: 0, tokens: 0 }),
		http: (h: { fetch(url: string, init?: RequestInit): Promise<Response> }) => ({ fetch: async (url: string, init?: RequestInit) => (hit("fetches"), url === TOKEN_URL && t.tokens++, h.fetch(url, init)) }),
		db: (d: Db): Db => ({
			dialect: d.dialect,
			run: async (sql, p) => (hit("statements"), d.run(sql, p)),
			all: async (sql, p) => (hit("statements"), d.all(sql, p)),
			batch: async (stmts) => {
				for (let i = 0; i < stmts.length; i++) hit("statements");
				return d.batch(stmts);
			},
		}),
		kv: (k: KvLike): KvLike => ({
			get: async (key) => (hit("kv"), k.get(key)),
			set: async (key, v) => (hit("kv"), k.set(key, v)),
			delete: async (key) => (hit("kv"), k.delete(key)),
			list: async (p) => (hit("kv"), k.list(p)),
			compareAndSet: async (key, e, v) => (hit("kv"), k.compareAndSet(key, e, v)),
		}),
	};
}

/** Google over synthetic days and Bing over its fixtures behind one `ctx.http`; `bingThrottle` answers that many Bing calls with `ThrottleIP`. */
function providers(o: { bingThrottle?: number; size?: SyntheticSize } = {}) {
	const g = syntheticGoogle(o.size);
	let throttles = o.bingThrottle ?? 0;
	const bingCalls: string[] = [];
	const http = {
		async fetch(url: string, init?: RequestInit) {
			if (!url.startsWith(BING_API)) return g.http.fetch(url, init);
			const method = new URL(url).pathname.split("/").pop() as string;
			bingCalls.push(method);
			if (throttles > 0) {
				throttles--;
				return new Response(JSON.stringify({ ErrorCode: 3, Message: "ERROR!!! ThrottleIP" }), { status: 400, headers: { "content-type": "application/json" } });
			}
			return new Response(JSON.stringify(bingFx(method)), { headers: { "content-type": "application/json" } });
		},
	};
	return { http, g, bingCalls };
}

const withBing = (over: Record<string, unknown> = {}) => googleSettings({ bingEnabled: true, bingApiKey: BING_KEY, bingSiteUrl: "https://www.example.com/", siteTimezone: "UTC", ...over });

async function tickEnv(o: { settings?: ReturnType<typeof googleSettings>; bingThrottle?: number; limit?: number; size?: SyntheticSize } = {}) {
	const env = await schemaDb();
	const p = providers(o);
	const m = workersMeter(o.limit);
	let now = T0;
	const ctx: SyncCtx = { http: m.http(p.http), kv: m.kv(env.kv), db: m.db(env.db), settings: o.settings ?? googleSettings(), clients: [], cron: { schedule: async () => undefined }, now: () => now, sleep: async () => undefined };
	return { env, p, m, ctx, advance: (ms: number) => void (now += ms) };
}

/** Run backfill ticks (a cold isolate each: the token cache is cleared) until done; per tick what the tick reported and what the platform counted. */
async function backfillTicks(e: Awaited<ReturnType<typeof tickEnv>>, from: string, to: string) {
	await e.env.kv.set(stateKey("default", "google"), { lastRun: new Date(T0).toISOString() });
	await startBackfill(e.env.kv, "default", "google", from, to, TODAY);
	const ticks: Array<{ used: number; subrequests: number; queries: number; real: number; fetches: number; tokens: number }> = [];
	for (let i = 0; i < 200; i++) {
		if ((await e.env.kv.get<BackfillState>(backfillKey("default", "google")))?.done) break;
		clearTokenCache();
		e.m.reset();
		e.advance(60_000);
		const r = await runSearchTick(e.ctx);
		ticks.push({ used: r.used, subrequests: r.subrequests, queries: e.m.queries(), real: e.m.subrequests(), fetches: e.m.t.fetches, tokens: e.m.t.tokens });
	}
	return ticks;
}

describe("search sync tick under the Workers limits", () => {
	beforeEach(() => clearTokenCache());

	it("meters a provider call at the host's cost, so the tick's counts equal what the platform counts", async () => {
		const e = await tickEnv();
		const r = await runSearchTick(e.ctx);
		expect(e.m.t.fetches).toBe(GSC_GRAINS.length + 1);
		expect(r.subrequests).toBe(e.m.subrequests());
		expect(r.subrequests).toBe((GSC_GRAINS.length + 1) * HOST_FETCH_SUBREQUESTS);
		expect(r.used).toBe(e.m.queries());
	});

	it("keeps every tick of a 100 day backfill inside the default budget on both limits and finishes under the Free plan's 50", async () => {
		const e = await tickEnv({ limit: FREE_LIMIT });
		const ticks = await backfillTicks(e, "2025-11-22", "2026-03-01");
		expect((await e.env.kv.get<BackfillState>(backfillKey("default", "google")))?.done).toBe(true);
		expect(e.env.raw.prepare("SELECT COUNT(DISTINCT day) AS n FROM ca_search_daily WHERE day <= '2026-03-01'").get()).toEqual({ n: 100 });
		for (const t of ticks) {
			expect(t.subrequests).toBe(t.real);
			expect(t.used).toBe(t.queries);
			expect(t.real).toBeLessThanOrEqual(40);
			expect(t.queries).toBeLessThanOrEqual(40);
		}
		// Two windows of six grains share one token refresh: 13 fetches, 39 subrequests.
		expect(Math.max(...ticks.map((t) => t.fetches))).toBe(2 * GSC_GRAINS.length + 1);
		expect(Math.max(...ticks.map((t) => t.tokens))).toBe(1);
	});

	it("progresses on the small profile, whose rows budget reads cost more statements", async () => {
		const e = await tickEnv({ settings: googleSettings({ capacityProfile: "small" }), limit: FREE_LIMIT });
		const ticks = await backfillTicks(e, "2026-02-20", "2026-03-01");
		expect((await e.env.kv.get<BackfillState>(backfillKey("default", "google")))?.done).toBe(true);
		for (const t of ticks) expect(Math.max(t.real, t.queries)).toBeLessThanOrEqual(40);
	});

	it("refreshes the access token once for windows fetched at once on a cold isolate, and never shares a refresh across invocations", async () => {
		const settings = googleSettings();
		const m = workersMeter();
		// The token endpoint answers only when released, so concurrent refreshes really overlap.
		const waiting: Array<() => void> = [];
		const release = async () => {
			await new Promise((resolve) => setTimeout(resolve, 20));
			for (const go of waiting.splice(0)) go();
		};
		const gated = () => {
			const g = syntheticGoogle().http;
			return m.http({ fetch: async (url: string, init?: RequestInit) => (url === TOKEN_URL && (await new Promise<void>((resolve) => waiting.push(resolve))), g.fetch(url, init)) });
		};
		const http = gated();
		const three = Promise.all([getAccessToken({ http, settings }), getAccessToken({ http, settings }), getAccessToken({ http, settings })]);
		await release();
		expect(new Set(await three).size).toBe(1);
		expect(m.t.tokens).toBe(1);
		expect(await tokenCached(settings, Date.now())).toBe(true);
		clearTokenCache();
		expect(await tokenCached(settings, Date.now())).toBe(false);
		// Two invocations (two `http` objects) refreshing at the same moment each send their own request.
		const both = Promise.all([getAccessToken({ http, settings }), getAccessToken({ http: gated(), settings })]);
		await release();
		await both;
		expect(m.t.tokens).toBe(3);
	});

	it("keeps the window size when a later batch of the tick runs out of subrequests", async () => {
		// Budget 100: the first batch is three 8 day windows (57 subrequests with the token refresh) and the window doubles to 16.
		// The next batch plans two 16 day windows, but their page with query grain pages (3,200 rows a day), so the subrequests run out
		// in the middle: the window did not fit because the tick had spent most of its subrequests, not because it is too big.
		const heavy: Record<string, number> = {};
		for (let d = "2025-12-16"; d <= "2026-01-31"; d = addDays(d, 1)) heavy[d] = 3200;
		const e = await tickEnv({ settings: googleSettings({ syncSubrequestBudget: 100 }), size: { ...SMALL_SITE, heavy } });
		await e.env.kv.set(stateKey("default", "google"), { lastRun: new Date(T0).toISOString() });
		await startBackfill(e.env.kv, "default", "google", "2025-11-22", "2026-03-01", TODAY);
		const r = await runSearchTick(e.ctx);
		expect(r.subrequests).toBeGreaterThan(100 / 2);
		expect(r.subrequests).toBeLessThanOrEqual(100);
		expect(await e.env.kv.get<BackfillState>(backfillKey("default", "google"))).toMatchObject({ cursor: "2025-12-16", window: 16 });
	});

	it("pulls one day per batch at a one day window, so a day whose query grain needs two pages still fits a tick", async () => {
		// 26,000 query rows a day: the query grain takes two pages, so a one day window is 7 calls plus the cold token refresh (24 subrequests).
		// Two such windows at once would need 45 subrequests, more than the default 40, and a one day window cannot shrink further.
		const e = await tickEnv({ size: { ...SMALL_SITE, query: 26_000 } });
		await e.env.kv.set(stateKey("default", "google"), { lastRun: new Date(T0).toISOString() });
		await startBackfill(e.env.kv, "default", "google", "2026-02-20", "2026-03-01", TODAY);
		const bkey = backfillKey("default", "google");
		await e.env.kv.set(bkey, { ...(await e.env.kv.get<BackfillState>(bkey)), window: 1 });
		let cursor = (await e.env.kv.get<BackfillState>(bkey))?.cursor as string;
		for (let i = 0; i < 3; i++) {
			clearTokenCache();
			e.m.reset();
			e.advance(60_000);
			const r = await runSearchTick(e.ctx);
			const bf = await e.env.kv.get<BackfillState>(bkey);
			const next = String(bf?.cursor);
			expect(next > cursor, `tick ${i + 1}: cursor ${next} after ${cursor}`).toBe(true);
			expect(bf?.window).toBe(1);
			expect(r.subrequests).toBeLessThanOrEqual(40);
			cursor = next;
		}
	});

	it("still pulls a Google window at the setting's smallest budget", async () => {
		const min = settingsSchema.syncSubrequestBudget.min;
		expect(min).toBeGreaterThanOrEqual((GSC_GRAINS.length + 1) * FETCH_SUBREQUESTS);
		const e = await tickEnv({ settings: googleSettings({ syncSubrequestBudget: min, capacityProfile: "small" }) });
		const r = await runSearchTick(e.ctx);
		expect(r.calls).toBe(GSC_GRAINS.length);
		expect(r.rows).toBeGreaterThan(0);
		expect(Math.max(r.subrequests, r.used)).toBeLessThanOrEqual(min);
	});

	it("keeps a tick with Google and Bing both due inside the default budget", async () => {
		const e = await tickEnv({ settings: withBing(), limit: FREE_LIMIT });
		const r = await runSearchTick(e.ctx);
		expect([r.subrequests, r.used]).toEqual([e.m.subrequests(), e.m.queries()]);
		expect(r.subrequests).toBe((GSC_GRAINS.length + 1 + 3) * HOST_FETCH_SUBREQUESTS);
		expect(Math.max(e.m.subrequests(), e.m.queries())).toBeLessThanOrEqual(40);
		expect(r.done).toBe(true);
		expect(e.p.bingCalls).toEqual(["GetRankAndTrafficStats", "GetQueryStats", "GetPageStats"]);
	});

	it("starts a Bing pull only with room for all of its calls", async () => {
		// A budget of 27: the Google window takes 21 subrequests, the Bing pull needs 9 and waits for the next tick instead of stopping after two calls.
		const e = await tickEnv({ settings: withBing({ syncSubrequestBudget: 27 }), limit: FREE_LIMIT });
		const r = await runSearchTick(e.ctx);
		expect(r).toMatchObject({ done: false, pairs: ["default:google", "default:bing"] });
		expect(e.p.bingCalls).toEqual([]);
		e.m.reset();
		e.advance(60_000);
		const next = await runSearchTick(e.ctx);
		expect(next.pairs[0]).toBe("default:bing");
		expect(e.p.bingCalls).toEqual(["GetRankAndTrafficStats", "GetQueryStats", "GetPageStats"]);
		expect(Math.max(next.subrequests, next.used)).toBeLessThanOrEqual(27);
	});

	it("starts a Bing pull only with room for its stored days read, comparison, writes and state save on the D1 meter", async () => {
		// Eight client sites with Google not due walk first (two storage reads each), then the local Bing pair. A reference run finds the
		// D1 queries spent when the Bing pull would start; the budget then leaves 4 (one short of the 5 the pull needs after its calls) or 5.
		const clients: ClientSite[] = Array.from({ length: 8 }, (_, i) => ({ id: `c${i}`, label: `c${i}`, key: `c${i}kkkkkkkkkkkkkkkkkk`, hosts: [`c${i}.example.com`], gscProperty: `sc-domain:c${i}.example.com`, bingSiteUrl: "", paused: false, created: 0 }));
		const bingTick = async (budget: number) => {
			const e = await tickEnv({ settings: withBing({ gscProperty: "", syncSubrequestBudget: budget }) });
			e.ctx.clients = clients;
			for (const c of clients) await e.env.kv.set(stateKey(c.id, "google"), { lastRun: new Date(T0).toISOString() });
			await e.env.kv.set("search:cursor", "c0:google");
			let atBing: number | undefined;
			const inner = e.ctx.http;
			e.ctx.http = { fetch: async (url: string, init?: RequestInit) => (url.startsWith(BING_API) && atBing === undefined && (atBing = e.m.queries()), inner.fetch(url, init)) };
			const r = await runSearchTick(e.ctx);
			return { e, r, atBing, state: await e.env.kv.get<{ cursorDay?: string | null }>(stateKey("default", "bing")) };
		};
		const ref = await bingTick(950);
		expect(ref.r.pairs).toEqual([...clients.map((c) => `${c.id}:google`), "default:bing"]);
		expect(ref.e.p.bingCalls).toHaveLength(3);
		const spent = ref.atBing as number;
		expect(spent + 3 + 4).toBeGreaterThanOrEqual(settingsSchema.syncSubrequestBudget.min);
		// `budget.left` is the budget minus the end reserve (3) minus what is spent.
		const short = await bingTick(spent + 3 + 4);
		expect(short.r.pairs.at(-1)).toBe("default:bing");
		expect(short.r.done).toBe(false);
		expect(short.e.p.bingCalls).toEqual([]);
		expect(short.state?.cursorDay).toBe(TODAY);
		const fits = await bingTick(spent + 3 + 5);
		expect(fits.e.p.bingCalls).toHaveLength(3);
	});

	it("starts a Google window only with room for its calls and the token refresh a cold isolate needs", async () => {
		// The local site maps Bing only (3 calls, 9 subrequests); a client site maps Google. A budget of 29 leaves 20 subrequests:
		// a window's 6 calls fit, the cold token refresh on top does not, so the window waits for the next tick instead of stopping halfway.
		const client: ClientSite = { id: "blog", label: "blog", key: "blogkkkkkkkkkkkkkkkk", hosts: ["blog.example.com"], gscProperty: "sc-domain:blog.example.com", bingSiteUrl: "", paused: false, created: 0 };
		const e = await tickEnv({ settings: withBing({ gscProperty: "", syncSubrequestBudget: 29 }), limit: FREE_LIMIT });
		e.ctx.clients = [client];
		const r = await runSearchTick(e.ctx);
		expect(r.pairs).toEqual(["default:bing", "blog:google"]);
		expect(e.p.bingCalls).toHaveLength(3);
		expect(e.p.g.queries()).toHaveLength(0);
		expect(r.subrequests).toBe(3 * HOST_FETCH_SUBREQUESTS);
		e.m.reset();
		e.advance(60_000);
		const next = await runSearchTick(e.ctx);
		expect(next.pairs[0]).toBe("blog:google");
		expect(e.p.g.queries()).toHaveLength(GSC_GRAINS.length);
		expect(next.subrequests).toBe((GSC_GRAINS.length + 1) * HOST_FETCH_SUBREQUESTS);
	});

	it("counts a throttled Bing call and its in-run retry at the host's cost", async () => {
		const e = await tickEnv({ settings: normalizeSettings({ bingEnabled: true, bingApiKey: BING_KEY, bingSiteUrl: "https://www.example.com/", siteOrigin: "https://example.com", siteTimezone: "UTC" }), bingThrottle: 1, limit: FREE_LIMIT });
		const r = await runSearchTick(e.ctx);
		expect(e.p.bingCalls).toEqual(["GetRankAndTrafficStats", "GetRankAndTrafficStats", "GetQueryStats", "GetPageStats"]);
		expect(r.subrequests).toBe(4 * HOST_FETCH_SUBREQUESTS);
		expect(r.used).toBe(e.m.queries());
	});
});

describe("tick budget", () => {
	it("refuses a provider call when fewer subrequests than its host cost are left, whatever the statements left", () => {
		const b = makeBudget(() => 0, 10);
		for (let i = 0; i < 3; i++) b.countFetch();
		expect(b.subrequests).toBe(3 * FETCH_SUBREQUESTS);
		expect(() => b.spend()).toThrow(BudgetExhausted);
		const ok = makeBudget(() => 0, 10);
		for (let i = 0; i < 2; i++) ok.countFetch();
		ok.count(7);
		expect(() => ok.need(1)).toThrow(BudgetExhausted);
		expect(() => ok.spend()).not.toThrow();
		expect(ok.calls).toBe(1);
	});
});
