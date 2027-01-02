/**
 * Contract: opening a long session with `newestFirst` resolves with its end on screen, and once the
 * older history lands above it the transcript reads exactly as a one-pass replay draws it.
 */
import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import { setImmediate } from "node:timers/promises";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { RenderInitialMessagesOptions } from "@oh-my-pi/pi-coding-agent/modes/types";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import * as mux from "@oh-my-pi/pi-tui/driver/mux/detect";
import { ZERO_USAGE } from "../../helpers/agent-session-9";
import { COLLECT_DEADLINE_MS, collected } from "../../helpers/gc";
import { createInteractiveModeContext, renderTranscript } from "../../helpers/interactive-mode-context";

beforeEach(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
	vi.spyOn(mux, "insideMultiplexer").mockReturnValue(false);
});

afterEach(() => {
	vi.restoreAllMocks();
	resetSettingsForTest();
});

let clock = 0;

/** The replay yields to the event loop with `setImmediate`: enough turns for an overtaken pass to notice and stop. */
async function yields(): Promise<void> {
	for (let turn = 0; turn < 10; turn++) await setImmediate();
}

function user(text: string): AgentMessage {
	return { role: "user", content: text, timestamp: ++clock * 1000 };
}

function reply(text: string, calls: { id: string; name: string; args: Record<string, unknown> }[] = []): AgentMessage {
	const content: AssistantMessage["content"] = text ? [{ type: "text", text }] : [];
	for (const { id, name, args } of calls) content.push({ type: "toolCall", id, name, arguments: args });
	return {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet",
		usage: { ...ZERO_USAGE, input: 100, output: 7, totalTokens: 107 },
		stopReason: calls.length > 0 ? "toolUse" : "stop",
		timestamp: ++clock * 1000,
	};
}

function result(toolCallId: string, toolName: string, text: string, details?: unknown): AgentMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName,
		content: [{ type: "text", text }],
		details,
		isError: false,
		timestamp: ++clock * 1000,
	} as AgentMessage;
}

/** One agent run: `steps` silent reads and visible bash steps, with the todo list updated along the way. */
function longRun(steps: number): AgentMessage[] {
	const messages = [user("start the long run")];
	for (let i = 0; i < steps; i++) {
		const id = `call-${i}`;
		if (i % 10 === 5) {
			const phases = [{ name: "Work", tasks: [{ content: `task after step ${i}`, status: "in_progress" }] }];
			messages.push(reply("", [{ id, name: "todo", args: { op: "view" } }]), result(id, "todo", "ok", { phases }));
		} else if (i % 3 === 0) {
			messages.push(reply(`step ${i} runs`, [{ id, name: "bash", args: { command: `echo ${i}` } }]));
			messages.push(result(id, "bash", `output ${i}`));
		} else {
			messages.push(reply("", [{ id, name: "read", args: { path: `file-${i}.ts` } }]));
			messages.push(result(id, "read", `content ${i}`));
		}
	}
	messages.push(reply("the long run is done"));
	return messages;
}

function harness(messages: AgentMessage[]) {
	const ctx = createInteractiveModeContext({
		session: {
			buildTranscriptSessionContext: () => ({
				messages,
				thinkingLevel: "off",
				serviceTier: undefined,
				models: {},
				injectedTtsrRules: [],
				mode: "none",
			}),
			getQueuedMessages: () => ({ steering: [], followUp: [], liveSteered: 0 }),
		},
	});
	const helpers = new UiHelpers(ctx);
	Object.assign(ctx, {
		addMessageToChat: helpers.addMessageToChat.bind(helpers),
		renderSessionContext: helpers.renderSessionContext.bind(helpers),
		renderSessionContextIncrementally: helpers.renderSessionContextIncrementally.bind(helpers),
		renderInitialMessages: helpers.renderInitialMessages.bind(helpers),
		updatePendingMessagesDisplay: helpers.updatePendingMessagesDisplay.bind(helpers),
	});
	return {
		ctx,
		text: () => renderTranscript(ctx).join("\n"),
		open: (options?: RenderInitialMessagesOptions) => helpers.renderInitialMessages(options),
		async settled() {
			while (ctx.shell.transcript.olderPending) await setImmediate();
		},
	};
}

async function onePass(messages: AgentMessage[]): Promise<string> {
	const whole = harness(messages);
	await whole.open();
	return whole.text();
}

it.each([
	["one run longer than the first paint", () => longRun(120)],
	["many short turns", () => Array.from({ length: 90 }, (_, i) => [user(`ask ${i}`), reply(`answer ${i}`)]).flat()],
	[
		"a prompt sent while a call was running",
		() => {
			const messages = longRun(80);
			// The call at the would-be cut returns only after the prompt.
			const at = messages.length - 64;
			messages.splice(
				at,
				0,
				reply("late", [{ id: "late", name: "bash", args: { command: "sleep" } }]),
				user("steer"),
			);
			messages.splice(at + 6, 0, result("late", "bash", "late output"));
			return messages;
		},
	],
	[
		"replies that react to their prompt",
		() => [
			...Array.from({ length: 90 }, (_, i) => [user(`ask ${i}`), reply(`👍\nanswer ${i}`)]).flat(),
			// An odd count puts the would-be cut on a reply.
			user("bye"),
		],
	],
	[
		"a todo update that failed after the cut",
		() => {
			const messages = longRun(120).slice(0, -1);
			const steps = (count: number, tag: string) => {
				for (let i = 0; i < count; i++) {
					messages.push(reply(`${tag} ${i}`, [{ id: `${tag}-${i}`, name: "bash", args: { command: "true" } }]));
					messages.push(result(`${tag}-${i}`, "bash", "ok"));
				}
			};
			steps(30, "before");
			messages.push(reply("", [{ id: "bad", name: "todo", args: { op: "done", task: "none" } }]));
			const failed = result("bad", "todo", "no such task", { phases: [] });
			messages.push({ ...failed, isError: true } as AgentMessage);
			steps(3, "after");
			messages.push(reply("done"));
			return messages;
		},
	],
])("shows the end first, then the same transcript as one pass: %s", async (_name, build) => {
	const messages = build();
	const expected = await onePass(messages);
	const session = harness(messages);

	await session.open({ newestFirst: true });
	const first = session.text();
	expect(session.ctx.shell.transcript.olderPending).toBe(true);
	expect(expected.endsWith(first.slice(-200))).toBe(true);
	expect(first.length).toBeLessThan(expected.length);

	await session.settled();
	expect(session.text()).toBe(expected);
});

