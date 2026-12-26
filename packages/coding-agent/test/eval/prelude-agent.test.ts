import { afterEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import * as vm from "node:vm";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	registerArtifactsDir,
	resetRegisteredArtifactDirsForTests,
} from "@oh-my-pi/pi-coding-agent/internal-urls/registry-helpers";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { AsyncJobManager } from "../../src/async";
import { runEvalCancel, runEvalStatus, runEvalWait } from "../../src/eval/handle-bridge";
import { createHelpers } from "../../src/eval/js/shared/helpers";
import { callSessionTool } from "../../src/eval/js/tool-bridge";
import { AgentRegistry } from "../../src/registry/agent-registry";
import type { AgentSession } from "../../src/session/agent-session";
import { loadPrelude, type PreludeBridge } from "../helpers/prelude-sandbox";
import { fileToolSession } from "../helpers/Ucodingagen26";

/** Host side of the helpers' text writes, without a session to journal them. */
async function writeText(file: string, text: string): Promise<void> {
	await Bun.write(file, text);
}

/**
 * Runs the shipped JS prelude against a stubbed host bridge and returns an evaluator for prelude code
 * plus the bridge calls it made. Unknown bridge names fail loudly.
 */
function prelude(replies: Record<string, (args: Record<string, unknown>) => unknown>) {
	const calls: Array<{ name: string; args: unknown }> = [];
	const sandbox = loadPrelude(async (name, args) => {
		calls.push({ name, args });
		const reply = replies[name];
		if (!reply) throw new Error(`unexpected bridge call ${name}`);
		return reply(args);
	});
	const run = (code: string): Promise<unknown> => Promise.resolve(vm.runInContext(code, sandbox));
	return { sandbox, calls, run };
}

const agentReply =
	(id = "a-1", agent = "task") =>
	() => ({ id, agent });
const waitReply = (text: string) => () => ({ items: [{ status: "completed", text }] });

describe("eval js agent() handle", () => {
	it("returns an AgentHandle carrying the bridge id, agent name, and agent:// uri", async () => {
		const { calls, run } = prelude({ __agent__: agentReply("abc123") });
		expect(await run('agent("say hi", { label: "Greeter" }).then(h => ({ ...h }))')).toMatchObject({
			kind: "agent",
			id: "abc123",
			agent: "task",
			handle: "agent://abc123",
		});
		expect(calls).toEqual([{ name: "__agent__", args: { prompt: "say hi", label: "Greeter" } }]);
	});

	it("maps positional args onto named options in order", async () => {
		const { calls, run } = prelude({ __agent__: agentReply("legacy", "reviewer") });
		const schema = { type: "object", properties: { ok: { type: "boolean" } } };
		await run(
			`agent("scout", "reviewer", "Legacy", ${JSON.stringify(schema)}, true, false, true, "strict", ["read"])`,
		);
		expect(calls[0]?.args).toEqual({
			prompt: "scout",
			agent: "reviewer",
			label: "Legacy",
			schema,
			isolated: true,
			apply: false,
			merge: true,
			schemaMode: "strict",
			tools: ["read"],
		});
	});

	it("throws when the bridge omits the handle id", async () => {
		const { run } = prelude({ __agent__: () => ({ text: "lonely" }) });
		await expect(run('agent("x")')).rejects.toThrow("agent() did not return a handle");
	});

	it("parses wait() text as JSON only when a schema was given", async () => {
		const { run } = prelude({ __agent__: agentReply("id-9"), __wait__: waitReply('{"k":1}') });
		expect(await run('agent("emit", { schema: { type: "object" } }).then(h => h.wait())')).toEqual({ k: 1 });
		expect(await run('agent("emit").then(h => h.wait())')).toBe('{"k":1}');
	});

	// #10986: factories return immediately, so `const h = completion(...); await h.wait()` works un-awaited.
	it("exposes handle methods on the un-awaited factory result and waits on it as one handle", async () => {
		const { run } = prelude({
			__completion__: () => ({ id: "c-1" }),
			__agent__: agentReply("a-2"),
			__wait__: waitReply("OK"),
		});
		expect(await run('completion("Return OK", { model: "smol" }).wait()')).toBe("OK");
		expect(await run('wait(agent("go"))')).toEqual(["OK"]);
	});
});

