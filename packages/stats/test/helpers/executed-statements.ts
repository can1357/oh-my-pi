import { Database, type SQLQueryBindings, type Statement } from "bun:sqlite";
import { spyOn } from "bun:test";

export interface ExecutedStatement {
	sql: string;
	params: SQLQueryBindings[];
}

/** Each execution (`run`, `get`, `all`) of a statement whose SQL matches `pattern`, made while `act` runs. */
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
	const spies = [
		spyOn(Database.prototype, "prepare").mockImplementation(function (this: Database, sql: string) {
			return trace(prepare.call(this, sql), sql);
		} as typeof prepare),
		spyOn(Database.prototype, "query").mockImplementation(function (this: Database, sql: string) {
			return trace(query.call(this, sql), sql);
		} as typeof query),
	];
	try {
		await act();
	} finally {
		for (const spy of spies) spy.mockRestore();
		for (const [statement, methods] of traced) Object.assign(statement, methods);
	}
	return executed;
}
