// Browser check of the comparison a view opens with, over the bundle and the synthetic API of capture-wiki-shots.mjs:
//   CHROME_PATH=/path/to/chrome OUT=/tmp/compare node scripts/dev/capture-wiki-shots.mjs --compare
// At 1440 and 390 px: a fresh view shows changes on cards and chart and none in tables, "Changes in tables" adds them,
// a new browser session opens with that choice, and a link with a range and no `cmp` compares nothing.
// Then the marks of the tables, in dark and light at both widths: the digits of a column align, no short table is cut
// by its marks, and the previous value opens by keyboard, tap and mouse, whole and on screen.
// Returns the failures; writes the screenshots to `out`.
import { join } from "node:path";

const TABLES = ["pages", "sources", "channels", "countries", "devices", "goals"];
const Q = "from=2026-06-03&to=2026-06-30&cmp=previous";

export async function compareCheck({ browser, url, out, settings }) {
	const failed = [];
	const check = (at) => (what, pass, got) => {
		console.log(`${pass ? "ok  " : "FAIL"} ${at} ${what}${pass ? "" : `: ${JSON.stringify(got)}`}`);
		if (!pass) failed.push(`${at} ${what}`);
	};
	// Every page of a context shares local storage and has a session storage of its own, like a new browser tab.
	const opener = (ctx, at, mode) => async (q, page = "/") => {
		const pg = await ctx.newPage();
		pg.on("pageerror", (e) => failed.push(`${at} page error: ${e.message}`));
		pg.on("console", (m) => m.type() === "error" && failed.push(`${at} console: ${m.text()}`));
		// The demo data ends on 30 June 2026; the default range follows the clock.
		await pg.clock.setFixedTime(new Date("2026-06-30T12:00:00Z"));
		await pg.addInitScript((s) => {
			window.__SETTINGS_GET__ = s;
		}, settings);
		await pg.goto(`${url}/?${new URLSearchParams({ page, mode, q })}`);
		await pg.waitForTimeout(900);
		// On a small screen the header controls are behind their summary line.
		const toggle = pg.locator('.ca-head-toggle[aria-expanded="false"]');
		if (await toggle.isVisible()) await toggle.click();
		return pg;
	};

	for (const width of [1440, 390]) {
		const ok = check(width);
		const ctx = await browser.newContext({ viewport: { width, height: 900 }, deviceScaleFactor: 1, colorScheme: "dark" });
		const open = opener(ctx, width, "dark");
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
	for (const mode of ["dark", "light"]) for (const width of [1440, 390]) await marksCheck({ browser, out, mode, width, opener, ok: check(`${mode} ${width}`) });
	return failed;
}

/** The change marks of the tables in one color mode at one width. */
async function marksCheck({ browser, out, mode, width, opener, ok }) {
	const ctx = await browser.newContext({ viewport: { width, height: 900 }, deviceScaleFactor: 2, colorScheme: mode, hasTouch: true });
	const open = opener(ctx, `${mode} ${width}`, mode);
	const file = (name) => join(out, `marks-${name}-${mode}-${width}.png`);

	/** Per table: the spread of the right edges of its digits per marked column, the columns marked, and what its box cuts off. */
	const tables = (pg) =>
		pg.evaluate(() =>
			[...document.querySelectorAll(".ca-table-scroll > table")]
				.filter((t) => t.querySelector(".ca-change-slot"))
				.map((t) => {
					// A row without a mark has an empty slot: the second row plays one while the digits are measured.
					const gone = [...t.querySelectorAll("tbody tr:nth-child(2) button.ca-delta")];
					for (const b of gone) b.style.display = "none";
					const edges = {};
					for (const td of t.querySelectorAll("tbody td, tfoot td")) {
						const text = [...td.childNodes].find((n) => n.nodeType === 3 && n.textContent.trim());
						if (!text || !td.querySelector(".ca-change-slot")?.checkVisibility()) continue;
						const r = document.createRange();
						r.selectNodeContents(text);
						(edges[td.cellIndex] ??= []).push(r.getBoundingClientRect().right);
					}
					const row = Math.min(...[...t.querySelectorAll("tbody tr")].map((tr) => tr.getBoundingClientRect().height));
					for (const b of gone) b.style.display = "";
					const marks = [...t.querySelectorAll("td button.ca-delta")].filter((b) => b.checkVisibility());
					return {
						name: t.getAttribute("aria-label") ?? "All sites",
						spread: Object.fromEntries(Object.entries(edges).map(([c, v]) => [c, Math.max(...v) - Math.min(...v)])),
						marked: [...new Set(marks.map((b) => b.closest("td").cellIndex))],
						target: Math.min(...marks.map((b) => Math.min(b.offsetHeight, b.offsetWidth))),
						cut: t.parentElement.scrollWidth - t.parentElement.clientWidth,
						row,
					};
				}),
		);
	const report = async (pg, page, everyColumn) => {
		const t = await tables(pg);
		const overflow = await pg.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
		console.log(`     ${mode} ${width} ${page}: ${t.map((x) => `${x.name} marks ${x.marked.join("+")} cut ${x.cut}`).join("; ")}`);
		ok(`${page}: digits align in every marked column`, t.length > 0 && t.every((x) => Object.values(x.spread).every((d) => d < 0.1)), t);
		ok(`${page}: ${everyColumn ? "every column with changes is marked" : "one column is marked"}`, t.every((x) => (everyColumn ? x.marked.length > 1 : x.marked.length === 1)), t);
		ok(`${page}: marks are at least 24 px targets`, t.every((x) => x.target >= 24), t);
		ok(`${page}: no horizontal page overflow`, overflow <= 0, overflow);
		return t;
	};
	/** The open note: its text, and whether it is painted whole, on screen, over everything else. */
	const note = (pg) =>
		pg.evaluate(() => {
			const all = document.querySelectorAll(".ca-change-tip");
			const r = all[0]?.getBoundingClientRect();
			if (!r) return { open: 0 };
			const inside = r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight;
			const top = [[r.left + 4, r.top + 4], [r.right - 4, r.bottom - 4]].every(([x, y]) => all[0].contains(document.elementFromPoint(x, y)));
			return { open: all.length, text: all[0].textContent, inside, top, search: location.search };
		});
	const shows = (n) => n.open === 1 && /from [\d,]+/.test(n.text) && n.inside && n.top;

	// The same tables without marks: what their boxes cut off and how high their rows are.
	const bare = await open(`${Q}&ct=0`);
	const plain = await bare.evaluate(() =>
		Object.fromEntries(
			[...document.querySelectorAll(".ca-table-scroll > table[aria-label]")].map((t) => [
				t.getAttribute("aria-label"),
				{ cut: t.parentElement.scrollWidth - t.parentElement.clientWidth, row: Math.min(...[...t.querySelectorAll("tbody tr")].map((tr) => tr.getBoundingClientRect().height)) },
			]),
		),
	);
	await bare.close();
	console.log(`     ${mode} ${width} without marks: ${Object.entries(plain).map(([k, v]) => `${k} cut ${v.cut}`).join("; ")}`);

	const pg = await open(Q);
	const over = await report(pg, "Overview", false);
	const top = over.find((x) => x.name === "Top pages");
	if (width === 1440) ok("Top pages shows Pageviews whole", top?.cut === 0, top);
	ok("marks cut nothing more off a table", over.every((x) => x.cut <= plain[x.name].cut), { over, plain });
	const names = await pg.locator('table[aria-label="Top pages"]').ariaSnapshot();
	ok("screen readers get the previous value", /button "[+-][\d.]+% (better|worse), [+-][\d,]+, from [\d,]+"/.test(names), names);
	ok("marks keep the row height", over.every((x) => Math.abs(x.row - plain[x.name].row) < 0.6), { over, plain });
	await pg.mouse.move(0, 0);
	await pg.screenshot({ path: file("overview"), fullPage: true });

	// Keyboard: into the body of Top pages, one step to the first mark, one row down, Escape.
	const table = pg.locator('table[aria-label="Top pages"]');
	await table.locator("tbody [tabindex='0']").first().focus();
	await pg.keyboard.press("ArrowRight");
	await pg.waitForTimeout(100);
	const first = await note(pg);
	ok("keyboard: the first mark shows the previous value", shows(first), first);
	await pg.screenshot({ path: file("keyboard") });
	await pg.keyboard.press("ArrowDown");
	await pg.waitForTimeout(100);
	const second = await note(pg);
	ok("keyboard: the next row shows its own", shows(second) && second.text !== first.text, second);
	await pg.keyboard.press("Escape");
	ok("keyboard: Escape closes it", (await note(pg)).open === 0, await note(pg));

	// Touch: a tap opens it and adds no filter, a tap elsewhere closes it.
	const mark = table.locator("button.ca-delta").nth(3);
	await mark.tap();
	await pg.waitForTimeout(100);
	const tapped = await note(pg);
	ok("touch: a tap shows the previous value and filters nothing", shows(tapped) && tapped.search === first.search, tapped);
	await pg.screenshot({ path: file("touch") });
	await pg.locator('section:has(table[aria-label="Top pages"]) :is(h2, h3)').first().tap();
	ok("touch: a tap elsewhere closes it", (await note(pg)).open === 0, await note(pg));

	// Mouse: resting on a mark opens it, moving onto the note keeps it, leaving closes it.
	const b = await mark.boundingBox();
	await pg.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
	await pg.waitForTimeout(400);
	const hovered = await note(pg);
	ok("mouse: resting on a mark shows it", shows(hovered), hovered);
	await pg.mouse.move(b.x + b.width / 2, b.y - 8, { steps: 6 });
	ok("mouse: the note can be entered", (await note(pg)).open === 1, await note(pg));
	await pg.mouse.move(2, 2, { steps: 4 });
	ok("mouse: leaving closes it", (await note(pg)).open === 0, await note(pg));

	// The full report and the sites table have room for a mark in every column with changes on a wide screen.
	for (const [name, q, page] of [["pages", Q, "/pages"], ["sites", `${Q}&site=all`, "/"]]) {
		const p = await open(q, page);
		await report(p, name, width === 1440);
		await p.mouse.move(0, 0);
		await p.screenshot({ path: file(name), fullPage: true });
	}
	await ctx.close();
}