describe("eval js wait() timeout (issue #12549)", () => {
	function waitPrelude() {
		const env = prelude({ __agent__: agentReply(), __wait__: waitReply("done") });
		const timeouts = () =>
			env.calls
				.filter(call => call.name === "__wait__")
				.map(call => (call.args as { timeoutMs?: number }).timeoutMs);
		return { ...env, timeouts };
	}

	it("treats positional timeouts as seconds and keeps the options-object form", async () => {
		const { calls, run, timeouts } = waitPrelude();
		expect(await run('agent("go").then(h => wait([h], 30))')).toEqual(["done"]);
		expect(calls.at(-1)?.args).toEqual({ items: [{ kind: "agent", id: "a-1" }], timeoutMs: 30_000 });
		// Each handle caches its result after the first wait, so use one per call.
		expect(await run('agent("resolved").then(h => h.wait(45))')).toBe("done");
		expect(await run('agent("pending").wait(5)')).toBe("done");
		await run('agent("first").then(h => wait([h], { timeout: 10 }))');
		await run('agent("second").then(h => h.wait({ timeout: 2 }))');
		expect(timeouts()).toEqual([30_000, 45_000, 5_000, 10_000, 2_000]);
	});

	it.each([
		'agent("x").then(h => wait([h], { timeout: 10 }, true))',
		'agent("x").then(h => h.wait({ timeout: 1 }, 2))',
		'agent("x").wait({ timeout: 1 }, 2)',
	])("rejects mixing an options object with positional args: %s", async code => {
		const { run, timeouts } = waitPrelude();
		// The sandbox has its own TypeError constructor, so match on the message.
		await expect(run(code)).rejects.toThrow(/do not mix both forms/);
		expect(timeouts()).toEqual([]);
	});

	it("caches settled sibling results and failures before throwing TimeoutError for a running handle", async () => {
		let nextId = 0;
		let waitCalls = 0;
		const { calls, run } = prelude({
			__agent__: () => ({ id: `a-${++nextId}`, agent: "task" }),
			__wait__: () => {
				waitCalls++;
				return {
					items: [
						{ kind: "agent", id: "a-1", status: "running" },
						{ kind: "agent", id: "a-2", status: "completed", text: "fast-done" },
						{ kind: "agent", id: "a-3", status: "failed", error: "boom" },
						{ kind: "agent", id: "a-4", status: "cancelled", error: "stopped" },
					],
				};
			},
		});
		const result = await run(`(async () => {
			const slow = await agent("slow");
			const fast = await agent("fast");
			const failed = await agent("failed");
			const cancelled = await agent("cancelled");
			let timeoutName;
			try {
				await wait([slow, fast, failed, cancelled], { timeout: 0.05 });
			} catch (error) {
				timeoutName = error.name;
			}
			const cached = await wait([fast, failed, cancelled], { raiseErrors: false });
			let singleError;
			try {
				await failed.wait();
			} catch (error) {
				singleError = error.message;
			}
			return {
				timeoutName,
				cached: [cached[0], cached[1].message, cached[2].message],
				singleError,
			};
		})()`);
		expect(result).toEqual({
			timeoutName: "TimeoutError",
			cached: ["fast-done", "boom", "stopped"],
			singleError: "boom",
		});
		expect(waitCalls).toBe(1);
		expect(calls.filter(call => call.name === "__wait__")).toHaveLength(1);
	});

	it("does not cache synthetic unresolved handle errors", async () => {
		let waitCalls = 0;
		const { run } = prelude({
			__agent__: () => ({ id: "a-1", agent: "task" }),
			__wait__: () => {
				waitCalls++;
				return waitCalls === 1
					? {
							items: [
								{
									kind: "agent",
									id: "a-1",
									status: "failed",
									error: "unknown agent handle a-1",
									unresolved: true,
								},
							],
						}
					: { items: [{ kind: "agent", id: "a-1", status: "completed", text: "recovered" }] };
			},
		});
		const result = await run(`(async () => {
			const handle = await agent("flaky");
			const first = await wait([handle], { raiseErrors: false });
			const second = await wait([handle]);
			return { first: first[0].message, second };
		})()`);
		expect(result).toEqual({ first: "unknown agent handle a-1", second: ["recovered"] });
		expect(waitCalls).toBe(2);
	});

	it("forwards raiseErrors: false and keeps per-handle failure snapshots alongside sibling results", async () => {
		const { calls, run } = prelude({
			__agent__: () => ({ id: "ok-1", agent: "task" }),
			__wait__: () => ({
				items: [
					{ kind: "agent", id: "missing", status: "failed", error: "unknown agent handle missing" },
					{ kind: "agent", id: "ok-1", status: "completed", text: "ok" },
				],
			}),
		});
		const result = await run(`(async () => {
			const ok = await agent("ok");
			const values = await wait(["missing", ok], { raiseErrors: false });
			return [values[0].message, values[1]];
		})()`);
		expect(result).toEqual(["unknown agent handle missing", "ok"]);
		expect(calls.at(-1)).toEqual({
			name: "__wait__",
			args: {
				items: [
					{ kind: "agent", id: "missing" },
					{ kind: "agent", id: "ok-1" },
				],
				raiseErrors: false,
			},
		});
	});

	it("returns settled turn-1 results when a keep-alive agent reactivates while a sibling is still running", async () => {
		const manager = new AsyncJobManager({});
		try {
			const session = fileToolSession(process.cwd(), { asyncJobManager: manager, getAgentId: () => "Main" });
			const releaseFirst = Promise.withResolvers<string>();
			const releaseSecond = Promise.withResolvers<string>();
			const releaseTurn2 = Promise.withResolvers<string>();
			manager.register("task", "first", () => releaseFirst.promise, {
				id: "first",
				ownerId: "Main",
				agentId: "first",
			});
			manager.register("task", "second", () => releaseSecond.promise, {
				id: "second",
				ownerId: "Main",
				agentId: "second",
			});
			const firstTurn1 = manager.getJob("first")!;
			const waitEntered = Promise.withResolvers<void>();

			let spawned = 0;
			const ids = ["first", "second"];
			const { run } = prelude({
				__agent__: () => ({ id: ids[spawned++]!, agent: "task" }),
				__wait__: args => {
					waitEntered.resolve();
					return runEvalWait(args, { session });
				},
			});

			const cellPromise = run(
				'Promise.all([agent("first"), agent("second")]).then(([a, b]) => wait([a, b], { raiseErrors: false }))',
			);
			await waitEntered.promise;
			releaseFirst.resolve("turn-1");
			await firstTurn1.promise;
			manager.evictCompletedJobs({ ownerId: "Main" });
			manager.register("task", "first", () => releaseTurn2.promise, {
				id: "first",
				ownerId: "Main",
				agentId: "first",
			});
			releaseSecond.resolve("second-done");

			expect(await cellPromise).toEqual(["turn-1", "second-done"]);
			expect(manager.isJobResultConsumed("second")).toBe(true);
			expect(manager.isDeliverySuppressed("first")).toBe(false);
			releaseTurn2.resolve("turn-2");
		} finally {
			await manager.dispose();
		}
	});

	it.each(["fast-first", "slow-first"] as const)(
		"keeps the original assignment's answer on retry after timeout, eviction, and id reuse (%s)",
		async order => {
			const manager = new AsyncJobManager({});
			try {
				const session = fileToolSession(process.cwd(), { asyncJobManager: manager, getAgentId: () => "Main" });
				const releaseSlow = Promise.withResolvers<string>();
				manager.register("task", "fast", async () => "turn-1", {
					id: "fast",
					ownerId: "Main",
					agentId: "fast",
				});
				manager.register("task", "slow", () => releaseSlow.promise, {
					id: "slow",
					ownerId: "Main",
					agentId: "slow",
				});
				await manager.getJob("fast")?.promise;

				let spawned = 0;
				const ids = ["fast", "slow"];
				const { calls, run } = prelude({
					__agent__: () => ({ id: ids[spawned++]!, agent: "task" }),
					__wait__: args => runEvalWait(args, { session }),
					__status__: args => runEvalStatus(args, { session }),
					__cancel__: args => runEvalCancel(args, { session }),
				});

				await run(
					'Promise.all([agent("fast"), agent("slow")]).then(([f, s]) => { globalThis.f = f; globalThis.s = s; })',
				);
				const pair = order === "fast-first" ? "[globalThis.f, globalThis.s]" : "[globalThis.s, globalThis.f]";
				await expect(run(`wait(${pair}, { timeout: 0 })`)).rejects.toThrow("agent handle slow is still running");

				// After eviction, reuse "fast" for a follow-up assignment and finish both.
				expect(manager.evictCompletedJobs({ ownerId: "Main" })).toBe(1);
				manager.register("task", "fast", async () => "turn-2", {
					id: "fast",
					ownerId: "Main",
					agentId: "fast",
				});
				await manager.getJob("fast")?.promise;
				releaseSlow.resolve("slow-done");
				await manager.getJob("slow")?.promise;

				const retried = await run(`wait(${pair})`);
				expect(retried).toEqual(order === "fast-first" ? ["turn-1", "slow-done"] : ["slow-done", "turn-1"]);
				const waitCalls = calls.filter(call => call.name === "__wait__");
				expect(waitCalls).toHaveLength(2);
				expect((waitCalls[1]!.args as { items: Array<{ id: string }> }).items.map(item => item.id)).toEqual([
					"slow",
				]);
				expect(manager.isJobResultConsumed("slow")).toBe(true);
				expect(manager.isJobResultConsumed("fast")).toBe(false);
				expect(manager.isDeliverySuppressed("fast")).toBe(false);

				// Even while a third turn is running under the same id, the original handle still reflects turn 1.
				manager.evictCompletedJobs({ ownerId: "Main" });
				const releaseTurn3 = Promise.withResolvers<string>();
				manager.register("task", "fast", () => releaseTurn3.promise, {
					id: "fast",
					ownerId: "Main",
					agentId: "fast",
				});
				expect(await run("globalThis.f.status()")).toBe("completed");
				expect(await run("globalThis.f.cancel()")).toBe(false);
				expect(manager.getJob("fast")?.status).toBe("running");
				releaseTurn3.resolve("turn-3");
			} finally {
				await manager.dispose();
			}
		},
	);

	it("controls the registered jobId while keeping the agent name for handle links and messages", async () => {
		const manager = new AsyncJobManager({});
		try {
			const session = fileToolSession(process.cwd(), { asyncJobManager: manager, getAgentId: () => "Main" });
			const releaseFollowUp = Promise.withResolvers<string>();
			const releaseSecond = Promise.withResolvers<string>();
			manager.register("task", "Review", () => releaseFollowUp.promise, {
				id: "Review-2",
				ownerId: "Main",
				agentId: "Review",
			});
			const secondJobId = manager.register("task", "Review-2", () => releaseSecond.promise, {
				id: "Review-2",
				ownerId: "Main",
				agentId: "Review-2",
			});
			expect(secondJobId).toBe("Review-2-2");
			const secondGen = manager.getJob(secondJobId)!.generation;
			const messages: Array<Record<string, unknown>> = [];

			const { run } = prelude({
				__agent__: () => ({ id: "Review-2", agent: "task", jobId: secondJobId, generation: secondGen }),
				__status__: args => runEvalStatus(args, { session }),
				__cancel__: args => runEvalCancel(args, { session }),
				__wait__: args => runEvalWait(args, { session }),
				write: args => {
					messages.push(args);
					return { text: "sent" };
				},
			});

			const summary = await run(`(async () => {
				const h = await agent("second", { label: "Review" });
				await h.send("note");
				const cancelled = await h.cancel();
				return { id: h.id, handle: h.handle, cancelled, status: await h.status() };
			})()`);
			expect(summary).toEqual({ id: "Review-2", handle: "agent://Review-2", cancelled: true, status: "cancelled" });
			expect(messages).toEqual([{ path: "agent://Review-2", content: "note", i: "Messaging agent" }]);
			expect(manager.getJob("Review-2")?.status).toBe("running");
			expect(manager.getJob("Review-2-2")?.status).toBe("cancelled");
			releaseSecond.resolve("stopped");
			releaseFollowUp.resolve("follow-up-done");
		} finally {
			await manager.dispose();
		}
	});
});

