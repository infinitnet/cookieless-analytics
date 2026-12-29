/** One tab stop for the controls of a table: the arrow keys, Home and End move between them. */
import { type KeyboardEvent, useState } from "react";

/** Props that make an element control `c` of its row. */
export type Stop = { "data-c": number; tabIndex: number };

/**
 * `stops`: the number of controls per row, by the rows' `data-r`. `stop(r, c)` goes on control `c` of row `r` (the row
 * itself when it is one); `keys` goes on the element around the rows.
 */
export function useRoving(stops: readonly number[]) {
	const [cur, setCur] = useState<readonly [number, number]>([0, 0]);
	const ar = stops[cur[0]] ? cur[0] : stops.findIndex((n) => n > 0);
	const ac = Math.min(cur[1], (stops[ar] ?? 1) - 1);
	const at = (target: EventTarget) => {
		const el = (target as HTMLElement).closest<HTMLElement>("[data-c]");
		const r = Number(el?.closest("tr")?.dataset.r);
		return el && !Number.isNaN(r) ? { r, c: Number(el.dataset.c) } : null;
	};
	const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
		const from = at(e.target);
		if (!from) return;
		let { r, c } = from;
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
	const onFocus = (e: { target: EventTarget }) => {
		const to = at(e.target);
		if (to) setCur([to.r, to.c]);
	};
	return { stop: (r: number, c: number): Stop => ({ "data-c": c, tabIndex: r === ar && c === ac ? 0 : -1 }), keys: { onKeyDown, onFocus } };
}
