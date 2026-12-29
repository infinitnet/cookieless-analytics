import { __exportAll } from "./rolldown-runtime-b58cbfc3.mjs";
import { FILTER_DIMS, OTHER, QueryError, SATISFACTION_RAW_ONLY, SEGMENTS, TRUE, addDays, and, annotationsIn, bucketSeries, compileTraffic, cutTraffic, dayInZone, dayInt, entryCols, exitPath, hitJoin, keysIn, liveVisits, matchKey, num, planFilters, planRows, ratio, readSummary, resolveGranularity, round, searchTo, searchTrims, sessionAggSql, sessionBreakdown, sessionMetrics, sessionTotals, sessionWhere } from "./queue-sink-330c991e.mjs";
// src/query/reports/overview.ts
/** KPI strip: totals plus realtime sessions (current run only). */
async function overview(rc, input) {
	const totals = await sessionTotals(rc, input);
	if (input.isCompare || input.lean) return { totals };
	const filters = input.traffic?.session ?? TRUE;
	const live = liveVisits(rc);
	const [r] = await rc.db.all(`SELECT COUNT(*) AS n FROM ca_sessions s WHERE ${live.sql} AND (${filters.sql})`, [...live.params, ...filters.params]);
	return {
		totals,
		realtime: num(r?.n),
		...await firstRun(rc, totals.sessions)
	};
}
/**
* `stored`: whether the site holds any visit at all, detailed or summarized, asked only when the range has none: the
* admin then tells a first run (no visit yet) from an empty range. One indexed lookup, nothing otherwise.
*/
async function firstRun(rc, sessions) {
	if (num(sessions) > 0) return {};
	return { stored: (await rc.db.all("SELECT 1 AS n FROM ca_sessions WHERE site = ? UNION ALL SELECT 1 AS n FROM ca_rollup WHERE site = ? LIMIT 1", [rc.site, rc.site])).length > 0 };
}
// src/query/reports/pages.ts
/** Search metrics for page keys over the range: page grain rows of the selected source. */
async function searchForPages(rc, input, keys) {
	const out = /* @__PURE__ */ new Map();
	if (!keys.length) return out;
	const src = input.params.source && input.params.source !== "all" ? {
		sql: "d.source = ?",
		params: [input.params.source]
	} : TRUE;
	const where = and([
		{
			sql: "d.site = ? AND d.day BETWEEN ? AND ? AND d.query = '' AND d.country = '' AND d.device = ''",
			params: [
				rc.site,
				input.from,
				searchTo(input)
			]
		},
		searchTrims(input),
		keysIn(rc, "d.page_key", keys),
		src
	]);
	const rows = await rc.db.all(`SELECT d.page_key AS key, SUM(d.clicks) AS clicks, SUM(d.impressions) AS impressions, SUM(d.pos_sum) AS pos_sum FROM ca_search_daily d WHERE ${where.sql} GROUP BY d.page_key`, where.params);
	for (const r of rows) {
		const clicks = num(r.clicks);
		const impressions = num(r.impressions);
		out.set(String(r.key), {
			clicks,
			impressions,
			ctr: round(ratio(clicks, impressions)),
			position: round(ratio(num(r.pos_sum), impressions), 2)
		});
	}
	return out;
}
/** Pageviews per path over the range for the given keys (exit rate denominator). */
async function pageviewsFor(rc, input, keys) {
	if (!keys.length) return /* @__PURE__ */ new Map();
	const h = entryCols(rc.db.dialect);
	const j = hitJoin(rc, input, "pv", keysIn(rc, h.path, keys));
	const rows = await rc.db.all(`SELECT ${h.path} AS key, COUNT(*) AS n ${j.sql} GROUP BY ${h.path}`, j.params);
	return new Map(rows.map((r) => [String(r.key), num(r.n)]));
}
/** Lower median from a value histogram. */
function median(hist) {
	const total = hist.reduce((a, [, n]) => a + n, 0);
	if (!total) return null;
	let seen = 0;
	for (const [v, n] of hist.sort((a, b) => a[0] - b[0])) {
		seen += n;
		if (seen * 2 >= total) return v;
	}
	return null;
}
/** Top pages: pageviews, visitors, avg active time, avg visible time, exit rate, scroll median; optional search columns. */
async function pages(rc, input) {
	const h = entryCols(rc.db.dialect);
	const j = hitJoin(rc, input, "pv");
	const rows = await rc.db.all(`SELECT t.key AS key, SUM(t.pageviews) AS pageviews, SUM(t.visitors) AS visitors, SUM(t.dur_sum) AS dur_sum, SUM(t.dur_n) AS dur_n, SUM(t.vis_sum) AS vis_sum, SUM(t.vis_n) AS vis_n FROM (
SELECT ${h.path} AS key, s.day AS day, COUNT(*) AS pageviews, COUNT(DISTINCT s.vkey) AS visitors, SUM(${h.dur}) AS dur_sum, COUNT(${h.dur}) AS dur_n, SUM(${h.vis}) AS vis_sum, COUNT(${h.vis}) AS vis_n ${j.sql} GROUP BY ${h.path}, s.day
) t GROUP BY t.key ORDER BY pageviews DESC, key LIMIT ? OFFSET ?`, [
		...j.params,
		input.limit + 1,
		input.offset
	]);
	const page = rows.slice(0, input.limit).filter((r) => !input.only || input.only.has(String(r.key)));
	const keys = page.map((r) => String(r.key));
	const exits = /* @__PURE__ */ new Map();
	const scroll = /* @__PURE__ */ new Map();
	if (keys.length) {
		const w = sessionWhere(rc.site, input.from, input.to, input.traffic?.session ?? TRUE);
		const of = keysIn(rc, "t.key", keys);
		for (const r of await rc.db.all(`SELECT t.key AS key, COUNT(*) AS n FROM (SELECT ${exitPath(rc.db.dialect, input.until)} AS key FROM ca_sessions s WHERE ${w.sql}) t WHERE ${of.sql} GROUP BY t.key`, [...w.params, ...of.params])) exits.set(String(r.key), num(r.n));
		const sj = hitJoin(rc, input, "pv", and([keysIn(rc, h.path, keys), {
			sql: `${h.scroll} IS NOT NULL`,
			params: []
		}]));
		for (const r of await rc.db.all(`SELECT ${h.path} AS key, ${h.scroll} AS v, COUNT(*) AS n ${sj.sql} GROUP BY ${h.path}, ${h.scroll}`, sj.params)) {
			const k = String(r.key);
			scroll.set(k, [...scroll.get(k) ?? [], [num(r.v), num(r.n)]]);
		}
	}
	const search = input.params.withSearch ? await searchForPages(rc, input, keys) : null;
	return {
		rows: page.map((r) => {
			const key = String(r.key);
			const pageviews = num(r.pageviews);
			const row = {
				key,
				pageviews,
				visitors: num(r.visitors),
				avg_time: round(ratio(num(r.dur_sum) / 1e3, num(r.dur_n)), 1),
				avg_visible: round(ratio(num(r.vis_sum) / 1e3, num(r.vis_n)), 1),
				exit_rate: capped(round(ratio(exits.get(key) ?? 0, pageviews))),
				scroll_median: median(scroll.get(key) ?? [])
			};
			if (search) {
				const s = search.get(key);
				Object.assign(row, {
					impressions: s?.impressions ?? null,
					clicks: s?.clicks ?? null,
					ctr: s?.ctr ?? null,
					position: s?.position ?? null
				});
			}
			return row;
		}),
		truncated: rows.length > input.limit
	};
}
/** Entry pages: entries (sessions), visitors, bounce rate, avg duration. */
async function entryPages(rc, input) {
	const d = await sessionBreakdown(rc, input, "s.entry_path");
	d.rows = d.rows?.map(({ sessions, ...r }) => ({
		...r,
		entries: sessions
	}));
	return d;
}
/** An exit rate at most 1 (null stays null). */
const capped = (v) => v === null ? null : Math.min(1, v);
/** Exit pages: exits and exit rate (exits / pageviews of the path). */
async function exitPages(rc, input) {
	const d = await sessionBreakdown(rc, input, exitPath(rc.db.dialect, input.until));
	if (input.only) d.rows = d.rows?.filter((r) => input.only?.has(r.key));
	const pv = await pageviewsFor(rc, input, (d.rows ?? []).map((r) => r.key));
	d.rows = d.rows?.map((r) => ({
		key: r.key,
		exits: r.sessions,
		visitors: r.visitors,
		exit_rate: capped(round(ratio(num(r.sessions), pv.get(r.key) ?? 0)))
	}));
	return d;
}
/** Human 404 responses by path and external referrer: the server's counters in `ca_srv`, by their own day. */
async function notFound(rc, input) {
	const where = and([{
		sql: "h.site = ? AND h.day BETWEEN ? AND ? AND h.status = 404",
		params: [
			rc.site,
			dayInt(input.from),
			dayInt(input.to)
		]
	}, input.traffic?.srv ?? TRUE]);
	const rows = await rc.db.all(`SELECT h.path AS key, NULLIF(h.ref, '') AS ref, SUM(h.n) AS hits, MAX(h.last_ts) AS last_seen FROM ca_srv h WHERE ${where.sql} GROUP BY h.path, h.ref ORDER BY hits DESC, key, ref LIMIT ? OFFSET ?`, [
		...where.params,
		input.limit + 1,
		input.offset
	]);
	const notices = (input.filters ?? []).some((f) => f.dim !== "page") ? ["filters_not_applied"] : [];
	const truncated = rows.length > input.limit;
	const out = rows.slice(0, input.limit).map((r) => ({
		key: String(r.key),
		ref: r.ref == null ? null : String(r.ref),
		hits: num(r.hits),
		last_seen: num(r.last_seen)
	}));
	const hits = !truncated && input.offset === 0 ? out.reduce((n, r) => n + r.hits, 0) : input.lean ? num((await rc.db.all(`SELECT SUM(h.n) AS hits FROM ca_srv h WHERE ${where.sql}`, where.params))[0]?.hits) : void 0;
	return {
		rows: out,
		...hits !== void 0 ? { totals: { hits } } : {},
		truncated,
		notices
	};
}
// src/query/reports/revenue-copy.ts
/** Text of the `revenue_orders` answer outside the detailed window; shared with the admin, so kept free of server imports. */
const ORDERS_RAW_ONLY = "Single orders are kept for the detailed window only; the totals and breakdowns cover older days from the daily summaries.";
// src/query/reports/rollup.ts
/**
* Report executors over the summaries: ranges before the detailed window, and long ranges inside
* it that the dispatcher routes here. Rows come from `planRows` (stored days plus open days in memory); the filter
* plan decides which filters apply: the report's own dimension, and one segment (channel, country or device) with a
* pair dimension through a pair row. Every other filter is reported as `filter_unavailable:<dim>:<reason>`.
*/
var rollup_exports = /* @__PURE__ */ __exportAll({
	RAW_ONLY: () => RAW_ONLY,
	ROLLUP_REPORTS: () => ROLLUP_REPORTS,
	exitRates: () => exitRates,
	matchKey: () => matchKey,
	planFilters: () => planFilters,
	rawOnly: () => rawOnly,
	runRollupReport: () => runRollupReport
});
const sessionRow = (r) => sessionMetrics({
	...r,
	duration_ms: r.engaged_ms
});
/** The page of a list. A compare run answers the asked keys from the whole list, which is complete unless keys were folded into `(other)`. */
function paginate(rows, input) {
	if (input.only) return {
		rows: rows.filter((r) => input.only?.has(r.key)),
		truncated: rows.some((r) => r.key === OTHER)
	};
	return {
		rows: rows.slice(input.offset, input.offset + input.limit),
		truncated: rows.length > input.offset + input.limit
	};
}
const byKey = (rows) => new Map(rows.map((r) => [r.key, r]));
/** Totals of the filtered sessions. */
async function totals(rc, input, plan) {
	return (await planRows(rc, input, plan, null))[0] ?? {};
}
/**
* Sums of the last day of a compare run up to `input.until`, from its detailed visits under the filters the summary
* applies: the daily summaries hold no times. Null without a cut, before the detailed window, or when a filter does
* not compile; `fullDay` then says that the day counts whole.
*/
async function cutDay(rc, input, plan) {
	if (input.until === void 0) return null;
	const { until, limit, offset, params, granularity } = input;
	const day = dayInZone(until, rc.settings.siteTimezone);
	try {
		if (!rc.rawFrom || day < rc.rawFrom) throw new QueryError("raw_only", "");
		const traffic = await compileTraffic({
			db: rc.db,
			site: rc.site,
			from: day,
			to: day,
			goals: rc.goals,
			...rc.defaultCurrency ? { currency: rc.defaultCurrency } : {}
		}, plan.applied);
		const one = {
			from: day,
			to: day,
			filters: plan.applied,
			granularity,
			params,
			limit,
			offset,
			isCompare: true,
			until,
			traffic
		};
		cutTraffic(rc, one);
		const q = sessionAggSql(rc, one, null);
		const [r] = await rc.db.all(q.sql, q.params);
		return {
			...r,
			engaged_ms: r?.duration_ms
		};
	} catch (e) {
		if (!(e instanceof QueryError)) throw e;
		input.fullDay = true;
		return null;
	}
}
/** `rows` (per day) before the cut day plus the cut day itself, as one row of sums. */
function sumDays(rows, last) {
	const all = [...rows, last];
	return Object.fromEntries([
		"sessions",
		"pageviews",
		"visitors",
		"engaged",
		"engaged_ms"
	].map((k) => [k, all.reduce((n, r) => n + num(r[k]), 0)]));
}
/** Denominator of event and goal rates: every session under the segment filters the report applied. */
const segmentPlan = (plan) => planFilters(plan.applied.filter((f) => SEGMENTS.includes(FILTER_DIMS[f.dim] ?? "")), null);
/**
* Exit rate of each key, exits over page views summed over the same days. A day with only one of the two rows counts
* when the other family kept every key that day (no `(other)` row, so that side is 0); when it folded, the key's
* share of that day is unknown and its rate is null (`partial`). A day with neither row adds to neither side. At most
* 1: a visit opened by an event can exit on a page it never viewed. `(other)` itself has no rate.
*/
async function exitRates(rc, input, keys) {
	const read = (dim) => readSummary(rc, input.from, input.to, {
		table: "ca_rollup",
		dim,
		seg: "",
		byDay: true,
		keys: [...keys, OTHER]
	});
	const pages = await read("page");
	const exits = await read("exit");
	const at = (rows, m) => new Map(rows.map((r) => [`${r.key}\u0000${r.day}`, num(r[m])]));
	const folded = (rows) => new Set(rows.filter((r) => r.key === OTHER).map((r) => r.day));
	const [pv, ex, pvFolded, exFolded] = [
		at(pages, "pageviews"),
		at(exits, "sessions"),
		folded(pages),
		folded(exits)
	];
	const days = [...new Set([...pages, ...exits].map((r) => r.day))];
	const rates = /* @__PURE__ */ new Map();
	let partial = false;
	for (const key of keys.filter((k) => k !== OTHER)) {
		let views = 0;
		let out = 0;
		let known = true;
		for (const day of days) {
			const p = pv.get(`${key}\u0000${day}`);
			const e = ex.get(`${key}\u0000${day}`);
			if (p === void 0 && e !== void 0 && pvFolded.has(day) || e === void 0 && p !== void 0 && exFolded.has(day)) known = false;
			views += p ?? 0;
			out += e ?? 0;
		}
		const rate = known ? round(ratio(out, views)) : null;
		if (!known) partial = true;
		rates.set(key, rate === null ? null : Math.min(1, rate));
	}
	return {
		rates,
		partial
	};
}
/**
* Sessions active within the realtime window under the view's filters, compiled over the live days (today and yesterday).
* The summary totals do not compile the filters over detailed rows, so a filter that cannot compile over the live days
* (`narrow_filter`, `too_many_values`) leaves only Active now empty (null) and the report answers.
*/
async function realtime(rc, input) {
	const today = dayInZone(rc.now, rc.settings.siteTimezone);
	let filters = TRUE;
	try {
		if (input.filters.length) filters = (await compileTraffic({
			db: rc.db,
			site: rc.site,
			from: addDays(today, -1),
			to: today,
			goals: rc.goals,
			...rc.defaultCurrency ? { currency: rc.defaultCurrency } : {}
		}, input.filters)).session;
	} catch (e) {
		if (e instanceof QueryError) return null;
		throw e;
	}
	const live = liveVisits(rc);
	const [r] = await rc.db.all(`SELECT COUNT(*) AS n FROM ca_sessions s WHERE ${live.sql} AND (${filters.sql})`, [...live.params, ...filters.params]);
	return num(r?.n);
}
function breakdown(dim, rename) {
	return [dim, async (rc, input, plan) => {
		const rows = (await planRows(rc, input, plan, dim)).filter((r) => num(r.sessions) > 0).map((r) => ({
			key: r.key,
			...sessionRow(r)
		})).sort((a, b) => num(b.sessions) - num(a.sessions) || (a.key < b.key ? -1 : 1));
		return paginate(rename ? rows.map(rename) : rows, input);
	}];
}
/** Summary executors by report name; the tuple's dim is the report's own breakdown dim (null for totals). */
const ROLLUP_REPORTS = {
	overview: [null, async (rc, input, plan) => {
		const cut = await cutDay(rc, input, plan);
		const t = sessionRow(cut ? sumDays(input.from < input.to ? await planRows(rc, {
			from: input.from,
			to: addDays(input.to, -1)
		}, plan, null) : [], cut) : await totals(rc, input, plan));
		if (input.isCompare || input.lean) return { totals: t };
		return {
			totals: t,
			realtime: await realtime(rc, input),
			...await firstRun(rc, t.sessions)
		};
	}],
	timeseries: [null, async (rc, input, plan) => {
		const asked = resolveGranularity(input.granularity, input.from, input.to);
		const gran = asked === "hour" ? "day" : asked;
		const rows = await planRows(rc, input, plan, null, true);
		const series = bucketSeries(input.from, input.to, gran, rows.map((r) => ({
			...r,
			duration_ms: r.engaged_ms
		})));
		const notices = asked === "hour" ? ["granularity_day"] : [];
		const cut = await cutDay(rc, input, plan);
		if (cut) return {
			series,
			granularity: gran,
			totals: sessionRow(sumDays(rows.filter((r) => r.day < dayInZone(input.until, rc.settings.siteTimezone)), cut))
		};
		return input.isCompare ? {
			series,
			granularity: gran
		} : {
			series,
			granularity: gran,
			annotations: annotationsIn(rc, input.from, input.to),
			notices
		};
	}],
	pages: ["page", async (rc, input, plan) => {
		const all = (await planRows(rc, input, plan, "page")).filter((r) => num(r.pageviews) > 0).sort((a, b) => num(b.pageviews) - num(a.pageviews) || (a.key < b.key ? -1 : 1));
		const page = input.only ? all.filter((r) => input.only?.has(r.key)) : all.slice(input.offset, input.offset + input.limit);
		const keys = page.map((r) => r.key);
		const exits = plan.src.seg === "" ? await exitRates(rc, input, keys) : null;
		const search = input.params.withSearch ? await searchForPages(rc, input, keys) : null;
		const rows = page.map((r) => {
			const pageviews = num(r.pageviews);
			const row = {
				key: r.key,
				pageviews,
				visitors: num(r.visitors),
				avg_time: round(ratio(num(r.engaged_ms) / 1e3, num(r.hits)), 1),
				avg_visible: null,
				exit_rate: exits?.rates.get(r.key) ?? null,
				scroll_median: null
			};
			if (search) {
				const s = search.get(r.key);
				Object.assign(row, {
					impressions: s?.impressions ?? null,
					clicks: s?.clicks ?? null,
					ctr: s?.ctr ?? null,
					position: s?.position ?? null
				});
			}
			return row;
		});
		const notices = [...exits?.partial ? ["exit_rate_partial"] : [], ...exits ? [] : ["exit_rate_segment"]];
		return {
			rows,
			truncated: input.only ? all.some((r) => r.key === OTHER) : all.length > input.offset + input.limit,
			notices
		};
	}],
	entry_pages: breakdown("entry", ({ sessions, ...r }) => ({
		...r,
		entries: sessions
	})),
	exit_pages: ["exit", async (rc, input, plan) => {
		const d = await breakdown("exit")[1](rc, input, plan);
		const { rates, partial } = await exitRates(rc, input, d.rows?.map((r) => String(r.key)) ?? []);
		d.rows = d.rows?.map((r) => ({
			key: r.key,
			exits: r.sessions,
			visitors: r.visitors,
			exit_rate: rates.get(String(r.key)) ?? null
		}));
		return {
			...d,
			notices: partial ? ["exit_rate_partial"] : []
		};
	}],
	channels: breakdown("channel"),
	sources: breakdown("source"),
	campaigns: ["utm_campaign", async (rc, input, plan) => {
		if (input.params.field && input.params.field !== "utm_campaign") throw new QueryError("raw_only", "Only utm_campaign is kept beyond the raw window.");
		return breakdown("utm_campaign")[1](rc, input, plan);
	}],
	countries: breakdown("country"),
	devices: breakdown("device"),
	browsers: breakdown("browser"),
	os: breakdown("os"),
	languages: breakdown("lang"),
	events: ["event", async (rc, input, plan) => {
		const total = num((await totals(rc, input, segmentPlan(plan))).sessions);
		return {
			...paginate((await planRows(rc, input, plan, "event")).filter((r) => !r.key.startsWith("_") && num(r.events) > 0).map((r) => ({
				key: r.key,
				events: num(r.events),
				sessions: num(r.sessions),
				rate: round(ratio(num(r.sessions), total))
			})).sort((a, b) => num(b.events) - num(a.events) || (a.key < b.key ? -1 : 1)), input),
			total_sessions: total
		};
	}],
	goals: ["goal", async (rc, input, plan) => {
		const total = num((await totals(rc, input, segmentPlan(plan))).sessions);
		const by = byKey(await planRows(rc, input, plan, "goal"));
		const own = plan.applied.filter((f) => f.dim === "goal");
		return {
			rows: rc.goals.filter((g) => g.active !== false && own.every((f) => matchKey(f, g.name))).map((g) => {
				const r = by.get(g.name);
				const converting = num(r?.sessions);
				return {
					key: g.name,
					type: g.type,
					completions: num(r?.events),
					converting,
					conversion_rate: round(ratio(converting, total))
				};
			}).sort((a, b) => num(b.converting) - num(a.converting) || (a.key < b.key ? -1 : 1)),
			total_sessions: total
		};
	}]
};
/** Reports with no summary executor and their own `raw_only` text. */
const RAW_ONLY = {
	satisfaction: SATISFACTION_RAW_ONLY,
	satisfaction_series: SATISFACTION_RAW_ONLY,
	revenue_orders: ORDERS_RAW_ONLY
};
/** The `raw_only` error of a report without summaries; names the first detailed day when known. */
function rawOnly(report, rawFrom) {
	const from = rawFrom ? ` Detailed data starts on ${rawFrom}.` : "";
	return new QueryError("raw_only", `${RAW_ONLY[report] ?? `The ${report} report needs detailed data, which is kept for the detailed window only. Choose a more recent range.`}${from}`);
}
/** Run a report from the summaries. Returns the data plus the notices for the response. */
async function runRollupReport(report, rc, input) {
	const entry = ROLLUP_REPORTS[report];
	if (!entry || RAW_ONLY[report]) throw rawOnly(report, rc.rawFrom);
	const [dim, run] = entry;
	const plan = planFilters(input.filters, dim);
	const { notices: own, ...data } = await run(rc, input, plan);
	return {
		data,
		notices: [
			"summary",
			...plan.unavailable.map((u) => `filter_unavailable:${u}`),
			...own ?? []
		]
	};
}
export { RAW_ONLY, ROLLUP_REPORTS, entryPages, exitPages, notFound, overview, pages, rawOnly, rollup_exports, runRollupReport };
