/**
 * Report table: sortable columns, click a value to add an `is` filter, compare deltas, paging. Columns with no value
 * in any row are left out; the body is one tab stop with arrow keys between its controls (roving tabindex).
 */
import { Button } from "@cloudflare/kumo";
import { type KeyboardEvent, type RefObject, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Dim } from "../../query/filters.js";
import { isBool, readPref, recordOf, writePref } from "../prefs.js";
import { cellChange, ChangeSlot, slotSize } from "./Change.js";
import { matchesText, SearchBox } from "./SearchBox.js";
import { count, fmt, type Format } from "./format.js";
import { type Caveat, type MenuCheck, Empty, InfoMark, Loading, ROW_MAIN, rowLink } from "./ui.js";

export interface Column {
	key: string;
	label: string;
	format?: Format;
	/** Clicking a value of this column adds `dim is value`. */
	dim?: Dim;
	/** Info marker next to the header. */
	caveat?: Caveat;
	/** Info marker next to the header with this definition (the figure's own text, for example `metricDefinition(key)`). */
	info?: string;
	/** Secondary line under the value; an empty string shows none. */
	note?: (row: TableRow) => string;
	/** A row whose value is shown muted, and sorted last in both directions when the table sorts by this column. */
	quiet?: (row: TableRow) => boolean;
	/** Off until picked in the panel's column menu. */
	optional?: boolean;
}

/** Report value of a missing dimension; it is NULL in SQL, so an `is` filter on the label would match nothing. */
const NOT_SET = "(not set)";

export type TableRow = Record<string, unknown> & { key: string; previous?: Record<string, unknown> | null };

const blank = (v: unknown) => v == null || v === "";
/** The columns that hold a value in at least one row (side B of a segment comparison counts); the first column always stays. */
export const withData = (columns: readonly Column[], rows: readonly TableRow[]): Column[] =>
	rows.length ? columns.filter((c, i) => i === 0 || rows.some((r) => !blank(r[c.key]) || !blank((r.previous as Record<string, unknown> | null | undefined)?.[c.key]))) : [...columns];

const COLS_KEY = "cols.v1";
const colsMap = recordOf(recordOf(isBool));

/**
 * Column choice of report `id` in this browser (`ca.cols.v1`): the columns to show, and one menu check per column
 * with data. A column the visitor never touched follows its `optional` flag; at least one column besides the first stays.
 */
export function useColumns(id: string, columns: readonly Column[], rows: readonly TableRow[]): { columns: Column[]; checks: MenuCheck[]; chosen: string[] } {
	const [picks, setPicks] = useState<Record<string, boolean>>(() => readPref("local", COLS_KEY, colsMap)?.[id] ?? {});
	const offered = withData(columns, rows);
	const on = (c: Column) => picks[c.key] ?? !c.optional;
	const chosen = offered.filter((c, i) => i === 0 || on(c));
	// Hiding every column but the first would leave a table of names: the defaults show instead.
	const shown = chosen.length < 2 ? offered.filter((c, i) => i === 0 || !c.optional) : chosen;
	const pick = (key: string, value: boolean) => {
		// Read again before writing: other tables on the page keep their own choices in the same key, and tables that share this id add theirs.
		const stored = readPref("local", COLS_KEY, colsMap) ?? {};
		const next = { ...stored[id], ...picks, [key]: value };
		setPicks(next);
		writePref("local", COLS_KEY, { ...stored, [id]: next });
	};
	const checks = offered.length > 2 ? offered.slice(1).map((c) => ({ label: c.label, checked: shown.includes(c), disabled: shown.includes(c) && shown.length <= 2, onChange: (v: boolean) => pick(c.key, v) })) : [];
	// The keys switched on, with data or not: a notice about a blank column still shows while that column is chosen.
	const keys = columns.filter((c, i) => i === 0 || on(c)).map((c) => c.key);
	return { columns: shown, checks, chosen: keys };
}

/** Funnel mark after a filterable value; shown on row hover and focus. */
const FilterMark = () => (
	<svg className="ca-filter-mark" viewBox="0 0 16 16" width={12} height={12} aria-hidden="true" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinejoin="round">
		<path d="M2 3h12l-4.5 5.5V13l-3 1.5v-6z" />
	</svg>
);

