import { describe, expect, it } from "bun:test";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { runEvalCancel, runEvalStatus, runEvalWait } from "@oh-my-pi/pi-coding-agent/eval/handle-bridge";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { TempDir } from "@oh-my-pi/pi-utils";
import { runPrelude } from "./run-prelude";

interface BridgeRequest {
	session: string;
	run: string;
	name: string;
	args: { path?: string } & Record<string, unknown>;
}

/** Runs `code` against a loopback tool bridge whose calls `respond` answers; returns output and bridge requests. */
async function withBridge(
	code: string,
	respond: (request: BridgeRequest) => unknown,
	env: Record<string, string> = {},
): Promise<{ output: string; requests: BridgeRequest[] }> {
	const requests: BridgeRequest[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: async request => {
			const body = (await request.json()) as BridgeRequest;
			requests.push(body);
			return Response.json({ ok: true, value: await respond(body) });
		},
	});
	try {
		// No inherited local:// root (an Eval cell running these tests has one); tests that want one pass it.
		const output = await runPrelude(code, {
			PI_EVAL_LOCAL_ROOTS: "{}",
			...env,
			PI_TOOL_BRIDGE_URL: server.url.toString(),
			PI_TOOL_BRIDGE_TOKEN: "test-token",
			PI_TOOL_BRIDGE_SESSION: "test-session",
		});
		return { output, requests };
	} finally {
		server.stop(true);
	}
}

const optionalInt = { anyOf: [{ type: "integer" }, { type: "null" }], default: null };

