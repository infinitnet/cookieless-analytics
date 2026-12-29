// Browser check of the report tables, over the bundle and the synthetic API of capture-wiki-shots.mjs:
//   CHROME_PATH=/path/to/chrome OUT=/tmp/tables node scripts/dev/capture-wiki-shots.mjs --tables
// In dark and light at 1440 and 390 px, with and without change marks: the Overview previews (a name and two figures)
// show every column whole, also with the longest counts, and so does a dashboard table tile one column wide (a name and
// three figures) at 1440. No page scrolls sideways. A table with more columns than fit scrolls inside its box; the check
// prints how much of it is out of view.
// Returns the failures; writes the screenshots to `out`.
import { join } from "node:path";

const Q = "from=2026-06-03&to=2026-06-30&cmp=previous";
const SHORT = [
	["/", "", {}, 6],
	["/dashboards", "&d=abcdefabcdef", { tile: "1" }, 1],
];
const REPORTS = [
	["/pages", ""],
	["/pages", "&tab=entry"],
	["/pages", "&tab=exit"],
	["/sources", ""],
	["/sources", "&tab=campaigns"],
	["/audience", ""],
	["/behavior", ""],
	["/behavior", "&tab=goals"],
	["/behavior", "&tab=funnels"],
	["/behavior", "&tab=journeys"],
	["/behavior", "&tab=outbound"],
	["/revenue", ""],
	["/links", ""],
	["/satisfaction", ""],
	["/search", "&tab=queries"],
];

export async function tablesCheck({ browser, url, out, settings }) {
	const failed = [];
	for (const mode of ["dark", "light"])
		for (const width of [1440, 390])
			for (const marks of [true, false]) {
				const at = `${mode} ${width} ${marks ? "with marks" : "without marks"}`;
				const check = (what, pass, got) => {
					console.log(`${pass ? "ok  " : "FAIL"} ${at} ${what}${pass ? "" : `: ${JSON.stringify(got)}`}`);
					if (!pass) failed.push(`${at} ${what}`);
				};
				const ctx = await browser.newContext({ viewport: { width, height: 900 }, deviceScaleFactor: 2, colorScheme: mode });
				// Colors change no width: the longer reports are read once per width.
				for (const [page, extra, params, previews] of [...SHORT, ...(mode === "dark" ? REPORTS : [])]) {
					const pg = await ctx.newPage();
					pg.on("pageerror", (e) => failed.push(`${at} ${page}${extra} page error: ${e.message}`));
					await pg.clock.setFixedTime(new Date("2026-06-30T12:00:00Z"));
					await pg.addInitScript((s) => {
						window.__SETTINGS_GET__ = s;
					}, settings);
					await pg.goto(`${url}/?${new URLSearchParams({ page, mode, q: `${Q}${marks ? "" : "&ct=0"}${extra}`, ...params })}`);
					await pg.waitForTimeout(700);
					const read = () =>
						pg.evaluate(() => ({
							overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
							marked: document.querySelectorAll(".ca-table-scroll button.ca-delta").length,
							tables: [...document.querySelectorAll(".ca-table > .ca-table-scroll")].map((b) => ({
								name: b.querySelector("table").getAttribute("aria-label"),
								box: b.clientWidth,
								cut: b.scrollWidth - b.clientWidth,
								first: b.querySelector("tbody td").offsetWidth,
								head: b.querySelector("thead").offsetHeight,
							})),
						}));
					const r = await read();
					check(`${page}${extra}: no horizontal page overflow`, r.overflow <= 0, r.overflow);
					console.log(`     ${at} ${page}${extra}: ${r.tables.map((t) => `${t.name} ${t.cut} of ${t.box + t.cut} px out of view, head ${t.head}, name ${t.first}`).join("; ")}`);
					// A name and three figures are wider than a phone. A dashboard opens with its own comparison, whatever the link says.
					if (previews && (page === "/" || width === 1440)) {
						const name = page === "/" ? "Overview" : "one column tile";
						check(`${name}: every column whole`, r.tables.length === previews && r.marked > 0 === (marks || page !== "/") && r.tables.every((t) => t.cut <= 0), r);
						await pg.screenshot({ path: join(out, `tables-${page === "/" ? "overview" : "tile"}-${mode}-${width}${marks ? "-marks" : ""}.png`), fullPage: true });
						if (page === "/") {
							// The longest count a table prints; from 100,000 on it is short (123.5K).
							const figure = "99,999";
							await pg.evaluate((f) => {
								for (const td of document.querySelectorAll(".ca-table-scroll td.ca-num")) for (const n of td.childNodes) if (n.nodeType === 3 && /^[\d,]+$/.test(n.textContent)) n.textContent = f;
							}, figure);
							const big = await read();
							check(`${name}: figures of ${figure} still fit`, big.tables.every((t) => t.cut <= 0), big.tables);
						}
					}
					await pg.close();
				}
				await ctx.close();
			}
	return failed;
}
