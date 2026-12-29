/** The change of a figure against the comparison (`describeChange`): arrow, label, judgment word, detail line. */
import { createContext, useContext, useEffect, useId } from "react";
import type { ReportResult } from "../../query/reports/index.js";
import { ARROW } from "../../charts/change.js";
import { noticeText } from "../../charts/caveats.js";
import { compareRangeText } from "../../charts/geometry.js";
import { type Change, changeText, describeChange, type Format, rateBase } from "./format.js";

/**
 * `compact` (table cells, tooltip): arrow and label only, the judgment word for screen readers, nothing for
 * no change or a missing side. Otherwise (cards) the word is visible and the detail sits on a second line.
 */
export function ChangeMark({ c, compact = false }: { c: Change; compact?: boolean }) {
	if (compact && (c.kind === "none" || c.direction === "flat")) return null;
	const word = c.kind === "change" && c.unit !== "positions" && c.judgment !== "neutral" && c.judgment !== null ? c.judgment : null;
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

/** The change cell of a table row: `prev` is the row's `previous` record (absent with no comparison); `fullDay` as in `describeChange`. */
export function ChangeCell({ metric, value, prev, format, fullDay }: { metric: string; value: unknown; prev: Record<string, unknown> | null | undefined; format: Format; fullDay?: boolean | undefined }) {
	if (prev === undefined || typeof value !== "number") return null;
	return <ChangeMark c={describeChange(metric, value, prev?.[metric], { format, base: rateBase(prev), fullDay })} compact />;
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