describe("python prelude", () => {
	it("infers eval tool schemas and replaces definitions by name", async () => {
		const result = await runPrelude(
			[
				"from typing import Annotated, Literal, Optional",
				"@tool",
				"def word_count(text: Annotated[str, 'Text to split'], sep: Literal[' ', ','] = ' ', limit: Optional[int] = None) -> dict:",
				'    """Count words in text."""',
				"    return {'count': len(text.split(sep))}",
				"first = __omp_tools__['word_count'].describe()",
				"@tool(name='word_count', description='Replacement')",
				"def replacement(text: str) -> dict:",
				"    return {'count': 1}",
				"print(json.dumps({'first': first, 'current': __omp_tools__['word_count'].describe(), 'defined': tool.defined()}, sort_keys=True))",
				"print(tool.undefine('word_count'), tool.defined())",
			].join("\n"),
			{},
		);
		const [json, undefined_] = result.trim().split("\n");
		const value = JSON.parse(json!);
		expect(value.first).toEqual({
			name: "word_count",
			description: "Count words in text.",
			parameters: {
				type: "object",
				properties: {
					text: { type: "string", description: "Text to split" },
					sep: { enum: [" ", ","], default: " " },
					limit: optionalInt,
				},
				required: ["text"],
				additionalProperties: false,
			},
		});
		expect(value.current.description).toBe("Replacement");
		expect(value.defined).toEqual(["word_count"]);
		expect(undefined_).toBe("True []");
	});

	it("infers tool schemas on Pythons without types.UnionType", async () => {
		// Python 3.9 has no types.UnionType. Hide it from the prelude's own `types` name (typing itself still
		// needs it on 3.10+), so any interpreter runs this case.
		const result = await runPrelude(
			[
				"from types import SimpleNamespace",
				"types = SimpleNamespace(**{k: v for k, v in vars(types).items() if k != 'UnionType'})",
				"from typing import Optional",
				"@tool",
				"def lookup(name: str, limit: Optional[int] = None) -> dict:",
				"    return {}",
				"print(json.dumps(__omp_tools__['lookup'].describe()['parameters'], sort_keys=True))",
			].join("\n"),
			{},
		);
		expect(JSON.parse(result)).toEqual({
			type: "object",
			properties: { name: { type: "string" }, limit: optionalInt },
			required: ["name"],
			additionalProperties: false,
		});
	});

	it("raises when a delegated write reports a failed delivery", async () => {
		const failed = "Failed: Lemmas is not running.";
		const { output } = await withBridge(
			["try:", '    write("agent://Lemmas", "resume")', "except RuntimeError as exc:", "    print(exc)"].join("\n"),
			() => ({ text: failed, details: {}, isError: true }),
		);
		expect(output).toBe(`write() to agent://Lemmas failed: ${failed}\n`);
	});

	it("stores a schema parse failure per handle in wait() and raises it only when asked", async () => {
		let completions = 0;
		const { output } = await withBridge(
			[
				'first = completion("bad", schema={"type": "object"})',
				'second = completion("good", schema={"type": "object"})',
				"try:",
				"    results = wait([first, second], raise_errors=False)",
				"    print('returned', type(results[0]).__name__, str(results[0]), results[1])",
				"except Exception as error:",
				"    print('escaped', type(error).__name__)",
				"try:",
				"    wait([first, second])",
				"except Exception as error:",
				"    print('raised', type(error).__name__, str(error))",
			].join("\n"),
			request => {
				if (request.name === "__completion__") return { id: `completion-${++completions}` };
				if (request.name !== "__wait__") throw new Error(`unexpected bridge call: ${request.name}`);
				const items = request.args.items as Array<{ id: string }>;
				return {
					items: items.map(item =>
						item.id === "completion-1"
							? { status: "completed", text: "plain text" }
							: { status: "completed", data: { ok: true } },
					),
				};
			},
		);
		// The parse failure belongs to the first slot; it must not abort the sibling's result.
		expect(output).toBe(
			[
				"returned JSONDecodeError Expecting value: line 1 column 1 (char 0) {'ok': True}",
				"raised JSONDecodeError Expecting value: line 1 column 1 (char 0)",
				"",
			].join("\n"),
		);
	});

	it("still raises a running handle's TimeoutError from wait() when raise_errors=False", async () => {
		const { output } = await withBridge(
			[
				'slow = completion("slow", schema={"type": "object"})',
				"try:",
				"    wait([slow], raise_errors=False)",
				"except TimeoutError as error:",
				"    print(type(error).__name__, str(error))",
			].join("\n"),
			request => {
				if (request.name === "__completion__") return { id: "completion-1" };
				if (request.name === "__wait__") return { items: [{ status: "running" }] };
				throw new Error(`unexpected bridge call: ${request.name}`);
			},
		);
		expect(output).toBe("TimeoutError completion handle completion-1 is still running\n");
	});

	it("caches settled sibling results and failures before raising TimeoutError for a running handle", async () => {
		let nextAgent = 0;
		let waitCalls = 0;
		const { output } = await withBridge(
			[
				'slow = agent("slow")',
				'fast = agent("fast")',
				'failed = agent("failed")',
				'cancelled = agent("cancelled")',
				"try:",
				"    wait([slow, fast, failed, cancelled], timeout=0.05)",
				"except TimeoutError as error:",
				"    print('timed_out', type(error).__name__)",
				"cached = wait([fast, failed, cancelled], raise_errors=False)",
				"print('cached', cached[0], type(cached[1]).__name__, str(cached[1]), type(cached[2]).__name__, str(cached[2]))",
				"try:",
				"    failed.wait()",
				"except Exception as error:",
				"    print('single', type(error).__name__, str(error))",
			].join("\n"),
			request => {
				if (request.name === "__agent__") return { id: `agent-${++nextAgent}`, agent: "task" };
				if (request.name === "__wait__") {
					waitCalls++;
					return {
						items: [
							{ kind: "agent", id: "agent-1", status: "running" },
							{ kind: "agent", id: "agent-2", status: "completed", text: "fast-done" },
							{ kind: "agent", id: "agent-3", status: "failed", error: "boom" },
							{ kind: "agent", id: "agent-4", status: "cancelled", error: "stopped" },
						],
					};
				}
				throw new Error(`unexpected bridge call: ${request.name}`);
			},
		);
		expect(output).toBe(
			"timed_out TimeoutError\ncached fast-done RuntimeError boom RuntimeError stopped\nsingle RuntimeError boom\n",
		);
		expect(waitCalls).toBe(1);
	});

	it("does not cache synthetic unresolved handle errors", async () => {
		let waitCalls = 0;
		const { output } = await withBridge(
			[
				'handle = agent("flaky")',
				"first = wait([handle], raise_errors=False)",
				"second = wait([handle])",
				"print(str(first[0]), second)",
			].join("\n"),
			request => {
				if (request.name === "__agent__") return { id: "a-1", agent: "task" };
				if (request.name === "__wait__") {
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
				}
				throw new Error(`unexpected bridge call: ${request.name}`);
			},
		);
		expect(output).toBe("unknown agent handle a-1 ['recovered']\n");
		expect(waitCalls).toBe(2);
	});

	it("forwards raiseErrors: false and keeps per-handle failure snapshots alongside sibling results", async () => {
		const { output, requests } = await withBridge(
			[
				'ok = agent("ok")',
				'values = wait(["missing", ok], raise_errors=False)',
				"print(type(values[0]).__name__, str(values[0]), values[1])",
			].join("\n"),
			request => {
				if (request.name === "__agent__") return { id: "ok-1", agent: "task" };
				if (request.name === "__wait__") {
					return {
						items: [
							{ kind: "agent", id: "missing", status: "failed", error: "unknown agent handle missing" },
							{ kind: "agent", id: "ok-1", status: "completed", text: "ok" },
						],
					};
				}
				throw new Error(`unexpected bridge call: ${request.name}`);
			},
		);
		expect(output).toBe("RuntimeError unknown agent handle missing ok\n");
		expect(requests.at(-1)?.args).toEqual({
			items: [
				{ kind: "agent", id: "missing" },
				{ kind: "agent", id: "ok-1" },
			],
			raiseErrors: false,
		});
	});

	it("appends line selectors to delegated URI paths", async () => {
		const { output, requests } = await withBridge(`print(await read("mcp://server/resource", 10, 5))`, () => ({
			text: "resource contents",
			details: { resolvedPath: "/tmp/resource.txt" },
		}));
		expect(output).toBe("resource contents\n");
		expect(requests).toEqual([
			{ session: "test-session", run: "run", name: "read", args: { path: "mcp://server/resource:raw:10-14" } },
		]);
	});

	it("reads a large spill local://<N>.log from the injected root without the read tool", async () => {
		// Over the 50 KB a bare `:raw` read inlines, with a line wider than any column cap and a trailing newline.
		const largeArtifact = [
			"head",
			"w".repeat(60_000),
			...Array.from({ length: 3000 }, (_, i) => `row ${i}`),
			"",
		].join("\n");
		using tmp = TempDir.createSync("omp-py-prelude-spill-");
		await Bun.write(tmp.join("local", "7.log"), largeArtifact);
		const out = tmp.join("out.txt");
		const { output, requests } = await withBridge(
			[
				`open(${JSON.stringify(out)}, "w", newline="").write(read("local://7.log"))`,
				`print(repr(read("local://7.log", offset=3, limit=2)))`,
			].join("\n"),
			() => ({ text: "from the read tool" }),
			{ PI_EVAL_LOCAL_ROOTS: JSON.stringify({ local: tmp.join("local") }) },
		);
		expect(await Bun.file(out).text()).toBe(largeArtifact);
		expect(output).toBe("'row 0\\nrow 1\\n'\n");
		expect(requests).toEqual([]);
	});

	it("bypasses discovered proxies for loopback bridge calls", async () => {
		let proxyRequests = 0;
		const proxy = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () => {
				proxyRequests++;
				return new Response("proxy intercepted", { status: 502 });
			},
		});
		try {
			const proxyUrl = proxy.url.toString();
			// urllib also reads macOS SystemConfiguration; environment injection is the hermetic equivalent.
			const { output } = await withBridge(
				[
					"async def main():",
					"    results = []",
					'    for path in ["one.ts", "two.ts", "three.ts"]:',
					'        results.append(await tool.read({"path": path}))',
					"    print(results)",
					"await main()",
				].join("\n"),
				request => request.args.path,
				{
					HTTP_PROXY: proxyUrl,
					http_proxy: proxyUrl,
					ALL_PROXY: proxyUrl,
					all_proxy: proxyUrl,
					NO_PROXY: "",
					no_proxy: "",
				},
			);
			expect(output).toBe("['one.ts', 'two.ts', 'three.ts']\n");
			expect(proxyRequests).toBe(0);
		} finally {
			proxy.stop(true);
		}
	});

	it("reads a bridged tool result's fields as attributes and names the fields a missing one could be", async () => {
		const { output } = await withBridge(
			[
				"r = await tool.grep({'pattern': 'x'})",
				"print(r.text, r['text'], r.details['matchCount'], json.dumps(r, sort_keys=True))",
				"try:",
				"    r.hasErrors",
				"except AttributeError as e:",
				"    print(e)",
			].join("\n"),
			() => ({ text: "a.ts:1:x", details: { matchCount: 1 } }),
		);
		expect(output).toBe(
			[
				'a.ts:1:x a.ts:1:x 1 {"details": {"matchCount": 1}, "text": "a.ts:1:x"}',
				"tool result has no 'hasErrors'; it has: text, details",
				"",
			].join("\n"),
		);
	});

	it("runs functions.<name> as the same host tool call as tool.<name>", async () => {
		const { output, requests } = await withBridge(
			"print(await functions.read({'path': 'a.ts'}))",
			request => `read ${request.args.path}`,
		);
		expect(output).toBe("read a.ts\n");
		expect(requests).toEqual([{ session: "test-session", run: "run", name: "read", args: { path: "a.ts" } }]);
	});

	it("forwards an exact workpool model selector and preserves omission through the real Python bridge", async () => {
		const { output, requests } = await withBridge(
			'_ = workpool("scout", model="p/chosen:high")\n_ = workpool("scout")',
			() => ({ name: "chosen", agent: "scout", limit: 2 }),
		);
		expect(output).toBe("");
		expect(requests.map(request => request.args)).toEqual([
			{ op: "create", agent: "scout", model: "p/chosen:high" },
			{ op: "create", agent: "scout" },
		]);
		expect(requests.every(request => request.name === "__workpool__")).toBe(true);
	});

	it("returns settled turn-1 results from wait() when a keep-alive agent reactivates mid-wait", async () => {
		const manager = new AsyncJobManager({});
		try {
			const session = { asyncJobManager: manager, getAgentId: () => "Main" } as Partial<ToolSession> as ToolSession;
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

			let spawned = 0;
			const ids = ["first", "second"];
			const { output } = await withBridge(
				[
					'first = agent("first")',
					'second = agent("second")',
					"print(json.dumps(wait([first, second], raise_errors=False)))",
				].join("\n"),
				async request => {
					if (request.name === "__agent__") return { id: ids[spawned++]!, agent: "task" };
					if (request.name !== "__wait__") throw new Error(`unexpected bridge call: ${request.name}`);
					const waited = runEvalWait(request.args, { session });
					releaseFirst.resolve("turn-1");
					await firstTurn1.promise;
					manager.evictCompletedJobs({ ownerId: "Main" });
					manager.register("task", "first", () => releaseTurn2.promise, {
						id: "first",
						ownerId: "Main",
						agentId: "first",
					});
					releaseSecond.resolve("second-done");
					return await waited;
				},
			);
			expect(output).toBe('["turn-1", "second-done"]\n');
			expect(manager.isJobResultConsumed("second")).toBe(true);
			expect(manager.isDeliverySuppressed("first")).toBe(false);
			releaseTurn2.resolve("turn-2");
		} finally {
			await manager.dispose();
		}
	});

	it("keeps the original assignment's answer on retry after timeout, eviction, and id reuse", async () => {
		for (const order of ["fast-first", "slow-first"] as const) {
			const manager = new AsyncJobManager({});
			try {
				const session = {
					asyncJobManager: manager,
					getAgentId: () => "Main",
				} as Partial<ToolSession> as ToolSession;
				const releaseSlow = Promise.withResolvers<string>();
				const releaseTurn3 = Promise.withResolvers<string>();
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
				let waitCount = 0;
				let slowConsumedAfterRetry: boolean | undefined;
				let followUpConsumedAfterRetry: boolean | undefined;
				let followUpSuppressedAfterRetry: boolean | undefined;
				const pair = order === "fast-first" ? "[fast, slow]" : "[slow, fast]";
				const { output, requests } = await withBridge(
					[
						'fast = agent("fast")',
						'slow = agent("slow")',
						"try:",
						`    wait(${pair}, timeout=0)`,
						"except TimeoutError as error:",
						"    print('timeout', str(error))",
						`print('retried', json.dumps(wait(${pair})))`,
						"print('status', fast.status, fast.cancel())",
					].join("\n"),
					async request => {
						if (request.name === "__agent__") return { id: ids[spawned++]!, agent: "task" };
						if (request.name === "__status__") return runEvalStatus(request.args, { session });
						if (request.name === "__cancel__") return runEvalCancel(request.args, { session });
						if (request.name !== "__wait__") throw new Error(`unexpected bridge call: ${request.name}`);
						waitCount += 1;
						if (waitCount === 1) {
							const firstWait = await runEvalWait(request.args, { session });
							manager.evictCompletedJobs({ ownerId: "Main" });
							manager.register("task", "fast", async () => "turn-2", {
								id: "fast",
								ownerId: "Main",
								agentId: "fast",
							});
							await manager.getJob("fast")?.promise;
							releaseSlow.resolve("slow-done");
							await manager.getJob("slow")?.promise;
							return firstWait;
						}
						const secondWait = await runEvalWait(request.args, { session });
						slowConsumedAfterRetry = manager.isJobResultConsumed("slow");
						followUpConsumedAfterRetry = manager.isJobResultConsumed("fast");
						followUpSuppressedAfterRetry = manager.isDeliverySuppressed("fast");
						manager.evictCompletedJobs({ ownerId: "Main" });
						manager.register("task", "fast", () => releaseTurn3.promise, {
							id: "fast",
							ownerId: "Main",
							agentId: "fast",
						});
						return secondWait;
					},
				);
				const expectedRetry = order === "fast-first" ? '["turn-1", "slow-done"]' : '["slow-done", "turn-1"]';
				expect(output).toBe(
					[
						"timeout agent handle slow is still running",
						`retried ${expectedRetry}`,
						"status completed False",
						"",
					].join("\n"),
				);
				const waitCalls = requests.filter(request => request.name === "__wait__");
				expect(waitCalls).toHaveLength(2);
				expect((waitCalls[1]!.args.items as Array<{ id: string }>).map(item => item.id)).toEqual(["slow"]);
				expect(slowConsumedAfterRetry).toBe(true);
				expect(followUpConsumedAfterRetry).toBe(false);
				expect(followUpSuppressedAfterRetry).toBe(false);
				expect(manager.getJob("fast")?.status).toBe("running");
				releaseTurn3.resolve("turn-3");
			} finally {
				await manager.dispose();
			}
		}
	});

	it("controls the registered jobId while keeping the agent name for handle links and messages", async () => {
		const manager = new AsyncJobManager({});
		try {
			const session = { asyncJobManager: manager, getAgentId: () => "Main" } as Partial<ToolSession> as ToolSession;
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

			const { output } = await withBridge(
				[
					'h = agent("second", label="Review")',
					'h.send("note")',
					"cancelled = h.cancel()",
					'print(json.dumps({"id": h.id, "handle": h.handle, "cancelled": cancelled, "status": h.status}))',
				].join("\n"),
				request => {
					if (request.name === "__agent__") {
						return { id: "Review-2", agent: "task", jobId: secondJobId, generation: secondGen };
					}
					if (request.name === "__status__") return runEvalStatus(request.args, { session });
					if (request.name === "__cancel__") return runEvalCancel(request.args, { session });
					if (request.name === "write") {
						messages.push(request.args);
						return { text: "sent" };
					}
					throw new Error(`unexpected bridge call: ${request.name}`);
				},
			);
			expect(JSON.parse(output.trim())).toEqual({
				id: "Review-2",
				handle: "agent://Review-2",
				cancelled: true,
				status: "cancelled",
			});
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
