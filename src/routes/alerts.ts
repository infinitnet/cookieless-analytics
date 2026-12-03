/**
 * Alert rule routes: `alerts/list`, `alerts/status` and `alerts/preview` under `plugins:read`; `alerts/save`,
 * `alerts/delete` and `alerts/send-test` under `plugins:manage`. Every route takes `site` (local or client id);
 * rules of a remote site are refused with the typed `remote_site_not_alertable` (the list and the status answer
 * empty for it). Recipients are returned to Admins only; other roles see their count.
 */
import { PluginRouteError } from "emdash";
import type { KvLike } from "../core/crypto.js";
import { randomId } from "../core/crypto.js";
import type { MailEmail } from "../dashboards/mail.js";
import { bindSite, type SitesColl } from "../multisite/registry.js";
import type { Settings } from "../settings.js";
import { renderAlertEmail } from "../alerts/email.js";
import { type AlertColl, type AlertEvalEnv, type AlertTickCtx, previewRule, testEmailItem } from "../alerts/run.js";
import { BudgetError } from "../dashboards/mail.js";
import {
	ALERT_DUE_HOUR,
	AlertBodies,
	AlertError,
	type AlertPreviewAnswer,
	type AlertRule,
	type AlertsListAnswer,
	type AlertsStatusAnswer,
	type AlertView,
	ALERT_MESSAGES,
	MAX_ALERTS_PER_INSTALL,
	MAX_ALERTS_PER_SITE,
	parseAlertDraft,
	parseAlertInput,
	conditionsOf,
	readAlert,
	ruleSentence,
	type SentenceNames,
} from "../alerts/schema.js";
import { ADMIN_ROLE, NO_PROVIDER_TEXT } from "./dashboards.js";
import { type Coll, loadAll } from "./data.js";

export interface AlertsCtx {
	input: unknown;
	user?: { email: string; role: number } | undefined;
	kv?: KvLike;
	/** Present only with `email:send` and a configured provider. */
	email?: MailEmail | undefined;
	storage: { alerts?: AlertColl & { delete(id: string): Promise<boolean> }; sites?: Pick<SitesColl, "query"> } & Partial<Record<"goals" | "funnels" | "segments" | "annotations", Coll>> & Record<string, unknown>;
}

export interface AlertsEnv {
	settings(): Promise<Pick<Settings, "siteId">>;
	/** Remote satellite ids: their rules are refused. */
	remoteIds?(): readonly string[];
	now?(): number;
	/** What reading and rendering a rule needs (the host's `alertDeps`). */
	deps?(ctx: AlertsCtx): Promise<AlertEvalEnv & Pick<AlertTickCtx, "reportUrl" | "alertsUrl" | "siteName">>;
}

const TEST_SEND_SECONDS = 60;
const REMOTE_TEXT = "Alerts run on the install that stores a site's data. Open the Alerts page on that site's own admin.";

/** A rule for the caller: recipients and pending addresses only for Admins, always their count, and the rule as a sentence with the names of its goals, funnels and segments. */
export function alertView(r: AlertRule, role: number | undefined, names: SentenceNames = {}): AlertView {
	const { recipients, state, ...rest } = r;
	const admin = (role ?? 0) >= ADMIN_ROLE;
	const view: AlertView = { ...rest, recipientCount: recipients.length, sentence: ruleSentence(r, names), ...(admin ? { recipients } : {}) };
	if (state) {
		const { pending, ...s } = state;
		view.state = { ...s, ...(pending?.length ? { pendingCount: pending.length } : {}) };
	}
	return view;
}

/** A kept state whose pending retries name only current recipients: a removed address is never retried. */
function withRecipients(state: AlertRule["state"], recipients: readonly string[]): AlertRule["state"] {
	if (!state?.pending) return state;
	const keep = new Set(recipients.map((a) => a.toLowerCase()));
	const { pending, retries, ...rest } = state;
	const left = pending.filter((a) => keep.has(a.toLowerCase()));
	return left.length ? { ...rest, pending: left, ...(retries !== undefined ? { retries } : {}) } : rest;
}

const typed = (err: unknown): never => {
	if (err instanceof AlertError) throw new PluginRouteError(err.code, err.message, 400);
	throw err;
};

/** A preview or a test send whose reads ran past the budget: the typed code of a save over the budget. */
const overBudget = (err: unknown): never => {
	if (err instanceof BudgetError) throw new PluginRouteError("alert_over_budget", ALERT_MESSAGES.budgetRun, 400);
	throw err;
};