describe("eval js read() URI delegation", () => {
	it("asks delegated URI paths for raw content, with line selectors", async () => {
		const { sandbox, calls, run } = prelude({ read: () => ({ text: "resource contents" }) });
		sandbox.__omp_helpers__ = { hasRoot: () => false };

		expect(await run(`read("skill://demo/notes.md", { offset: 10, limit: 5 })`)).toBe("resource contents");
		await run(`read("skill://demo/notes.md")`);
		expect(calls).toEqual([
			{ name: "read", args: { path: "skill://demo/notes.md:raw:10-14" } },
			{ name: "read", args: { path: "skill://demo/notes.md:raw" } },
		]);
	});

	it("rejects write() when the write tool reports a failed delivery", async () => {
		const failed = "Failed: Lemmas is not running. ENOENT: no such file or directory";
		const { sandbox, run } = prelude({ write: () => ({ text: failed, details: {}, isError: true }) });
		sandbox.__omp_helpers__ = { hasRoot: () => false };

		await expect(run(`write("agent://Lemmas", "resume")`)).rejects.toThrow(
			`write() to agent://Lemmas failed: ${failed}`,
		);
	});

	it("reads a large spill local://<N>.log from the injected root without the read tool", async () => {
		// Over the 50 KB a bare `:raw` read through the read tool inlines, with a line wider than any column cap.
		const largeSpill = ["head", "w".repeat(60_000), ...Array.from({ length: 3000 }, (_, i) => `row ${i}`), ""].join(
			"\n",
		);
		using tmp = TempDir.createSync("eval-prelude-spill-");
		await Bun.write(tmp.join("7.log"), largeSpill);
		const { sandbox, calls, run } = prelude({});
		sandbox.__omp_helpers__ = createHelpers({
			cwd: () => process.cwd(),
			env: new Map(),
			localRoots: () => ({ local: tmp.path() }),
			writeText,
			emitStatus: () => {},
		});

		expect(await run(`read("local://7.log")`)).toBe(largeSpill);
		expect(await run(`read("local://7.log", { offset: 2, limit: 2 })`)).toBe(`${"w".repeat(60_000)}\nrow 0`);
		expect(calls).toEqual([]);
	});
});

