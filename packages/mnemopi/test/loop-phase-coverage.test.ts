import { Database, type Statement } from "bun:sqlite";
import { expect, it, spyOn } from "bun:test";
import { resetEmbeddingProviderForTests, setEmbeddingProviderForTests } from "@oh-my-pi/pi-mnemopi/core/embeddings";
import { Mnemopi } from "@oh-my-pi/pi-mnemopi/core/memory";
import { currentLoopPhase, TempDir } from "@oh-my-pi/pi-utils";
import { environment, owned } from "./helpers/Umnemopi1";

function watchSql() {
	const violations: { method: string; sql: string; stack: string | undefined }[] = [];
	const spies: { mockRestore(): void }[] = [];
	const wrapped = new WeakSet<Statement>();
	let active = true;
	let executions = 0;
	function record(method: string, sql: string): void {
		if (!active) return;
		executions++;
		if (!currentLoopPhase()?.startsWith("mnemopi.")) {
			violations.push({ method, sql, stack: new Error().stack?.split("\n").slice(1, 7).join("\n") });
		}
	}
	for (const method of ["query", "prepare"] as const) {
		const original = Database.prototype[method];
		spies.push(
			spyOn(Database.prototype, method).mockImplementation(function (
				this: Database,
				sql: string,
				...args: unknown[]
			) {
				const statement: Statement = Reflect.apply(original, this, [sql, ...args]);
				// Bun statement methods are instance-owned, and query() can return a cached instance.
				if (!wrapped.has(statement)) {
					wrapped.add(statement);
					for (const operation of ["all", "get", "run", "values", "iterate", "raw"] as const) {
						const execute = statement[operation];
						spies.push(
							spyOn(statement, operation).mockImplementation((...args: unknown[]) => {
								record(`Statement.${operation}`, sql);
								return Reflect.apply(execute, statement, args);
							}),
						);
					}
				}
				return statement;
			} as typeof original),
		);
	}
	for (const method of ["run", "exec"] as const) {
		const original = Database.prototype[method];
		spies.push(
			spyOn(Database.prototype, method).mockImplementation(function (
				this: Database,
				sql: string,
				...args: unknown[]
			) {
				record(`Database.${method}`, sql);
				return Reflect.apply(original, this, [sql, ...args]);
			} as typeof original),
		);
	}
	return {
		violations,
		get executions() {
			return executions;
		},
		pause(work: () => void) {
			active = false;
			try {
				work();
			} finally {
				active = true;
			}
		},
		[Symbol.dispose]() {
			for (const spy of spies.reverse()) spy.mockRestore();
		},
	};
}

it.each([false, true])("labels every SQLite execution in facade flows (polyphonic=%s)", async polyphonic => {
	using _settings = environment({
		MNEMOPI_POLYPHONIC_RECALL: undefined,
		MNEMOPI_ENHANCED_RECALL: undefined,
		MNEMOPI_PROACTIVE_LINKING: undefined,
	});
	using root = TempDir.createSync();
	const dbPath = root.join("mnemopi.db");
	let extractionCalls = 0;
	let consolidated = 0;
	setEmbeddingProviderForTests({
		async *embed(texts) {
			yield texts.map(() => [0.1, 0.2, 0.3]);
		},
		available: () => true,
	});
	try {
		using monitor = watchSql();
		{
			using control = new Database(":memory:");
			control.query("SELECT 1").get();
		}
		expect(monitor.violations.splice(0)).toHaveLength(1);
		{
			using memory = owned(
				new Mnemopi({
					dbPath,
					sessionId: "bank",
					channelId: "bank",
					proactiveLinking: true,
					polyphonicRecall: polyphonic,
					enhancedRecall: polyphonic,
					embeddings: { disabled: false, model: "loop-phase-test" },
					llm: {
						enabled: true,
						complete: () => {
							extractionCalls++;
							return '{"facts":["The user prefers invariant espresso"]}';
						},
					},
				}),
			);
			try {
				const query = "espresso launch checklist";
				const ids = ["belongs to Alice", "lives in the ops wiki", "covers rollback"].map(suffix =>
					memory.remember(`The ${query} ${suffix}`, { source: "test", extract: true, scope: "bank" }),
				);
				await memory.flushExtractions();
				expect((await memory.recall(query, 5)).map(row => row.id)).toContain(ids[0]);
				const options = { includeFacts: true, channelId: "bank" };
				const first = await memory.recallEnhanced(query, 5, options);
				expect(first.map(row => row.id)).toContain(ids[0]);
				if (polyphonic) {
					expect(await memory.recallEnhanced(query, 5, options)).toEqual(first);
					expect(memory.beam.caches.queryCache?.stats()).toMatchObject({ hits: 1, misses: 1 });
				}
				expect(memory.get(ids[0])).not.toBeNull();
				expect(memory.update(ids[0], "Alice owns the revised espresso launch checklist")).toBe(true);
				await memory.flushExtractions();
				expect(memory.forget(ids[2])).toBe(true);
				expect(memory.getStats().total_memories).toBe(2);
				monitor.pause(() => {
					memory.beam.db.run("UPDATE working_memory SET timestamp = '2000-01-01T00:00:00.000Z'");
				});
				consolidated = memory.sleep(false).items_consolidated ?? 0;
			} finally {
				await memory.flushExtractions();
			}
		}
		expect(monitor.executions).toBeGreaterThan(1);
		expect(currentLoopPhase()).toBeUndefined();
		expect(monitor.violations).toEqual([]);
	} finally {
		resetEmbeddingProviderForTests();
	}

	using db = new Database(dbPath, { readonly: true });
	expect(extractionCalls).toBe(3);
	expect(consolidated).toBeGreaterThan(0);
	expect(db.query("SELECT 1 FROM memory_embeddings LIMIT 1").get()).not.toBeNull();
	expect(
		db.query("SELECT 1 FROM facts WHERE object = 'The user prefers invariant espresso' LIMIT 1").get(),
	).not.toBeNull();
});
