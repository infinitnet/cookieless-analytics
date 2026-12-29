// Browser check of the comparison a view opens with, over the bundle and the synthetic API of capture-wiki-shots.mjs:
//   CHROME_PATH=/path/to/chrome OUT=/tmp/compare node scripts/dev/capture-wiki-shots.mjs --compare
// At 1440 and 390 px: a fresh view shows changes on cards and chart and none in tables, "Changes in tables" adds them,
// a new browser session opens with that choice, and a link with a range and no `cmp` compares nothing.
// Returns the failures; writes the screenshots to `out`.
import { join } from "node:path";

const TABLES = ["pages", "sources", "channels", "countries", "devices", "goals"];

export async function compareCheck({ browser, url, out, settings }) {
	const failed = [];
	for (const width of [1440, 390]) {
		const ok = (what, pass, got) => {
			console.log(`${pass ? "ok  " : "FAIL"} ${width} ${what}${pass ? "" : `: ${JSON.stringify(got)}`}`);
			if (!pass) failed.push(`${width} ${what}`);
		};
		const ctx = await browser.newContext({ viewport: { width, height: 900 }, deviceScaleFactor: 1, colorScheme: "dark" });
		// Every page of the context shares local storage and has a session storage of its own, like a new browser tab.
		const open = async (q) => {
			const pg = await ctx.newPage();
			pg.on("pageerror", (e) => failed.push(`${width} page error: ${e.message}`));
			pg.on("console", (m) => m.type() === "error" && failed.push(`${width} console: ${m.text()}`));
			// The demo data ends on 30 June 2026; the default range follows the clock.
			await pg.clock.setFixedTime(new Date("2026-06-30T12:00:00Z"));
			await pg.addInitScript((s) => {
				window.__SETTINGS_GET__ = s;
			}, settings);
			await pg.goto(`${url}/?${new URLSearchParams({ page: "/", mode: "dark", q })}`);
			await pg.waitForTimeout(900);
			// On a small screen the header controls are behind their summary line.
			const toggle = pg.locator('.ca-head-toggle[aria-expanded="false"]');
			if (await toggle.isVisible()) await toggle.click();
			return pg;
		};
		const read = (pg) =>
			pg.evaluate((tables) => {
				const sent = {};
				for (const c of window.__CALLS__) if (c.route === "data/query") (sent[c.body.report] ??= new Set()).add(c.body.query.compare);
				const modes = (names) => [...new Set(names.flatMap((n) => [...(sent[n] ?? [])]))];
				return {
					search: location.search,
					cards: document.querySelectorAll(".ca-kpis .ca-delta").length,
					dashed: document.querySelectorAll("[data-compare]").length,
					marks: document.querySelectorAll("table .ca-delta").length,
					box: document.querySelector(".ca-daterange input[type=checkbox]")?.checked ?? null,
					range: [...document.querySelectorAll(".ca-compare-range")].map((e) => e.textContent).find((t) => t.startsWith("vs ")) ?? null,
					figures: modes(["overview", "timeseries"]),
					tables: modes(tables),
					overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
				};
			}, TABLES);
		const shot = async (pg, name) => {
			await pg.mouse.move(0, 0);
			await pg.screenshot({ path: join(out, `compare-${name}-${width}.png`), fullPage: true });
			await pg.locator(".ca-header").first().screenshot({ path: join(out, `compare-${name}-header-${width}.png`) });
		};

		const pg = await open("");
		let s = await read(pg);
		ok("fresh view: cards show changes", s.cards > 0, s);
		ok("fresh view: chart shows the comparison", s.dashed > 0, s);
		ok("fresh view: tables show none", s.marks === 0 && s.box === false, s);
		ok("fresh view: figures ask for previous, tables for none", s.figures.join() === "previous" && s.tables.join() === "none", s);
		ok("fresh view: URL carries cmp=previous and ct=0", s.search.endsWith("&cmp=previous&ct=0"), s);
		ok("fresh view: header names the compared days", s.range === "vs 2026-05-02 to 2026-05-31", s);
		ok("fresh view: no horizontal overflow", s.overflow <= 0, s);
		await shot(pg, "fresh");

		await pg.getByLabel("Changes in tables").click();
		await pg.waitForTimeout(600);
		s = await read(pg);
		ok("switch on: tables show changes", s.marks > 0 && s.box === true, s);
		ok("switch on: no horizontal overflow", s.overflow <= 0, s);
		await shot(pg, "tables");

		s = await read(await open(""));
		ok("new session: opens with the remembered choice", s.marks > 0 && s.box === true && s.tables.join() === "previous", s);

		s = await read(await open("from=2026-06-03&to=2026-06-30"));
		ok("range without cmp: no comparison", s.cards === 0 && s.marks === 0 && s.dashed === 0 && s.box === null && [...s.figures, ...s.tables].every((m) => m === "none"), s);
		await ctx.close();
	}
	return failed;
}