export interface DataTableProps {
	label: string;
	columns: readonly Column[];
	rows: readonly TableRow[];
	pageSize?: number;
	/** More rows exist on the server than were loaded. */
	truncated?: boolean | undefined;
	onFilter?: ((dim: Dim, value: string) => void) | undefined;
	loading?: boolean | undefined;
	/** One button per row after the columns, for example "Queries" on the Pages report. */
	action?: { label: string; onClick: (row: TableRow) => void } | undefined;
	/** Segment comparison: the names of sides A and B; numeric cells add the B value under the A value. */
	compareNames?: readonly [string, string] | undefined;
	/**
	 * Period comparison, `data.compareComplete`: true when the comparison list was read whole, so a row without a match
	 * is new; false when it was cut, and such a row may have ranked below the rows read.
	 */
	compareComplete?: boolean | undefined;
	/** The comparison counts a whole day against today so far (`isFullDay`): every change shows muted. */
	fullDay?: boolean | undefined;
	/** The one action of the empty state (for example "Clear filters"). */
	emptyAction?: { label: string; onClick: () => void } | undefined;
	/** False hides the search box (dashboard tiles); otherwise it shows when the rows fill more than one page. */
	search?: boolean | undefined;
}

export const TABLE_SEARCH_TEXT = {
	label: "Search this table",
	placeholder: "Search this table",
	truncated: "Searching the rows shown; narrow the date range or add a filter to search the rest.",
	matches: (n: number, m: number) => `${count(n)} of ${count(m)} rows match`,
	noMatch: (q: string) => `No rows match "${q}".`,
	isNew: "New",
	newTitle: "This row has no figures in the comparison period.",
	unmatched: "Rows without a change are not in the list read for the comparison period; they are new or ranked lower then.",
} as const;

/** Sort direction mark of a header; drawn, not a glyph. */
function SortMark({ dir }: { dir: "asc" | "desc" | null }) {
	return (
		<svg viewBox="0 0 10 10" width={10} height={10} aria-hidden="true" fill="currentColor" opacity={dir ? 1 : 0.35}>
			{dir !== "asc" && <path d="M2 6h6L5 9.5z" />}
			{dir !== "desc" && <path d="M2 4h6L5 .5z" />}
		</svg>
	);
}

/** Alignment by column type: text (the first column is the row's name) reads from the left, numbers line up on the right. */
const numCell = (c: Column, i: number) => (i > 0 && c.format !== "text" ? "ca-num" : undefined);

/** Under this width (px), short previews and phones: a table marks changes in its first numeric column only, and a short one narrows its name column. */
const NARROW = 640;

/** Whether the element is narrower than `NARROW`; false where nothing is laid out (tests). */
function useNarrow(): [RefObject<HTMLDivElement | null>, boolean] {
	const ref = useRef<HTMLDivElement | null>(null);
	const [narrow, setNarrow] = useState(false);
	useLayoutEffect(() => {
		const el = ref.current;
		if (!el) return;
		const read = () => el.clientWidth > 0 && setNarrow(el.clientWidth < NARROW);
		read();
		if (typeof ResizeObserver === "undefined") return;
		const ro = new ResizeObserver(read);
		ro.observe(el);
		return () => ro.disconnect();
	}, []);
	return [ref, narrow];
}

function compare(a: unknown, b: unknown): number {
	if (typeof a === "number" && typeof b === "number") return a - b;
	if (a == null) return b == null ? 0 : -1;
	if (b == null) return 1;
	return String(a).localeCompare(String(b));
}

