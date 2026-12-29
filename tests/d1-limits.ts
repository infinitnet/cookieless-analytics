/**
 * The D1 limits the test databases enforce besides the parameter count (`assertParams`): at most 5 terms in one
 * compound SELECT, at most 50 bytes in one LIKE or GLOB pattern, at most 100,000 bytes of SQL in one statement and at
 * most 100 result columns, each refused with D1's own error text.
 */
import { assertCompound } from "../src/db/compound.js";
import { MAX_LIKE_BYTES } from "../src/db/dialect.js";

export const LIKE_ERROR = "D1_ERROR: LIKE or GLOB pattern too complex: SQLITE_ERROR";
/** Bytes of SQL D1 allows in one statement. */
export const MAX_SQL_BYTES = 100_000;
/** Columns D1 allows in a table or a result. */
export const MAX_COLUMNS = 100;

const utf8 = new TextEncoder();
const tooLong = (v: unknown) => typeof v === "string" && utf8.encode(v).length > MAX_LIKE_BYTES;

/** Throws D1's error for a bound (`LIKE ?`, `LIKE lower(?)`) or literal LIKE or GLOB pattern over 50 bytes. */
export function assertLikePatterns(sql: string, params: readonly unknown[] = []): void {
	let n = 0;
	let quoted = false;
	for (let i = 0; i < sql.length; i++) {
		const c = sql[i];
		if (c === "'") quoted = !quoted;
		else if (c === "?" && !quoted) {
			if (/\b(LIKE|GLOB)\s+(lower\s*\(\s*)?$/i.test(sql.slice(Math.max(0, i - 32), i)) && tooLong(params[n])) throw new Error(LIKE_ERROR);
			n++;
		}
	}
	for (const m of sql.matchAll(/\b(?:LIKE|GLOB)\s+'((?:[^']|'')*)'/gi)) if (tooLong((m[1] as string).replace(/''/g, "'"))) throw new Error(LIKE_ERROR);
}

export interface D1LimitOptions {
	/**
	 * Refuse a compound SELECT of more than 5 terms with D1's own error (`too many terms in compound SELECT`), as D1
	 * does; better-sqlite3 has no such limit. On by default; off only for a baseline that runs the unchunked statement.
	 */
	compoundLimit?: boolean;
}

/** The text inside the parenthesis that opens at `open`, without its strings. */
function inside(sql: string, open: number): string {
	let depth = 0;
	for (let i = open; i < sql.length; i++) {
		if (sql[i] === "(") depth++;
		else if (sql[i] === ")" && --depth === 0) return sql.slice(open + 1, i);
	}
	return sql.slice(open + 1);
}

/**
 * D1's engine build of 2026-07-30 resolves no outer column in the ORDER BY of a subquery over `json_each`
 * (`(SELECT ... FROM json_each(s.hits) AS x ORDER BY s.started + ...)` fails with `no such column: s.started`), while
 * better-sqlite3 and later D1 builds do. Throws D1's error for such a statement.
 */
export function assertJsonEachOrder(sql: string): void {
	const text = sql.replace(/'(?:[^']|'')*'/g, "''");
	for (const m of text.matchAll(/\(\s*SELECT\b/gi)) {
		let body = inside(text, m.index);
		// Nested parentheses (expressions, deeper subqueries) keep their text only in the ORDER BY of this level.
		let depth = 0;
		let order = -1;
		for (let i = 0; i < body.length; i++) {
			if (body[i] === "(") depth++;
			else if (body[i] === ")") depth--;
			else if (!depth && /^ORDER BY\b/i.test(body.slice(i, i + 9))) order = i;
		}
		if (order < 0) continue;
		const own = /\bFROM\s+json_each\([^()]*\)\s+AS\s+(\w+)\s+(?:WHERE|ORDER)\b/i.exec(body.slice(0, order + 6))?.[1];
		if (!own) continue;
		body = body.slice(order);
		for (const c of body.matchAll(/\b([a-z_]\w*)\.(\w+)/gi)) if (c[1] !== own) throw new Error(`D1_ERROR: no such column: ${c[0]}: SQLITE_ERROR`);
	}
}

/** The compound, LIKE pattern, statement length and `json_each` ORDER BY limits of D1 on one statement. */
export function assertD1Limits(sql: string, params: readonly unknown[] = [], o: D1LimitOptions = {}): void {
	if (utf8.encode(sql).length > MAX_SQL_BYTES) throw new Error("D1_ERROR: statement too long: SQLITE_TOOBIG");
	if (o.compoundLimit !== false) assertCompound(sql);
	assertLikePatterns(sql, params);
	assertJsonEachOrder(sql);
}

/** Rows of a result with more columns than D1 allows are refused (D1 fails the statement). */
export function assertColumns<T>(rows: T[]): T[] {
	const first = rows[0];
	if (first && typeof first === "object" && Object.keys(first).length > MAX_COLUMNS) throw new Error("D1_ERROR: too many columns in result set: SQLITE_ERROR");
	return rows;
}
