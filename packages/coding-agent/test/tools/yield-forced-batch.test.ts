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
	) {
		const owner: { session?: AgentSession } = {};
		const { session } = harness.create({
			tools: [makeYield(toolSession(owner, itemCount))],
			mock: { responses: responses.map(content => ({ content })) },
			agent: { getToolContext: toolContext },
		});
		owner.session = session;
		session.forcedFinalYield = true;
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

	it.each([
		["by the tool", false],
		["before it reaches the tool", true],
	])(
		"keeps an accepted key reserved when a bridged call sent again under the same id is refused %s",
		async (_where, blocked) => {
			class BlockRepeat extends YieldTool {
				#runs = 0;
				override async execute(...args: Parameters<YieldTool["execute"]>) {
					if (blocked && args[0] === "a" && ++this.#runs === 2) throw new Error("blocked by a tool_call hook");
					return super.execute(...args);
				}
			}
			const owner: { session?: AgentSession } = {};
			const yieldTool = new BlockRepeat(toolSession(owner, 2));
			const { session } = harness.create({ tools: [yieldTool], agent: { getToolContext: toolContext } });
			owner.session = session;
			const handlers = new CursorExecHandlers({
				cwd: harness.cwd,
				tools: new Map([["yield", yieldTool]]),
				emitEvent: event => session.agent.emitExternalEvent(event),
			});
			const send = (toolCallId: string, key: number) =>
				handlers.mcp({
					name: "yield",
					toolName: "yield",
					providerIdentifier: "pi-agent",
					toolCallId,
					args: { key, data: "one" },
					rawArgs: {},
				});
			expect((await send("a", 1)).isError).toBe(false);
			expect((await send("a", 1)).isError).toBe(true);
			expect((await send("b", 1)).isError).toBe(true);
		},
	);

	it("keeps a key reserved when its bridged call is sent again while the first is still in its hook", async () => {
		const reserved = Promise.withResolvers<void>();
		const hook = Promise.withResolvers<void>();
		class HoldFirst extends YieldTool {
			override async execute(...args: Parameters<YieldTool["execute"]>) {
				const result = await super.execute(...args);
				reserved.resolve();
				await hook.promise;
				return result;
			}
		}
		const owner: { session?: AgentSession } = {};
		const yieldTool = new HoldFirst(toolSession(owner, 2));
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
		const first = send("a");
		await reserved.promise;
		expect((await send("a")).isError).toBe(true);
		hook.resolve();
		expect((await first).isError).toBe(false);
		expect((await send("b")).isError).toBe(true);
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
						workPoolWorker: true,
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