export function DataTable({ label, columns: all, rows, pageSize = 25, truncated, onFilter, loading, action, compareNames, compareComplete, fullDay, emptyAction, search = true }: DataTableProps) {
	const columns = withData(all, rows);
	// Two segments are two groups, not an earlier and a later one: nothing in them is new.
	const unmatched = (r: TableRow) => !compareNames && r.previous === null;
	const isNew = (r: TableRow) => compareComplete === true && unmatched(r);
	const headId = useId();
	const [picked, setSort] = useState<{ key: string; desc: boolean } | null>(null);
	// A sort on a column the visitor hid is dropped.
	const sort = picked && columns.some((c) => c.key === picked.key) ? picked : null;
	const [page, setPage] = useState(0);
	// The body's one tab stop: [row on this page, control in that row].
	const [cur, setCur] = useState<readonly [number, number]>([0, 0]);
	// The search term belongs to the loaded rows: a new report, range or filter clears it.
	const [q, setQ] = useState("");
	// Rows of the same keys (a table that maps its rows on every render) keep the page and the search.
	const rowsKey = rows.length + "\u0000" + rows.map((r) => r.key).join("\u0000");
	useEffect(() => (setPage(0), setQ("")), [rowsKey]);
	const searchable = search && rows.length > pageSize;
	// The row's key and label, and every text column.
	const textKeys = ["key", "label", ...columns.filter((c) => c.format === "text").map((c) => c.key)];
	const found = useMemo(() => (q ? rows.filter((r) => matchesText(q, textKeys.map((k) => r[k]))) : rows), [rows, q, textKeys.join("\u0000")]);
	const quiet = sort ? columns.find((c) => c.key === sort.key)?.quiet : undefined;
	const sorted = useMemo(() => {
		if (!sort) return found;
		return [...found].sort((a, b) => {
			// Quiet rows (for example a low sample score) go last whichever way the column sorts.
			const qa = quiet?.(a) === true;
			const qb = quiet?.(b) === true;
			if (qa !== qb) return qa ? 1 : -1;
			return compare(a[sort.key], b[sort.key]) * (sort.desc ? -1 : 1);
		});
	}, [found, sort, quiet]);
	const pages = Math.max(1, Math.ceil(sorted.length / pageSize));
	const p = Math.min(page, pages - 1);
	const shown = sorted.slice(p * pageSize, (p + 1) * pageSize);
	const toggle = (key: string) => {
		setPage(0);
		setSort((s) => (s?.key === key ? { key, desc: !s.desc } : { key, desc: true }));
	};
	const filterable = (c: Column, v: unknown): v is string => !!(c.dim && onFilter && typeof v === "string" && v !== "" && v !== NOT_SET);
	// The changes of each column, one per row shown. Two segments stack both values and the difference, so they need no room beside the number.
	const [box, narrow] = useNarrow();
	const changes = columns.map((c, i) => (i > 0 ? shown.map((r) => cellChange(c.key, r[c.key], r.previous, c.format ?? "number", fullDay)) : []));
	const first = changes.findIndex((col) => col.some(Boolean));
	const marks = changes.map((col, i) => (narrow && !compareNames && i !== first ? [] : col));
	const sizes = marks.map(slotSize);
	// Controls per row: the row itself when it opens something, then each filterable value and each change mark.
	const stops = shown.map((r, ri) => (action ? 1 : 0) + columns.filter((c) => filterable(c, r[c.key])).length + marks.filter((col) => col[ri]).length);
	const ar = stops[cur[0]] ? cur[0] : stops.findIndex((n) => n > 0);
	const ac = Math.min(cur[1], (stops[ar] ?? 1) - 1);
	const stop = (r: number, c: number) => ({ "data-c": c, tabIndex: r === ar && c === ac ? 0 : -1 });
	const move = (e: KeyboardEvent<HTMLTableSectionElement>) => {
		const el = (e.target as HTMLElement).closest<HTMLElement>("[data-c]");
		const r0 = Number(el?.closest("tr")?.dataset.r);
		if (!el || Number.isNaN(r0)) return;
		let [r, c] = [r0, Number(el.dataset.c)];
		const step = ({ ArrowDown: 1, ArrowUp: -1 } as Record<string, number>)[e.key];
		if (step) {
			do r += step;
			while (r >= 0 && r < stops.length && !stops[r]);
			if (!stops[r]) return;
		} else if (e.key === "ArrowRight") c++;
		else if (e.key === "ArrowLeft") c--;
		else if (e.key === "Home") c = 0;
		else if (e.key === "End") c = Infinity;
		else return;
		e.preventDefault();
		c = Math.max(0, Math.min(c, (stops[r] ?? 1) - 1));
		const tr = e.currentTarget.querySelector<HTMLElement>(`tr[data-r="${r}"]`);
		(tr?.dataset.c === String(c) ? tr : tr?.querySelector<HTMLElement>(`[data-c="${c}"]`))?.focus();
	};
	const follow = (e: { target: EventTarget }) => {
		const el = (e.target as HTMLElement).closest<HTMLElement>("[data-c]");
		const r = Number(el?.closest("tr")?.dataset.r);
		if (el && !Number.isNaN(r)) setCur([r, Number(el.dataset.c)]);
	};

	return (
		<div className="ca-table" ref={box} data-narrow={narrow || undefined}>
			{compareNames && rows.length > 0 && (
				<p className="ca-compare-names ca-small">
					Values of {compareNames[0]}, then {compareNames[1]} and the difference.
				</p>
			)}
			{searchable && (
				<div className="ca-row-end ca-table-search">
					<SearchBox value={q} label={TABLE_SEARCH_TEXT.label} placeholder={TABLE_SEARCH_TEXT.placeholder} onSearch={(t) => (setQ(t), setPage(0))} />
					{q && <span className="ca-small" role="status">{TABLE_SEARCH_TEXT.matches(found.length, rows.length)}</span>}
					{truncated && <span className="ca-small">{TABLE_SEARCH_TEXT.truncated}</span>}
				</div>
			)}
			{rows.length > 0 && found.length === 0 ? (
				<Empty action={{ label: "Clear search", onClick: () => setQ("") }}>{TABLE_SEARCH_TEXT.noMatch(q)}</Empty>
			) : rows.length === 0 ? (
				loading ? (
					<Loading />
				) : (
					<Empty hint="Try a longer date range, or remove a filter or segment." action={emptyAction} />
				)
			) : (
				<div className="ca-table-scroll">
					<table aria-label={label}>
						<thead>
							<tr>
								{columns.map((c, i) => (
									// The header is named by its sort button alone; an info button beside it carries its own name.
									<th key={c.key} className={numCell(c, i)} aria-sort={sort?.key === c.key ? (sort.desc ? "descending" : "ascending") : "none"} aria-labelledby={`${headId}-${i}`}>
										<span className="ca-th">
											<button type="button" id={`${headId}-${i}`} className="ca-sort" onClick={() => toggle(c.key)}>
												{c.label}
												<SortMark dir={sort?.key === c.key ? (sort.desc ? "desc" : "asc") : null} />
											</button>
											{c.caveat && <InfoMark caveat={c.caveat} name={c.label} />}
											{c.info && <InfoMark text={c.info} name={c.label} />}
										</span>
									</th>
								))}
								{action && <th aria-label={action.label} />}
							</tr>
						</thead>
						<tbody onKeyDown={move} onFocus={follow}>
							{shown.map((r, ri) => {
								let n = action ? 1 : 0;
								return (
								<tr
									key={`${r.key}\u0000${String(r.ref ?? "")}`}
									data-r={ri}
									// The whole row opens the drill-down (click or Enter); filter buttons and other controls keep their own action.
									{...(action && { ...rowLink(() => action.onClick(r)), ...stop(ri, 0) })}
								>
									{columns.map((c, i) => {
										const v = r[c.key];
										const text = fmt(v, c.format);
										const note = c.note?.(r);
										const muted = c.quiet?.(r) === true;
										const change = marks[i]?.[ri] ?? null;
										const mark = sizes[i] && <ChangeSlot c={change} size={compareNames ? undefined : sizes[i]} stop={change ? stop(ri, n++) : undefined} />;
										return (
											<td key={c.key} className={muted ? `${numCell(c, i) ?? ""} ca-muted`.trim() : numCell(c, i)} data-quiet={muted ? "true" : undefined}>
												{filterable(c, v) ? (
													<button type="button" className="ca-linkbtn ca-cell-filter" title="Filter by this value" {...stop(ri, n++)} onClick={() => onFilter?.(c.dim as Dim, v)}>
														{text}
														<FilterMark />
													</button>
												) : (
													text
												)}
												{i === 0 && isNew(r) && (
													<>
														{" "}
														<span className="ca-delta" data-muted="true" title={TABLE_SEARCH_TEXT.newTitle}>
															{TABLE_SEARCH_TEXT.isNew}
														</span>
													</>
												)}
												{!compareNames && mark}
												{note ? <div className="ca-cell-note">{note}</div> : null}
												{compareNames && typeof v === "number" && (
													<div className="ca-side-b">
														{compareNames[1]}: {fmt(r.previous?.[c.key] ?? null, c.format)}
													</div>
												)}
												{compareNames && change && mark}
											</td>
										);
									})}
									{action && (
										<td className="ca-num">
											<Button size="xs" {...ROW_MAIN} aria-label={`${action.label}: ${r.key}`} onClick={() => action.onClick(r)}>
												{action.label}
											</Button>
										</td>
									)}
								</tr>
								);
							})}
						</tbody>
					</table>
				</div>
			)}
			{compareComplete === false && shown.some(unmatched) && <p className="ca-small">{TABLE_SEARCH_TEXT.unmatched}</p>}
			{truncated && pages <= 1 && (
				<div className="ca-table-foot">
					<div className="ca-pager">
						<span>More rows exist; export for the full list.</span>
					</div>
				</div>
			)}
			{pages > 1 && (
				<div className="ca-table-foot">
					<div className="ca-pager">
						{truncated && <span>More rows exist; export for the full list.</span>}
						<Button size="sm" disabled={p === 0} onClick={() => setPage(p - 1)}>
							Previous
						</Button>
						<span>
							Page {count(p + 1)} of {count(pages)}
						</span>
						<Button size="sm" disabled={p >= pages - 1} onClick={() => setPage(p + 1)}>
							Next
						</Button>
					</div>
				</div>
			)}
		</div>
	);
}