it("sends an exact workpool model selector through the shipped helper", async () => {
	const { calls, run } = prelude({ __workpool__: () => ({ name: "chosen", agent: "scout", limit: 2 }) });
	await run('workpool("scout", { name: "chosen", model: "p/chosen:high" })');
	expect(calls).toEqual([
		{ name: "__workpool__", args: { op: "create", agent: "scout", name: "chosen", model: "p/chosen:high" } },
	]);
});

describe("eval js output() options (issue #17455)", () => {
	afterEach(() => {
		AgentRegistry.resetGlobalForTests();
		resetRegisteredArtifactDirsForTests();
	});

	// Over the 50 KB the read tool pages agent:// at, so only a verbatim read reaches the tail.
	const rows = Array.from({ length: 4000 }, (_, i) => `ROW ${i + 1} ${"x".repeat(20)}`);
	const scout = `${rows.join("\n")}\n`;

	/** The prelude behind the real eval bridge: schema validation, then the built-in read tool on agent://. */
	async function outputPrelude(tmp: TempDir) {
		const artifacts = tmp.join("artifacts");
		await Bun.write(path.join(artifacts, "Scout.md"), scout);
		await Bun.write(
			path.join(artifacts, "Report.md"),
			JSON.stringify({ files: [{ path: "a.ts" }, { path: "b.ts" }] }),
		);
		await Bun.write(path.join(artifacts, "Shell.md"), "\x1b[31mred\x1b[0m plain\n");
		await Bun.write(path.join(artifacts, "Wide.md"), `${"w".repeat(60_000)}\nlast\n`);
		registerArtifactsDir(artifacts);
		const session: ToolSession = {
			cwd: tmp.path(),
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			getArtifactsDir: () => artifacts,
			settings: Settings.isolated(),
		};
		const readTool = new ReadTool(session);
		session.getToolByName = name => (name === "read" ? (readTool as unknown as AgentTool) : undefined);
		const bridge: PreludeBridge = (name, args) => callSessionTool(name, args, { session });
		const sandbox = loadPrelude(bridge);
		sandbox.__omp_helpers__ = createHelpers({
			cwd: () => tmp.path(),
			env: new Map(),
			localRoots: () => ({}),
			writeText,
			emitStatus: () => {},
		});
		return (code: string): Promise<unknown> => Promise.resolve(vm.runInContext(code, sandbox));
	}

	it("selects windows, queries JSON, and formats output", async () => {
		using tmp = TempDir.createSync("eval-prelude-output-");
		const out = await outputPrelude(tmp);

		expect(await out(`output("Scout", { offset: 3990, limit: 2 })`)).toBe(`${rows[3989]}\n${rows[3990]}`);
		expect(await out(`output("Scout")`)).toBe(scout);
		expect(await out(`output("Wide", { offset: 2, limit: 1 })`)).toBe("last");
		expect(await out(`output("Scout", "Shell", { limit: 1 })`)).toEqual([
			{ id: "Scout", content: rows[0] },
			{ id: "Shell", content: "\x1b[31mred\x1b[0m plain" },
		]);
		expect(await out(`output("Report", { query: ".files[1].path" })`)).toBe('"b.ts"');
		expect(await out(`output("Report", { query: ".files[5]" })`)).toBe("null");
		expect(await out(`output("Shell", { format: "stripped" })`)).toBe("red plain\n");
		expect(await out(`output("Scout", { format: "json", offset: 2, limit: 1 })`)).toEqual({
			id: "Scout",
			path: path.join(tmp.path(), "artifacts", "Scout.md"),
			line_count: 4000,
			char_count: scout.length,
			content: rows[1],
			range: { start_line: 2, end_line: 2, total_lines: 4000 },
		});
		for (const [code, error] of [
			[`output("Scout", { offset: 4001 })`, "Offset 4001 is beyond end of output (4000 lines) for Scout"],
			[`output("Scout", { query: ".x" })`, "Output Scout is not valid JSON"],
			[`output("Report", { query: ".files", limit: 1 })`, "query cannot be combined with offset/limit"],
		]) {
			await expect(out(code!)).rejects.toThrow(error);
		}
	});

	it("keeps the previous-run banner while the agent streams a follow-up, but queries the published data", async () => {
		using tmp = TempDir.createSync("eval-prelude-output-superseded-");
		const out = await outputPrelude(tmp);
		const registry = AgentRegistry.global();
		for (const id of ["Scout", "Report"]) {
			registry.register({
				id,
				displayName: id,
				kind: "sub",
				session: { isStreaming: true, runStartedAt: Date.now() } as AgentSession,
				status: "running",
			});
		}

		expect(await out(`output("Scout", { limit: 1 })`)).toContain("PREVIOUS run");
		expect(await out(`output("Report", { query: ".files[0].path" })`)).toBe('"a.ts"');
		registry.setStatus("Scout", "idle");
		expect(await out(`output("Scout")`)).toBe(scout);
	});
});
