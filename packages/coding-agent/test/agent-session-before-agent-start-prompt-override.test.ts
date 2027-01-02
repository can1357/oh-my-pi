// A per-turn system prompt from `before_agent_start` must reach the provider for the turn it
// prepares and not leak past it: even when a base-prompt rebuild (compaction, memory promotion,
// tool refresh, MM-TTL refresh) lands in the prompt window (#7755), and for a turn an idle
// `sendCustomMessage(..., { triggerTurn: true })` starts.
import { expect, it } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { useSessionHarness } from "./helpers/agent-session-9";

const OVERRIDE = "OVERRIDE-SYSTEM-PROMPT-LIFEOS_ROUTE";
const REBUILT_BASE = "REBUILT-BASE-WITH-TOOL-CATALOG";
const h = useSessionHarness({ openai: "test-key" });

function createSession(
	rebuiltBase = "base",
	beforeAgentStart: () => Promise<{ systemPrompt?: string[] } | undefined> = async () => ({
		systemPrompt: [OVERRIDE],
	}),
) {
	const systemPrompts: string[][] = [];
	let hookCalls = 0;
	const created = h.create({
		model: buildModel({
			id: "mock",
			name: "mock",
			api: "openai-responses",
			provider: "openai",
			baseUrl: "https://example.invalid",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 8192,
			maxTokens: 2048,
		}),
		systemPrompt: ["base"],
		streamFn: (model, context, options) => {
			systemPrompts.push([...(context.systemPrompt ?? [])]);
			return created.mock.stream(model, context, options);
		},
		settings: { "compaction.enabled": false, "todo.enabled": false },
		extensionRunner: {
			emitBeforeAgentStart: async () => {
				hookCalls++;
				return beforeAgentStart();
			},
			emit: async () => undefined,
		} as unknown as ExtensionRunner,
		rebuildSystemPrompt: async () => ({ systemPrompt: [rebuiltBase] }),
	});
	return { ...created, systemPrompts, hookCalls: () => hookCalls };
}

it("forces a head fold only when the turn's override differs from the previous turn's", async () => {
	// Per-turn overrides, in order; `undefined` is a turn the hook leaves the prompt alone.
	const overrides = [[OVERRIDE], [OVERRIDE], ["OTHER-OVERRIDE"], undefined, undefined, [OVERRIDE]];
	let turn = 0;
	const { session } = createSession("base", async () => {
		const systemPrompt = overrides[turn++];
		return systemPrompt && { systemPrompt };
	});
	const bumps: boolean[] = [];
	for (let index = 0; index < overrides.length; index++) {
		const before = session.forcedHeadSeq;
		await session.prompt(`turn ${index}`);
		await session.waitForIdle();
		bumps.push(session.forcedHeadSeq > before);
	}
	// Appearing, changing, disappearing, and reappearing move the prefix; a repeat does not.
	expect(bumps).toEqual([true, false, true, true, false, true]);
});

it("keeps the override when a base rebuild fires in the prompt window", async () => {
	const { session, agent, systemPrompts } = createSession(REBUILT_BASE);
	// beforeModelCall runs right before the loop re-reads `state.systemPrompt` for the request.
	let fired = false;
	agent.addBeforeModelCallHook(async () => {
		if (fired) return;
		fired = true;
		await session.proposeHeadRefresh();
	});

	await session.prompt("hello");
	await session.waitForIdle();

	expect(systemPrompts).toEqual([[OVERRIDE]]);
});

it.each([
	{ label: "a prompt", start: (s: AgentSession) => s.prompt("hello") },
	{
		label: "a user-attributed triggered custom message",
		start: (s: AgentSession) =>
			s.sendCustomMessage(
				{ customType: "relayed-user", content: "hello", display: true, attribution: "user" },
				{ triggerTurn: true },
			),
	},
])("applies the override to the turn $label starts, then falls back to the rebuilt base", async ({ start }) => {
	const { session, systemPrompts } = createSession(REBUILT_BASE);
	await start(session);
	await session.waitForIdle();

	expect(systemPrompts).toEqual([[OVERRIDE]]);
	await session.proposeHeadRefresh();
	expect(session.systemPrompt).toEqual([REBUILT_BASE]);
});

it("leaves an agent-attributed triggered wake unprepared", async () => {
	const { session, systemPrompts, hookCalls } = createSession();
	await session.sendCustomMessage({ customType: "wake", content: "job done", display: true }, { triggerTurn: true });
	await session.waitForIdle();

	expect(hookCalls()).toBe(0);
	expect(systemPrompts).toEqual([["base"]]);
});

it("keeps a triggered message without a turn when abort cancels its preparation", async () => {
	const hookEntered = Promise.withResolvers<void>();
	const { session, systemPrompts } = createSession("base", async () => {
		hookEntered.resolve();
		await Bun.sleep(50);
		return { systemPrompt: [OVERRIDE] };
	});

	const sent = session.sendCustomMessage(
		{ customType: "relayed-user", content: "kept", display: true, attribution: "user" },
		{ triggerTurn: true },
	);
	await hookEntered.promise;
	await session.abort();
	await sent;
	await session.waitForIdle();

	expect(systemPrompts).toEqual([]);
	expect(session.messages.filter(m => m.role === "custom" && m.customType === "relayed-user")).toEqual([
		expect.objectContaining({ content: "kept" }),
	]);
});
