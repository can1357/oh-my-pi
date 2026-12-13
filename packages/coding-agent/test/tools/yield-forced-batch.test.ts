import { describe, expect, it } from "bun:test";
import type { AgentToolContext, AgentToolUpdateCallback, ToolCallContext } from "@oh-my-pi/pi-agent-core";
import type { ToolCall } from "@oh-my-pi/pi-ai";
import { isRecord } from "@oh-my-pi/pi-utils";
import { CursorExecHandlers } from "@oh-my-pi/pi-coding-agent/cursor";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { type YieldDetails, YieldTool } from "@oh-my-pi/pi-coding-agent/tools/yield";
import { useSessionHarness } from "../helpers/agent-session-8";

function yieldCall(id: string, args: ToolCall["arguments"]): ToolCall {
	return { type: "toolCall", id, name: "yield", arguments: args };
}

describe("workpool yields under the forced last reminder", () => {
	const harness = useSessionHarness();

	/** Runs a forced session over `responses` and records each call's end and the request count. */
	async function runForced(
		itemCount: number,
		responses: ToolCall[][],
		makeYield: (tools: ToolSession) => YieldTool = tools => new YieldTool(tools),
		forced = true,
	) {
		const owner: { session?: AgentSession } = {};
		const { session } = harness.create({
			tools: [makeYield(toolSession(owner, itemCount))],
			mock: { responses: responses.map(content => ({ content })) },
			agent: { getToolContext: toolContext },
		});
		owner.session = session;
		session.forcedFinalYield = forced;
		const ends: Array<[string, boolean | undefined]> = [];
		let requests = 0;
		session.subscribe(event => {
			if (event.type === "tool_execution_end") ends.push([event.toolCallId, event.isError]);
			if (event.type === "message_start" && event.message.role === "assistant") requests++;
		});
		await session.prompt("go");
		return { ends, requests };
	}

	it("keeps a reservation when a later run reuses its call id for a call blocked before it executes", async () => {
		// Providers make call ids unique within one run only; reservations outlive the run.
		const owner: { session?: AgentSession } = {};
		const { session, agent } = harness.create({
			tools: [new YieldTool(toolSession(owner, 2))],
			mock: {
				responses: [
					[yieldCall("x", { key: 1, data: "one" })],
					["first run over"],
					// A hook blocks key 99, so this call never reaches the tool.
					[yieldCall("x", { key: 99, data: "bad" })],
					[yieldCall("z", { key: 1, data: "again" })],
					[yieldCall("w", { key: 2, data: "two" })],
				].map(content => ({ content })),
			},
			agent: { getToolContext: toolContext },
		});
		owner.session = session;
		const sessionHook = agent.beforeToolCall;
		agent.beforeToolCall = (ctx, signal) =>
			isRecord(ctx.args) && ctx.args.key === 99
				? { block: true, reason: "blocked by hook" }
				: sessionHook?.(ctx, signal);
		const ends: Array<[string, boolean | undefined]> = [];
		session.subscribe(event => {
			if (event.type === "tool_execution_end") ends.push([event.toolCallId, event.isError]);
		});
		await session.prompt("first run");
		session.forcedFinalYield = true;
		await session.prompt("second run");
		expect(ends).toEqual([
			["x", false],
			["x", true],
			["z", true],
			["w", false],
		]);
	});

	it("accepts every keyed yield of one message, then ends the run", async () => {
		const { ends, requests } = await runForced(2, [
			[yieldCall("a", { key: 1, data: "one" }), yieldCall("b", { key: 2, data: "two" })],
		]);
		expect(ends).toEqual([
			["a", false],
			["b", false],
		]);
		expect(requests).toBe(1);
	});

	it("keeps the run open across messages until every key is submitted", async () => {
		// A provider that cannot batch sends one yield per message.
		const { ends, requests } = await runForced(2, [
			[yieldCall("a", { key: 1, data: "one" })],
			[yieldCall("b", { key: 2, data: "two" })],
		]);
		expect(ends).toEqual([
			["a", false],
			["b", false],
		]);
		expect(requests).toBe(2);
	});

	it("keeps the first call of a message when it reaches the tool after its sibling", async () => {
		// Holds key 1 until key 2 has reached the tool, as a per-call interceptor judging one call's arguments would.
		class DelayedFirst extends YieldTool {
			readonly #secondArrived = Promise.withResolvers<void>();
			override async execute(
				toolCallId: string,
				params: unknown,
				signal?: AbortSignal,
				onUpdate?: AgentToolUpdateCallback<YieldDetails>,
				context?: AgentToolContext,
			) {
				if (isRecord(params) && params.key === 1) await this.#secondArrived.promise;
				if (isRecord(params) && params.key === 2) this.#secondArrived.resolve();
				return super.execute(toolCallId, params, signal, onUpdate, context);
			}
		}
		const { ends, requests } = await runForced(
			2,
			[[yieldCall("a", { key: 1, data: "one" }), yieldCall("b", { key: 2, data: "two" })]],
			tools => new DelayedFirst(tools),
		);
		expect(ends).toEqual([
			["b", false],
			["a", false],
		]);
		expect(requests).toBe(1);
	});

	/**
	 * Key 2 (call b) reaches the tool first; key 1 (call a) then counts b's reservation and completes the pool,
	 * while b's `tool_result` hook is still running. The hook ends after a has counted b, and `rejectB` decides
	 * whether it turns b into an error.
	 */
	function lateHookOnSibling(rejectB: boolean) {
		return class LateHookOnSibling extends YieldTool {
			readonly #bExecuted = Promise.withResolvers<void>();
			readonly #aCounted = Promise.withResolvers<void>();
			override async execute(
				toolCallId: string,
				params: unknown,
				signal?: AbortSignal,
				onUpdate?: AgentToolUpdateCallback<YieldDetails>,
				context?: AgentToolContext,
			) {
				if (toolCallId === "a") {
					await this.#bExecuted.promise;
					// The tool reserves synchronously when it starts, before its first await.
					const result = super.execute(toolCallId, params, signal, onUpdate, context);
					this.#aCounted.resolve();
					return result;
				}
				const result = await super.execute(toolCallId, params, signal, onUpdate, context);
				if (toolCallId !== "b") return result;
				this.#bExecuted.resolve();
				await this.#aCounted.promise;
				return rejectB ? { ...result, isError: true } : result;
			}
		};
	}
	const keysOneAndTwo = [yieldCall("a", { key: 1, data: "one" }), yieldCall("b", { key: 2, data: "two" })];

	it.each([
		["the forced last reminder", true],
		["a free-running turn", false],
	])("under %s, keeps the run open when a hook rejects a sibling the completing yield counted", async (_, forced) => {
		const LateHook = lateHookOnSibling(true);
		const { ends, requests } = await runForced(
			2,
			[keysOneAndTwo, [yieldCall("c", { key: 2, data: "two" })]],
			tools => new LateHook(tools),
			forced,
		);
		expect(ends).toEqual([
			["b", true],
			["a", false],
			["c", false],
		]);
		expect(requests).toBe(2);
	});

	it("completes the pool once a sibling the completing yield counted keeps its result", async () => {
		const LateHook = lateHookOnSibling(false);
		const { ends, requests } = await runForced(2, [keysOneAndTwo], tools => new LateHook(tools));
		expect(ends).toEqual([
			["b", false],
			["a", false],
		]);
		expect(requests).toBe(1);
	});

	it("stops a completing yield's wait on its sibling when the run is aborted", async () => {
		// b's hook outlasts the abort; a must not hold the run until it ends.
		const bHook = Promise.withResolvers<void>();
		const aCounted = Promise.withResolvers<void>();
		class SlowSiblingHook extends YieldTool {
			readonly #bExecuted = Promise.withResolvers<void>();
			override async execute(
				toolCallId: string,
				params: unknown,
				signal?: AbortSignal,
				onUpdate?: AgentToolUpdateCallback<YieldDetails>,
				context?: AgentToolContext,
			) {
				if (toolCallId === "a") {
					await this.#bExecuted.promise;
					const result = super.execute(toolCallId, params, signal, onUpdate, context);
					aCounted.resolve();
					return result;
				}
				const result = await super.execute(toolCallId, params, signal, onUpdate, context);
				this.#bExecuted.resolve();
				await bHook.promise;
				return result;
			}
		}
		const owner: { session?: AgentSession } = {};
		const { session } = harness.create({
			tools: [new SlowSiblingHook(toolSession(owner, 2))],
			mock: { responses: [{ content: keysOneAndTwo }] },
			agent: { getToolContext: toolContext },
		});
		owner.session = session;
		const ends: string[] = [];
		session.subscribe(event => {
			if (event.type !== "tool_execution_end") return;
			ends.push(`${event.toolCallId}:${event.isError}`);
			if (event.toolCallId === "a") bHook.resolve();
		});
		const run = session.prompt("go");
		await aCounted.promise;
		await session.abort();
		await run;
		// a ended on the abort while b was still in its hook; b's result landed only after.
		expect(ends).toEqual(["a:true", "b:false"]);
	});

	it("keeps the run open and accepts the resend when a hook turns a yield into an error", async () => {
		// What an extension's `tool_result` hook does to a call the tool accepted.
		class FlipFirstCall extends YieldTool {
			#flipped = false;
			override async execute(
				toolCallId: string,
				params: unknown,
				signal?: AbortSignal,
				onUpdate?: AgentToolUpdateCallback<YieldDetails>,
				context?: AgentToolContext,
			) {
				const result = await super.execute(toolCallId, params, signal, onUpdate, context);
				if (!isRecord(params) || params.key !== 1 || this.#flipped) return result;
				this.#flipped = true;
				return { ...result, isError: true };
			}
		}
		const { ends, requests } = await runForced(
			2,
			[
				[yieldCall("a", { key: 1, data: "one" }), yieldCall("b", { key: 2, data: "two" })],
				[yieldCall("c", { key: 1, data: "one" })],
			],
			tools => new FlipFirstCall(tools),
		);
		expect(ends).toEqual([
			["a", true],
			["b", false],
			["c", false],
		]);
		expect(requests).toBe(2);
	});

	it("accepts the resend when a hook turns a yield into an error and replaces its details", async () => {
		// The reservation is found by the call's id: the replaced details no longer name the item.
		class FlipAndWipeFirstCall extends YieldTool {
			#flipped = false;
			override async execute(
				toolCallId: string,
				params: unknown,
				signal?: AbortSignal,
				onUpdate?: AgentToolUpdateCallback<YieldDetails>,
				context?: AgentToolContext,
			) {
				const result = await super.execute(toolCallId, params, signal, onUpdate, context);
				if (!isRecord(params) || params.key !== 1 || this.#flipped) return result;
				this.#flipped = true;
				const wiped: YieldDetails = { status: "success" };
				return { ...result, isError: true, details: wiped };
			}
		}
		const { ends, requests } = await runForced(
			2,
			[
				[yieldCall("a", { key: 1, data: "one" }), yieldCall("b", { key: 2, data: "two" })],
				[yieldCall("c", { key: 1, data: "one" })],
			],
			tools => new FlipAndWipeFirstCall(tools),
		);
		expect(ends).toEqual([
			["a", true],
			["b", false],
			["c", false],
		]);
		expect(requests).toBe(2);
	});

	it("keeps a resend of the same key reserved when it lands between the rejection and its end event", async () => {
		// B takes key 1 again right after A's rejection released it; A's late release finds B as the owner and must leave it.
		class FlipFirstCallHoldSecond extends YieldTool {
			readonly #released = Promise.withResolvers<void>();
			#flipped = false;
			override async execute(
				toolCallId: string,
				params: unknown,
				signal?: AbortSignal,
				onUpdate?: AgentToolUpdateCallback<YieldDetails>,
				context?: AgentToolContext,
			) {
				if (toolCallId === "b") await this.#released.promise;
				const result = await super.execute(toolCallId, params, signal, onUpdate, context);
				if (toolCallId !== "a" || this.#flipped) return result;
				this.#flipped = true;
				return { ...result, isError: true };
			}
			override releaseRejected(toolCallId: string): void {
				super.releaseRejected(toolCallId);
				this.#released.resolve();
			}
		}
		const { ends, requests } = await runForced(
			2,
			[
				[yieldCall("a", { key: 1, data: "one" }), yieldCall("b", { key: 1, data: "again" })],
				[yieldCall("c", { key: 2, data: "two" })],
				[yieldCall("d", { key: 1, data: "third" })],
			],
			tools => new FlipFirstCallHoldSecond(tools),
		);
		expect(ends).toEqual([
			["a", true],
			["b", false],
			["c", false],
		]);
		expect(requests).toBe(2);
	});

	it("keeps the sibling's reservation when the tool itself rejects a duplicate key", async () => {
		// B repeats A's key and is rejected as already submitted; B never held the reservation, so its error releases nothing.
		const { ends, requests } = await runForced(2, [
			[yieldCall("a", { key: 1, data: "one" }), yieldCall("b", { key: 1, data: "again" })],
			[yieldCall("c", { key: 2, data: "two" })],
		]);
		expect(ends).toEqual([
			["a", false],
			["b", true],
			["c", false],
		]);
		expect(requests).toBe(2);
	});

	it("accepts the resend when a hook turns a bridged yield into an error", async () => {
		// Cursor runs tools through its bridge, which never passes the agent loop's after-tool hook; the
		// bridge's end event is the only place the flipped result shows.
		class FlipFirstCall extends YieldTool {
			#flipped = false;
			override async execute(
				toolCallId: string,
				params: unknown,
				signal?: AbortSignal,
				onUpdate?: AgentToolUpdateCallback<YieldDetails>,
				context?: AgentToolContext,
			) {
				const result = await super.execute(toolCallId, params, signal, onUpdate, context);
				if (this.#flipped) return result;
				this.#flipped = true;
				return { ...result, isError: true };
			}
		}
		const owner: { session?: AgentSession } = {};
		const yieldTool = new FlipFirstCall(toolSession(owner, 2));
		const { session } = harness.create({ tools: [yieldTool], agent: { getToolContext: toolContext } });
		owner.session = session;
		const handlers = new CursorExecHandlers({
			cwd: harness.cwd,
			tools: new Map([["yield", yieldTool]]),
			emitEvent: event => session.agent.emitExternalEvent(event),
		});
		const send = (toolCallId: string) =>
			handlers.mcp({
				name: "yield",
				toolName: "yield",
				providerIdentifier: "pi-agent",
				toolCallId,
				args: { key: 1, data: "one" },
				rawArgs: {},
			});
		expect((await send("a")).isError).toBe(true);
		expect((await send("b")).isError).toBe(false);
	});

	function toolContext(toolCall?: ToolCallContext): AgentToolContext {
		return {
			sessionManager: SessionManager.inMemory(harness.cwd),
			modelRegistry: harness.modelRegistry,
			model: undefined,
			isIdle: () => true,
			hasQueuedMessages: () => false,
			abort: () => {},
			toolCall,
		};
	}

	function toolSession(owner: { session?: AgentSession }, workPoolItems: number): ToolSession {
		return {
			cwd: harness.cwd,
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings: Settings.isolated({ "lsp.enabled": false, "edit.mode": "replace", "edit.enforceSeenLines": false }),
			...(workPoolItems > 0
				? {
						getWorkPoolYieldItems: () =>
							Array.from({ length: workPoolItems }, (_, i) => ({ id: `p#${i + 1}`, index: i + 1 })),
					}
				: {}),
			getAgentSession: () => owner.session,
		};
	}

	it("ends the run on the first yield of a non-workpool section", async () => {
		const owner: { session?: AgentSession } = {};
		const tools = toolSession(owner, 0);
		const { session } = harness.create({
			tools: [new YieldTool(tools)],
			mock: {
				responses: [
					{
						content: [yieldCall("a", { type: ["a"], data: "one" }), yieldCall("b", { type: ["b"], data: "two" })],
					},
				],
			},
			agent: { getToolContext: toolContext },
		});
		owner.session = session;
		session.forcedFinalYield = true;
		const ends: Array<[string, boolean | undefined]> = [];
		session.subscribe(event => {
			if (event.type === "tool_execution_end") ends.push([event.toolCallId, event.isError]);
		});
		await session.prompt("go");
		// The run ends on `a`, so the call after it is cancelled instead of running.
		expect(ends).toEqual([
			["a", false],
			["b", true],
		]);
	});
});