it("keeps rows added while the older history is built below it", async () => {
	const messages = longRun(120);
	const added = user("typed right after opening");
	const session = harness(messages);
	await session.open({ newestFirst: true });
	session.ctx.addMessageToChat(added);
	await session.settled();

	const text = session.text();
	expect(text.indexOf("start the long run")).toBeGreaterThanOrEqual(0);
	expect(text.indexOf("the long run is done")).toBeGreaterThan(text.indexOf("step 0 runs"));
	expect(text.indexOf("typed right after opening")).toBeGreaterThan(text.indexOf("the long run is done"));
});

it("keeps a new prompt's reaction while the older history is built", async () => {
	const messages = Array.from({ length: 90 }, (_, i) => [user(`ask ${i}`), reply(`answer ${i}`)]).flat();
	const later = [user("typed right after opening"), reply("👍\nOn it.")];
	const whole = harness(messages);
	await whole.open();
	for (const message of later) whole.ctx.addMessageToChat(message);
	const session = harness(messages);
	await session.open({ newestFirst: true });
	session.ctx.addMessageToChat(later[0]!);
	await session.settled();
	session.ctx.addMessageToChat(later[1]!);
	expect(session.text()).toBe(whole.text());
});

it("does not draw the older history twice when a rebuild overtakes it, nor bring it back after a clear", async () => {
	const messages = longRun(120);
	const expected = await onePass(messages);
	const rebuilt = harness(messages);
	await rebuilt.open({ newestFirst: true });
	await rebuilt.open({ clearTerminalHistory: true });
	await yields();
	expect(rebuilt.text()).toBe(expected);

	const cleared = harness(messages);
	await cleared.open({ newestFirst: true });
	cleared.ctx.shell.transcript.clear();
	await yields();
	expect(cleared.text()).toBe("");
});

it("draws the whole session when building the older history fails", async () => {
	const messages = longRun(120);
	const expected = await onePass(messages);
	const session = harness(messages);
	await session.open({ newestFirst: true });
	vi.spyOn(session.ctx, "presentMessage").mockImplementationOnce(() => {
		throw new Error("broken row");
	});
	for (let turn = 0; turn < 500 && session.text() !== expected; turn++) await setImmediate();
	expect(session.text()).toBe(expected);
});

it("draws further back until the first paint fills the terminal", async () => {
	const messages = longRun(120);
	const expected = await onePass(messages);
	const session = harness(messages);
	const tall = (lines: number) =>
		vi
			.spyOn(session.ctx.shell, "stagedFills")
			.mockImplementation(() => session.ctx.shell.transcript.targetBlocks.length >= lines);
	tall(1);
	await session.open({ newestFirst: true });
	const short = session.text().length;
	await session.settled();

	tall(40);
	await session.open({ newestFirst: true });
	expect(session.text().length).toBeGreaterThan(short);
	expect(session.ctx.shell.transcript.olderPending).toBe(true);
	await session.settled();
	expect(session.text()).toBe(expected);

	// Never enough rows: the whole transcript is drawn at once.
	tall(Number.POSITIVE_INFINITY);
	await session.open({ newestFirst: true });
	expect(session.ctx.shell.transcript.olderPending).toBe(false);
	expect(session.text()).toBe(expected);
});

it("draws everything in one go inside a multiplexer", async () => {
	vi.spyOn(mux, "insideMultiplexer").mockReturnValue(true);
	const messages = longRun(120);
	const expected = await onePass(messages);
	const session = harness(messages);
	await session.open({ newestFirst: true });
	expect(session.text()).toBe(expected);
});

it(
	"releases the replayed history when the transcript is cleared before it landed",
	async () => {
		const session = harness(longRun(120));
		const { viewSession } = session.ctx;
		const build = viewSession.buildTranscriptSessionContext.bind(viewSession);
		const contexts: WeakRef<object>[] = [];
		viewSession.buildTranscriptSessionContext = options => {
			const context = build(options);
			contexts.push(new WeakRef(context));
			return context;
		};
		await session.open({ newestFirst: true });
		const { transcript } = session.ctx.shell;
		expect(transcript.olderPending).toBe(true);
		transcript.clear();
		await yields();
		expect(contexts.length).toBeGreaterThan(0);
		for (const context of contexts) expect(await collected(context, COLLECT_DEADLINE_MS)).toBe(true);
	},
	2 * COLLECT_DEADLINE_MS + 5_000,
);