/** Names of the site's goals, funnels and segments the rules refer to; one listing per collection a rule needs. */
export async function sentenceNames(storage: AlertsCtx["storage"], site: string, rules: readonly AlertRule[]): Promise<SentenceNames> {
	const used = { goals: new Set<string>(), funnels: new Set<string>(), segments: new Set<string>() };
	for (const r of rules)
		for (const c of conditionsOf(r.when)) {
			if (c.signal.params?.goal) used.goals.add(c.signal.params.goal);
			if (c.signal.params?.funnel) used.funnels.add(c.signal.params.funnel);
			if (c.signal.segment) used.segments.add(c.signal.segment);
		}
	const load = async (name: "goals" | "funnels" | "segments") => {
		const out = new Map<string, string>();
		if (!used[name].size) return out;
		for (const it of await loadAll(storage[name], { site }).catch(() => [])) {
			const d = it.data as { site?: unknown; name?: unknown } | null;
			if (used[name].has(it.id) && d?.site === site && typeof d.name === "string") out.set(it.id, d.name);
		}
		return out;
	};
	return { goals: await load("goals"), funnels: await load("funnels"), segments: await load("segments") };
}

/**
 * Every record of the install: the collection declares no index, so the list is read whole (one page at most
 * `MAX_ALERTS_PER_INSTALL` rules) and filtered by site in memory.
 */
async function allRecords(coll: AlertColl | undefined): Promise<Array<{ id: string; data: unknown }>> {
	return loadAll(coll, {});
}

/** The site's readable rules, oldest first, out of the install's records. */
function rulesOf(records: ReadonlyArray<{ id: string; data: unknown }>, site: string): AlertRule[] {
	const out: AlertRule[] = [];
	for (const it of records) {
		if ((it.data as { site?: unknown } | null)?.site !== site) continue;
		try {
			const r = readAlert(it.data);
			if (r.id === it.id) out.push(r);
		} catch {}
	}
	return out.sort((a, b) => a.created - b.created || (a.id < b.id ? -1 : 1));
}

/** The site's readable rules, oldest first. */
export async function listAlerts(coll: AlertColl | undefined, site: string): Promise<AlertRule[]> {
	return rulesOf(await allRecords(coll), site);
}

