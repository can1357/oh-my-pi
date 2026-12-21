import { type Changes, Database, type SQLQueryBindings, type Statement } from "bun:sqlite";
import { spyOn } from "bun:test";

export interface ExecutedStatement {
	sql: string;
	params: SQLQueryBindings[];
}

/**
 * Each execution of SQL matching `pattern` made while `act` runs: a statement's `run`, `get` or `all`, or the
 * database's own `run` or `exec`. A `run` or `exec` whose SQL has several `;`-separated parts, one of them matching,
 * throws, since Bun runs each of its statements and they would count as one.
 */
export async function executedStatements(pattern: RegExp, act: () => unknown): Promise<ExecutedStatement[]> {
	const executed: ExecutedStatement[] = [];
	// `query()` hands back its cached statement on each call, during `act` and after it; trace it once and
	// put its own methods back when `act` returns.
	const traced = new Map<Statement, Pick<Statement, "run" | "get" | "all">>();
	const trace = (statement: Statement, sql: string): Statement => {
		if (traced.has(statement) || !pattern.test(sql)) return statement;
		traced.set(statement, { run: statement.run, get: statement.get, all: statement.all });
		for (const method of ["run", "get", "all"] as const) {
			const original = statement[method].bind(statement) as (...params: SQLQueryBindings[]) => unknown;
			Object.assign(statement, {
				[method]: (...params: SQLQueryBindings[]) => {
					executed.push({ sql, params });
					return original(...params);
				},
			});
		}
		return statement;
	};
	const prepare = Database.prototype.prepare;
	const query = Database.prototype.query;
	// `run` and `exec` execute their SQL without handing out a statement to trace.
	const direct = (method: "run" | "exec") => {
		const original = Database.prototype[method] as (
			this: Database,
			sql: string,
			...params: SQLQueryBindings[]
		) => Changes;
		return spyOn(Database.prototype, method).mockImplementation(function (
			this: Database,
			sql: string,
			...params: SQLQueryBindings[]
		) {
			// A refusal, not a count: a `;` can also sit in a string literal or a trigger body, so a part need not be
			// a whole statement.
			const parts = sql.split(";").filter(part => part.trim() !== "");
			if (parts.length > 1 && parts.some(part => pattern.test(part))) {
				throw new Error(
					`executedStatements counts a direct ${method}() call as one statement, but Bun runs every \`;\`-separated statement in it: ${sql.trim().slice(0, 120)}`,
				);
			}
			if (pattern.test(sql)) executed.push({ sql, params });
			return original.call(this, sql, ...params);
		} as typeof Database.prototype.run);
	};
	const spies = [
		spyOn(Database.prototype, "prepare").mockImplementation(function (this: Database, sql: string) {
			return trace(prepare.call(this, sql), sql);
		} as typeof prepare),
		spyOn(Database.prototype, "query").mockImplementation(function (this: Database, sql: string) {
			return trace(query.call(this, sql), sql);
		} as typeof query),
		direct("run"),
		direct("exec"),
	];
	try {
		await act();
	} finally {
		for (const spy of spies) spy.mockRestore();
		for (const [statement, methods] of traced) Object.assign(statement, methods);
	}
	return executed;
}
