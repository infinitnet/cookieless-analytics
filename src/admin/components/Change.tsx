/** The change of a figure against the comparison (`describeChange`): arrow, label, judgment word, detail line. */
import { createContext, type PointerEvent, useContext, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { ReportResult } from "../../query/reports/index.js";
import { ARROW, SMALL_BASE } from "../../charts/change.js";
import { noticeText } from "../../charts/caveats.js";
import { compareRangeText } from "../../charts/geometry.js";
import { type Change, changeText, describeChange, type Format, rateBase } from "./format.js";

/** `better` or `worse` when the label does not say it already. */
const wordOf = (c: Change) => (c.kind === "change" && c.unit !== "positions" && c.judgment !== "neutral" ? c.judgment : null);

/**
 * `compact` (chart tooltip, widget): arrow and label only, the judgment word for screen readers, nothing for
 * no change or a missing side. Otherwise (cards) the word is visible and the detail sits on a second line.
 */
export function ChangeMark({ c, compact = false }: { c: Change; compact?: boolean }) {
	if (compact && (c.kind === "none" || c.direction === "flat")) return null;
	const word = wordOf(c);
	return (
		<span className="ca-delta" data-judge={c.muted ? undefined : (c.judgment ?? undefined)} data-muted={c.muted ? "true" : undefined} title={changeText(c)}>
			<span className="ca-delta-main">
				{c.direction && (
					<span className="ca-delta-arrow" aria-hidden="true">
						{ARROW[c.direction]}
					</span>
				)}
				{c.label}
				{word && <span className={compact ? "ca-sr-only" : "ca-delta-word"}> {word}</span>}
				{c.why && !compact && <span className="ca-delta-word">, {c.why}</span>}
			</span>
			{!compact && c.detail && <span className="ca-delta-detail">{c.detail}</span>}
		</span>
	);
}

/** Rates, averages and positions: a table marks them only on a solid base. */
const QUIET_UNITS: ReadonlySet<string> = new Set(["pp", "points", "positions", "duration", "decimal"]);

/** The change a table cell marks; null without a comparison, for no change, and for a rate or average on small numbers. */
export function cellChange(metric: string, value: unknown, prev: Record<string, unknown> | null | undefined, format: Format, fullDay?: boolean): Change | null {
	if (!prev) return null;
	const base = rateBase(prev);
	const c = describeChange(metric, value, prev[metric], { format, base, fullDay });
	if (c.kind === "none" || c.direction === "flat") return null;
	return QUIET_UNITS.has(c.unit) && base !== undefined && base < SMALL_BASE ? null : c;
}

/** The text that sizes the slot of a column: the longest label, its sign drawn as the wider plus. Undefined with no mark. */
export function slotSize(changes: ReadonlyArray<Change | null>): string | undefined {
	const longest = changes.reduce((a, c) => (c && c.label.length > a.length ? c.label : a), "");
	return longest ? `${ARROW.up}${longest.replace("-", "+")}` : undefined;
}

/** Closes the note that is open: one at a time on the page. */
let closeOpen: (() => void) | null = null;
/** Rest of the mouse on a mark before its note opens, so moving across a table opens none. */
const HOVER_MS = 200;

/**
 * The mark of a table cell: a button named with the whole change (`-13.8% worse, -439, from 3,184`), which shows the
 * same as a note on focus, tap, or a resting mouse. Escape, a tap elsewhere and leaving it close the note. The note is
 * in the top layer, since a table box clips and fades what is inside it.
 */
function ChangeButton({ c, stop }: { c: Change; stop?: Record<string, number> | undefined }) {
	const [open, setOpen] = useState(false);
	const btn = useRef<HTMLButtonElement>(null);
	const tip = useRef<HTMLSpanElement>(null);
	const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
	useEffect(() => () => clearTimeout(timer.current), []);
	useLayoutEffect(() => {
		const [b, t] = [btn.current, tip.current];
		if (!open || !b || !t) return;
		const close = () => setOpen(false);
		closeOpen?.();
		closeOpen = close;
		const place = () => {
			const r = b.getBoundingClientRect();
			const box = b.closest(".ca-table-scroll")?.getBoundingClientRect();
			t.style.left = `${Math.max(8, Math.min(r.right - t.offsetWidth, document.documentElement.clientWidth - t.offsetWidth - 8))}px`;
			// Edge to edge with the mark, so the mouse can move onto it; below when there is no room above.
			t.style.top = `${r.top - t.offsetHeight < 8 ? r.bottom : r.top - t.offsetHeight}px`;
			// Scrolled out of its table, the mark takes the note along.
			t.style.visibility = box && (r.bottom < box.top || r.top > box.bottom || r.right < box.left || r.left > box.right) ? "hidden" : "";
		};
		const outside = (e: Event) => !b.contains(e.target as Node) && !t.contains(e.target as Node) && close();
		const escape = (e: KeyboardEvent) => e.key === "Escape" && close();
		t.showPopover?.();
		place();
		window.addEventListener("scroll", place, true);
		window.addEventListener("resize", place);
		document.addEventListener("pointerdown", outside);
		document.addEventListener("keydown", escape);
		return () => {
			if (closeOpen === close) closeOpen = null;
			window.removeEventListener("scroll", place, true);
			window.removeEventListener("resize", place);
			document.removeEventListener("pointerdown", outside);
			document.removeEventListener("keydown", escape);
			t.hidePopover?.();
		};
	}, [open]);
	const leave = (e: PointerEvent) => {
		clearTimeout(timer.current);
		// React names the window here when the mouse leaves for something outside the app.
		const to = e.relatedTarget instanceof Node ? e.relatedTarget : null;
		// While the mark has focus the note stays, as it does for the keyboard.
		if (e.pointerType === "mouse" && !btn.current?.contains(to) && !tip.current?.contains(to) && document.activeElement !== btn.current) setOpen(false);
	};
	const word = wordOf(c);
	return (
		<>
			<button
				ref={btn}
				type="button"
				className="ca-delta"
				data-judge={c.muted ? undefined : (c.judgment ?? undefined)}
				data-muted={c.muted ? "true" : undefined}
				{...stop}
				onFocus={() => setOpen(true)}
				onBlur={() => setOpen(false)}
				onClick={() => setOpen(true)}
				onPointerEnter={(e) => {
					if (e.pointerType !== "mouse") return;
					clearTimeout(timer.current);
					timer.current = setTimeout(() => setOpen(true), HOVER_MS);
				}}
				onPointerLeave={leave}
			>
				{c.direction && (
					<span className="ca-delta-arrow" aria-hidden="true">
						{ARROW[c.direction]}
					</span>
				)}
				{`${c.label}${word ? " " : ""}`}
				<span className="ca-sr-only">{`${word ?? ""}${c.detail ? `, ${c.detail}` : ""}${c.why ? ` (${c.why})` : ""}`}</span>
			</button>
			{open && (
				<span ref={tip} popover="manual" className="ca-tip ca-change-tip" aria-hidden="true" onPointerLeave={leave}>
					<span className="ca-tip-head">{changeText(c, true)}</span>
					{c.detail && <span>{c.detail}</span>}
				</span>
			)}
		</>
	);
}

/**
 * The place of a mark after the number of a table cell. With `size` it is as wide as that text in every row, with or
 * without a mark, so the digits of the column align.
 */
export function ChangeSlot({ c, size, stop }: { c: Change | null; size?: string | undefined; stop?: Record<string, number> | undefined }) {
	return (
		<span className="ca-change-slot" data-size={size}>
			{c && <ChangeButton c={c} stop={stop} />}
		</span>
	);
}

/** The change cell of a plain table: `prev` is the row's `previous` record (absent with no comparison); `fullDay` as in `describeChange`. */
export function ChangeCell({ metric, value, prev, format, fullDay }: { metric: string; value: unknown; prev: Record<string, unknown> | null | undefined; format: Format; fullDay?: boolean | undefined }) {
	return prev === undefined ? null : <ChangeSlot c={cellChange(metric, value, prev, format, fullDay)} size={`${ARROW.up}+000.0%`} />;
}

type Compared = Pick<ReportResult, "compare" | "compareRange" | "compareSegment"> & { notices?: readonly string[] };

/** What a group of cards is compared with, once per group: `vs previous period (6 May to 2 Jun, until 12:00)`. */
export function compareText(r: Compared | null | undefined): string | null {
	if (!r || r.compare === "none" || !r.compare) return null;
	if (r.compare === "segment") return r.compareSegment ? `vs ${r.compareSegment.name}` : null;
	const range = r.compareRange ? ` (${compareRangeText(r.compareRange)})` : "";
	return `${r.compare === "year" ? "vs same period last year" : "vs previous period"}${range}`;
}

const UNAVAILABLE = /^compare_unavailable:/;
/** Notices the comparison line of the cards says itself. */
const onLine = (n: string) => UNAVAILABLE.test(n) || n === "compare_full_day";
/** The notices left for the page's notice boxes when a comparison line stands above its cards. */
export const besideCompareLine = (notices: readonly string[]): string[] => notices.filter((n) => !onLine(n));

/**
 * The comparison line above a group of cards: the range really used, or why there is no change. With no comparison
 * `onCompare` offers one, in the place where the line would be.
 */
export function CompareNote({ result, onCompare }: { result: Compared | null | undefined; onCompare?: (() => void) | undefined }) {
	const notices = result?.notices ?? [];
	const reasons = noticeText(notices.filter(onLine));
	const line = notices.some((n) => UNAVAILABLE.test(n)) ? null : compareText(result);
	if (onCompare)
		return (
			<p className="ca-kpi-cmp">
				<button type="button" className="ca-linkbtn" onClick={onCompare}>
					Compare with previous period
				</button>
			</p>
		);
	if (!line && !reasons.length) return null;
	return <p className="ca-kpi-cmp">{[...(line ? [reasons.length ? `${line}.` : line] : []), ...reasons].join(" ")}</p>;
}

/** The days a report on the page was compared with, for the header; `cards`: the page's key figures. */
export interface UsedRange {
	text: string;
	cards: boolean;
}
export const CompareUsed = createContext<(id: string, used: UsedRange | null) => void>(() => {});

/** Hands the header the range the server compared `r` with; nothing without a period comparison. */
export function useCompareUsed(r: { compare?: unknown; compareRange?: ReportResult["compareRange"] | undefined } | null | undefined, cards = false): void {
	const report = useContext(CompareUsed);
	const id = useId();
	const range = r && r.compare !== "segment" ? r.compareRange : null;
	const text = range ? `${range.from} to ${range.to}${range.until ? `, until ${range.until}` : ""}` : "";
	useEffect(() => {
		if (!text) return;
		report(id, { text, cards });
		return () => report(id, null);
	}, [report, id, text, cards]);
}

/** The one range the header can name: that of the key figures, else that of the tables and tiles; null when they differ. */
export function usedText(list: readonly UsedRange[]): string | null {
	const cards = list.filter((u) => u.cards);
	const texts = new Set((cards.length ? cards : list).map((u) => u.text));
	return texts.size === 1 ? ([...texts][0] ?? null) : null;
}