export function alertRoutes(env: AlertsEnv) {
	const now = () => env.now?.() ?? Math.floor(Date.now() / 1000);

	/** Local or client site; a remote id is flagged, anything else is a typed 400. */
	async function site(ctx: AlertsCtx, requested: string | undefined): Promise<{ id: string; remote: boolean }> {
		const s = await env.settings();
		if (requested && requested !== s.siteId && env.remoteIds?.().includes(requested)) return { id: requested, remote: true };
		return { id: (await bindSite(requested, s.siteId, ctx.storage.sites)).id, remote: false };
	}
	async function localSite(ctx: AlertsCtx, requested: string | undefined): Promise<string> {
		const s = await site(ctx, requested);
		if (s.remote) throw new PluginRouteError("remote_site_not_alertable", REMOTE_TEXT, 400);
		return s.id;
	}
	const coll = (ctx: AlertsCtx) => {
		if (!ctx.storage.alerts) throw new PluginRouteError("storage_unavailable", "The alerts collection is not available.", 500);
		return ctx.storage.alerts;
	};
	const deps = async (ctx: AlertsCtx) => {
		if (!env.deps) throw new PluginRouteError("alerts_unavailable", "Alerts are not available.", 500);
		return env.deps(ctx);
	};
	async function found(ctx: AlertsCtx, siteId: string, id: string): Promise<AlertRule> {
		const raw = await coll(ctx).get(id);
		if (!raw || (raw as { site?: unknown }).site !== siteId) throw new PluginRouteError("not_found", "Unknown alert rule.", 404);
		try {
			return readAlert(raw);
		} catch (err) {
			return typed(err);
		}
	}

	return {
		"alerts/list": {
			permission: "plugins:read" as const,
			input: AlertBodies.list,
			async handler(ctx: AlertsCtx): Promise<AlertsListAnswer & { remote?: boolean }> {
				const b = AlertBodies.list.parse(ctx.input ?? {});
				const s = await site(ctx, b.site);
				if (s.remote) return { site: s.id, items: [], limit: MAX_ALERTS_PER_SITE, provider: !!ctx.email, remote: true };
				const rules = await listAlerts(coll(ctx), s.id);
				const names = await sentenceNames(ctx.storage, s.id, rules);
				const items = rules.map((r) => alertView(r, ctx.user?.role, names));
				return { site: s.id, items, limit: MAX_ALERTS_PER_SITE, provider: !!ctx.email };
			},
		},
		"alerts/status": {
			permission: "plugins:read" as const,
			input: AlertBodies.status,
			async handler(ctx: AlertsCtx): Promise<AlertsStatusAnswer & { remote?: boolean }> {
				const b = AlertBodies.status.parse(ctx.input ?? {});
				const s = await site(ctx, b.site);
				const rules = s.remote ? [] : await listAlerts(coll(ctx), s.id);
				return {
					provider: !!ctx.email,
					...(ctx.email ? {} : { message: NO_PROVIDER_TEXT }),
					rules: rules.length,
					enabled: rules.filter((r) => r.enabled).length,
					firing: rules.filter((r) => r.enabled && r.state?.status === "firing").length,
					limit: MAX_ALERTS_PER_SITE,
					dueHour: ALERT_DUE_HOUR,
					...(s.remote ? { remote: true } : {}),
				};
			},
		},
		"alerts/save": {
			permission: "plugins:manage" as const,
			input: AlertBodies.save,
			async handler(ctx: AlertsCtx): Promise<AlertView> {
				const b = AlertBodies.save.parse(ctx.input);
				const siteId = await localSite(ctx, b.site);
				const input = (() => {
					try {
						return parseAlertInput(b.rule);
					} catch (err) {
						return typed(err);
					}
				})();
				const t = now();
				let record: AlertRule;
				if (input.id) {
					const cur = await found(ctx, siteId, input.id);
					// An edited condition set starts over: the stored status says nothing about the edited rule.
					const sameWhen = JSON.stringify(cur.when) === JSON.stringify(input.when);
					const { id: _i, ...rest } = input;
					const { next: _n, state: _s, ...keep } = cur;
					const state = sameWhen ? withRecipients(cur.state, input.recipients) : undefined;
					const next = input.enabled ? (sameWhen && cur.next !== undefined ? cur.next : t) : undefined;
					record = { ...keep, ...rest, updated: t, ...(state ? { state } : {}), ...(next !== undefined ? { next } : {}) };
				} else {
					const records = await allRecords(coll(ctx));
					if (rulesOf(records, siteId).length >= MAX_ALERTS_PER_SITE) throw new PluginRouteError("too_many_alerts", `At most ${MAX_ALERTS_PER_SITE} alert rules per site.`, 400);
					if (records.length >= MAX_ALERTS_PER_INSTALL) throw new PluginRouteError("too_many_alerts", ALERT_MESSAGES.installRules, 400);
					const { id: _i, ...rest } = input;
					// A new rule is checked on the next tick, so the list shows its status within the hour.
					record = { id: randomId(12), site: siteId, v: 1, ...rest, created: t, updated: t, ...(input.enabled ? { next: t } : {}) };
				}
				record = (() => {
					try {
						return readAlert(record);
					} catch (err) {
						return typed(err);
					}
				})();
				await coll(ctx).put(record.id, record);
				return alertView(record, ctx.user?.role, await sentenceNames(ctx.storage, siteId, [record]));
			},
		},
		"alerts/delete": {
			permission: "plugins:manage" as const,
			input: AlertBodies.delete,
			async handler(ctx: AlertsCtx) {
				const b = AlertBodies.delete.parse(ctx.input);
				const siteId = await localSite(ctx, b.site);
				const raw = await coll(ctx).get(b.id);
				if (!raw || (raw as { site?: unknown }).site !== siteId) throw new PluginRouteError("not_found", "Unknown alert rule.", 404);
				await coll(ctx).delete(b.id);
				return { id: b.id, deleted: true };
			},
		},
		"alerts/preview": {
			permission: "plugins:read" as const,
			input: AlertBodies.preview,
			async handler(ctx: AlertsCtx): Promise<AlertPreviewAnswer> {
				const b = AlertBodies.preview.parse(ctx.input);
				const siteId = await localSite(ctx, b.site);
				let when: AlertRule["when"];
				try {
					when = b.id ? (await found(ctx, siteId, b.id)).when : parseAlertDraft(b.rule).when;
				} catch (err) {
					return typed(err);
				}
				return previewRule(await deps(ctx), siteId, when, now()).catch(overBudget);
			},
		},
		"alerts/send-test": {
			permission: "plugins:manage" as const,
			input: AlertBodies.sendTest,
			async handler(ctx: AlertsCtx) {
				const b = AlertBodies.sendTest.parse(ctx.input);
				const to = ctx.user?.email;
				if (!to) throw new PluginRouteError("no_user", "A test email goes to your own address; this token has no user.", 400);
				if (!ctx.email) throw new PluginRouteError("no_provider", NO_PROVIDER_TEXT, 400);
				if (!ctx.kv) throw new PluginRouteError("alerts_unavailable", "Alerts are not available.", 500);
				const siteId = await localSite(ctx, b.site);
				let rule: Pick<AlertRule, "id" | "name" | "when" | "site">;
				try {
					rule = b.id ? await found(ctx, siteId, b.id) : { id: "draft", site: siteId, ...parseAlertDraft(b.rule) };
				} catch (err) {
					return typed(err);
				}
				// One test per minute per site; the key holds the site id and a time, no address.
				const key = `alerts:test:${siteId}`;
				const last = await ctx.kv.get<{ at?: number }>(key);
				if (last?.at !== undefined && now() - last.at < TEST_SEND_SECONDS) throw new PluginRouteError("too_many_requests", "One test email per minute for this site. Try again shortly.", 429);
				await ctx.kv.set(key, { at: now() });
				const d = await deps(ctx);
				const item = await testEmailItem(d, rule, now()).catch(overBudget);
				const msg = renderAlertEmail({ site: await d.siteName?.(siteId), tz: d.tz, items: [item], alertsUrl: d.alertsUrl(siteId), generatedAt: now(), test: true });
				await ctx.email.send({ to, subject: msg.subject, text: msg.text, html: msg.html });
				return { sent: true, to };
			},
		},
	};
}
