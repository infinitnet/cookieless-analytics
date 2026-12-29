/** All-sites summary: one table over every site, shown on the Overview when the switcher reads "All sites". */
import { useEffect, useState } from "react";
import type { CompareRange } from "../../query/reports/compare.js";
import type { RevenueEntry } from "../../query/reports/sites-summary.js";
import type { SummaryRow } from "../../routes/sites.js";
import { call } from "../api.js";
import { cellChange, ChangeSlot, SLOT_SIZE, useCompareUsed } from "../components/Change.js";
import { useRoving } from "../components/roving.js";
import { fmt, type Format, isFullDay } from "../components/format.js";
import type { View } from "../components/Header.js";
import { ReportNotices } from "../components/ReportNotices.js";
import { InfoMark, Notice, Loading, ROW_MAIN, rowLink } from "../components/ui.js";
import { PANEL_DEFINITIONS } from "../../charts/definitions.js";

export interface SummaryResult {
	from: string;
	to: string;
	compareRange: CompareRange | null;
	watermark: string | null;
	/** What the comparison leaves out (`compare_unavailable:<reason>`, `compare_new_sites`, `compare_older_sites`, `compare_mixed_days`, `compare_full_day`). */
	notices?: string[];
	rows: SummaryRow[];
	totals: { sessions: number; pageviews: number; visitors: null; revenue: RevenueEntry[]; previous?: Record<string, unknown> | null };
}

const COLUMNS: ReadonlyArray<readonly [keyof SummaryRow & string, string, Format]> = [
	["sessions", "Sessions", "number"],
	["pageviews", "Pageviews", "number"],
	["visitors", "Visitors", "number"],
	["bounce_rate", "Bounce rate", "percent"],
];

/** Revenue as one line per currency, never one number. */
function Revenue({ list }: { list: readonly RevenueEntry[] }) {
	if (!list.length) return <>-</>;
	return (
		<>
			{list.map((e) => (
				<div key={e.currency}>{fmt(e.revenue, `money:${e.currency}`)}</div>
			))}
		</>
	);
}

export function SitesSummary({ state, update }: Pick<View, "state" | "update">) {
	const [res, setRes] = useState<SummaryResult | null>(null);
	const [error, setError] = useState<string | null>(null);
	// A table, so it compares while "Changes in tables" is on. Period comparisons only: a segment does not exist across sites.
	const compare = state.tables !== false && (state.compare === "previous" || state.compare === "year") ? state.compare : "none";
	useEffect(() => {
		let live = true;
		setError(null);
		call<SummaryResult>("sites/summary", { from: state.from, to: state.to, compare }).then(
			(r) => live && setRes(r),
			(e: unknown) => live && setError(e instanceof Error ? e.message : String(e)),
		);
		return () => {
			live = false;
		};
	}, [state.from, state.to, compare]);
	useCompareUsed(res);
	const fullDay = isFullDay(res?.notices);
	// The marks per row, the totals last; every row that opens a site is a control before its marks.
	const changes = res
		? [
				...res.rows.map((r) => COLUMNS.map(([k, , f]) => cellChange(k, r[k], r.previous, f, fullDay || r.fullDay))),
				(["sessions", "pageviews"] as const).map((k) => cellChange(k, res.totals[k], res.totals.previous, "number", fullDay)),
			]
		: [];
	const lead = (ri: number) => (res?.rows[ri] && !res.rows[ri]?.error ? 1 : 0);
	const { stop, keys } = useRoving(changes.map((row, ri) => lead(ri) + row.filter(Boolean).length));
	const mark = (ri: number, i: number) => {
		const c = changes[ri]?.[i] ?? null;
		return <ChangeSlot c={c} size={SLOT_SIZE} stop={c ? stop(ri, lead(ri) + (changes[ri] ?? []).slice(0, i).filter(Boolean).length) : undefined} />;
	};
	if (error) return <Notice tone="error">{error}</Notice>;
	if (!res) return <Loading />;
	const used = res.compareRange;
	return (
		<section className="ca-sites-summary ca-table ca-panel" aria-label="All sites">
			<h3>
				All sites
				<InfoMark text={PANEL_DEFINITIONS.sites_summary} />
			</h3>
			<ReportNotices notices={res.notices ?? []} />
			<div className="ca-table-scroll">
			<table className="ca-grid" {...keys}>
				<thead>
					<tr>
						<th scope="col">
							Site
						</th>
						{COLUMNS.map(([k, label]) => (
							<th key={k} scope="col" className="ca-num">
								{label}
							</th>
						))}
						<th scope="col" className="ca-num">
							Revenue
						</th>
					</tr>
				</thead>
				<tbody>
					{res.rows.map((r, ri) => (
						<tr key={r.id} data-r={ri} {...(r.error ? {} : { ...rowLink(() => update({ site: r.kind === "local" ? undefined : r.id })), ...stop(ri, 0) })} className="ca-site-row ca-rowlink" data-error={r.error ? "true" : undefined}>
							<th scope="row">
								<button type="button" {...ROW_MAIN} className="ca-linkbtn ca-rowlink-main" disabled={!!r.error} onClick={() => update({ site: r.kind === "local" ? undefined : r.id })}>
									{r.label}
								</button>
								{r.error && <small role="note"> {r.error}</small>}
							</th>
							{COLUMNS.map(([k, , f], i) => (
								<td key={k} className="ca-num">
									{fmt(r[k], f)}
									{r.previous !== undefined && mark(ri, i)}
								</td>
							))}
							<td className="ca-num">
								<Revenue list={r.revenue} />
							</td>
						</tr>
					))}
				</tbody>
				<tfoot>
					<tr className="ca-totals" data-r={res.rows.length}>
						<th scope="row">
							Total
						</th>
						<td className="ca-num">
							{fmt(res.totals.sessions)}
							{res.totals.previous !== undefined && mark(res.rows.length, 0)}
						</td>
						<td className="ca-num">
							{fmt(res.totals.pageviews)}
							{res.totals.previous !== undefined && mark(res.rows.length, 1)}
						</td>
						<td className="ca-num" title="A visitor of two sites is two visitors; cross-site uniques are never counted.">
							not summed
						</td>
						<td />
						<td className="ca-num">
							<Revenue list={res.totals.revenue} />
						</td>
					</tr>
				</tfoot>
			</table>
			</div>
			<p className="ca-watermark ca-small">
				{res.watermark ? `Daily summaries, complete up to ${res.watermark}.` : "Daily summaries; the first one is not stored yet."}
				{used && ` Compared with ${used.from} to ${used.to}${used.until ? `, until ${used.until}` : ""}.`}
			</p>
		</section>
	);
}
