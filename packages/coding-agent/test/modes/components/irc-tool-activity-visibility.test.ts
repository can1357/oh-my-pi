import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { ToolCall, UserMessage } from "@oh-my-pi/pi-ai";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import type { CustomMessage } from "@oh-my-pi/pi-coding-agent/session/transcript/messages";
import { jsx } from "@oh-my-pi/pi-tui/jsx-runtime";
import { corpusEnvironment, describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
import { contextDisplay, createInteractiveModeContext, renderTranscript } from "../../helpers/interactive-mode-context";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { type NativeNode, nativeShell } from "../../helpers/native-shell";
import { assistantMessage } from "../../helpers/ucodingagen12";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));
beforeEach(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true, overrides: { "display.smoothStreaming": false } });
});
afterEach(() => resetSettingsForTest());

const messages: CustomMessage[] = (
	[
		["incoming", "incoming coordination", { from: "Scout", message: "incoming coordination" }],
		["autoreply", "automatic coordination", { to: "Scout", body: "automatic coordination" }],
		["relay", "relayed coordination", { from: "Scout", to: "Builder", body: "relayed coordination" }],
		[
			"workpool",
			"pooled coordination",
			{ pool: "Review", to: "Builder", mode: "dispatch", body: "pooled coordination" },
		],
	] as const
).map(([kind, content, details], i) => ({
	role: "custom",
	customType: `irc:${kind}`,
	content,
	details,
	display: true,
	timestamp: i + 1,
}));

const bodies = messages.map(message => message.content as string);

function expectCoordination(text: string, visible: boolean): void {
	for (const body of bodies) {
		if (visible) expect(text).toContain(body);
		else expect(text).not.toContain(body);
	}
}

/** A fixture context whose transcript renders messages through the real helpers. */
function context() {
	const ctx = createInteractiveModeContext({ settings: Settings.isolated() });
	const helpers = new UiHelpers(ctx);
	ctx.addMessageToChat = (message, options) => helpers.addMessageToChat(message, options);
	return { ctx, helpers, toolActivity: contextDisplay(ctx).toolActivity };
}

/** One step of work streamed live: an assistant message calling `read`, then the call's run. */
async function toolStep(controller: EventController, id: string, timestamp: number): Promise<void> {
	const call: ToolCall = { type: "toolCall", id, name: "read", arguments: { path: `${id}.ts` } };
	const message = assistantMessage([call], { stopReason: "toolUse", timestamp });
	await controller.handleEvent({ type: "message_start", message: assistantMessage([], { timestamp }) });
	await controller.handleEvent({
		type: "message_update",
		message,
		assistantMessageEvent: { type: "toolcall_end", contentIndex: 0, toolCall: call, partial: message },
	});
	await controller.handleEvent({ type: "message_end", message });
	await controller.handleEvent({
		type: "tool_execution_start",
		toolCallId: id,
		toolName: "read",
		args: call.arguments,
	});
	await controller.handleEvent({
		type: "tool_execution_end",
		toolCallId: id,
		toolName: "read",
		result: { content: [{ type: "text", text: "contents" }] },
		isError: false,
	});
}

/**
 * The runs Tern's work fold (Fold work on) draws over `main`, by its `elements/work` rule (Tern 0.9.41): a
 * step is a `tool` node with the blocks after it that add nothing (a note or notice, a hidden node, an empty
 * reply), and two or more consecutive steps go under one `Worked for` head. Any other block ends the run.
 */
function workRuns(main: readonly NativeNode[]): NativeNode[][] {
	const runs: NativeNode[][] = [];
	let run: NativeNode[] = [];
	let steps = 0;
	const close = () => {
		if (steps >= 2) runs.push(run);
		run = [];
		steps = 0;
	};
	for (const node of main) {
		const addsNothing =
			node.p.hidden === true ||
			node.p.chatPart === "note" ||
			node.p.chatPart === "notice" ||
			String(node.p.role).startsWith("omp.notice.") ||
			(node.p.role === "omp.assistant" && node.c.length === 0);
		if (node.k === "tool") steps++;
		else if (steps === 0 || !addsNothing) {
			close();
			continue;
		}
		run.push(node);
	}
	close();
	return runs;
}

describe("IRC tool activity visibility", () => {
	it("hides live cards, including arrivals while hidden, without hiding conversation", async () => {
		const { ctx, toolActivity } = context();
		const controller = new EventController(ctx);
		const render = () => renderTranscript(ctx).join("\n");
		ctx.present(() => jsx("text", { text: "Conversation remains visible" }));
		try {
			await controller.handleEvent({ type: "irc_message", message: messages[0]! });
			expect(render()).toContain(bodies[0]!);
			toolActivity.set("hidden");
			for (const message of messages.slice(1)) await controller.handleEvent({ type: "irc_message", message });
			expectCoordination(render(), false);
			expect(render()).toContain("Conversation remains visible");
			toolActivity.set("detailed");
			expectCoordination(render(), true);
		} finally {
			controller.dispose();
		}
	});

	it("replays stored IRC cards hidden and reveals them on toggle", () => {
		const { ctx, helpers, toolActivity } = context();
		const render = () => renderTranscript(ctx).join("\n");
		toolActivity.set("hidden");
		for (const message of messages) helpers.addMessageToChat(message);
		expectCoordination(render(), false);
		toolActivity.set("detailed");
		expectCoordination(render(), true);
	});

	it("shows a parent steer as an IRC card in the live transcript even when tool activity is hidden", () => {
		const { ctx, helpers, toolActivity } = context();
		const body = "Please check the build";
		const steer: UserMessage = {
			role: "user",
			content: '[Wait interrupted by message]\n<irc from="parent" agent="Main">\nPlease check the build\n</irc>',
			parentIrc: { from: "Main", body },
			attribution: "agent",
			steering: true,
			timestamp: Date.now(),
		};
		toolActivity.set("hidden");
		const [block] = helpers.addMessageToChat(steer);
		if (!block) throw new Error("the steer drew no block");
		const tree = JSON.stringify(describeTree(block.node, corpusEnvironment("dark"), 120));
		expect(tree).toContain('"role":"omp.irc.incoming"');
		expect(tree).toContain("Main");
		expect(tree).toContain(body);
		expect(renderTranscript(ctx).join("\n")).toContain(body);
	});

	it("keeps work on both sides of each IRC shape in one Tern work run, the IRC cards folded inside it", async () => {
		const { ctx } = context();
		const controller = new EventController(ctx);
		await using ui = await nativeShell(ctx.shell);
		try {
			await toolStep(controller, "read-a", 1);
			await controller.handleEvent({ type: "irc_message", message: messages[0]! });
			await toolStep(controller, "read-b", 3);
			const steer: UserMessage = {
				role: "user",
				content: '<irc from="parent" agent="Main">\nkeep going\n</irc>',
				parentIrc: { from: "Main", body: "keep going" },
				attribution: "agent",
				steering: true,
				timestamp: 4,
			};
			await controller.handleEvent({ type: "message_start", message: steer });
			await controller.handleEvent({ type: "message_end", message: steer });
			await toolStep(controller, "read-c", 5);

			const main = ui.surface().main;
			// Wrapped coordination stands as the activity column, a parent steer as the card itself.
			const coordination = main.find(node => node.p.role === "omp.activity");
			const parentSteer = main.find(node => node.p.role === "omp.irc.incoming");
			if (!coordination || !parentSteer) throw new Error("an IRC block is missing from main");
			expect([coordination.p.chatPart, parentSteer.p.chatPart]).toEqual(["note", "note"]);
			// One run from the first tool on: all three tools under one head, both IRC blocks inside it.
			const runs = workRuns(main);
			expect(runs).toEqual([main.slice(main.findIndex(node => node.k === "tool"))]);
			expect(runs[0]!.filter(node => node.k === "tool")).toHaveLength(3);
			expect(runs[0]).toContain(coordination);
			expect(runs[0]).toContain(parentSteer);
			// Opening the run shows the cards: neither is hidden, and each holds its message.
			for (const block of [coordination, parentSteer]) expect(block.p.hidden).toBeUndefined();
			expect(JSON.stringify(ui.tree(coordination.id))).toContain(bodies[0]!);
			expect(JSON.stringify(ui.tree(parentSteer.id))).toContain("keep going");
		} finally {
			controller.dispose();
		}
	});

	const jobNotices: readonly [string, CustomMessage][] = [
		[
			"async-notify",
			{
				role: "custom",
				customType: "async-notify",
				content: "job1 matched ERR",
				display: true,
				timestamp: 2,
				details: {
					reports: [{ id: "job1", type: "job", pattern: "ERR", lines: ["ERR boom"], omitted: 0, running: true }],
				},
			},
		],
		[
			"async-result",
			{
				role: "custom",
				customType: "async-result",
				content: "job1 done",
				display: true,
				timestamp: 2,
				details: {
					jobs: [
						{
							jobId: "job1",
							type: "bash",
							label: "sleep 1",
							status: "completed",
							durationMs: 10,
							resultText: "ok",
						},
					],
				},
			},
		],
	];
	for (const [kind, notice] of jobNotices) {
		it(`keeps work on both sides of a background-job notice (${kind}) in one Tern work run`, async () => {
			const { ctx } = context();
			const controller = new EventController(ctx);
			await using ui = await nativeShell(ctx.shell);
			try {
				await toolStep(controller, "read-a", 1);
				await controller.handleEvent({ type: "message_start", message: notice });
				await controller.handleEvent({ type: "message_end", message: notice });
				await toolStep(controller, "read-b", 3);

				const main = ui.surface().main;
				const block = main.find(node => node.p.role === "omp.activity");
				if (!block) throw new Error(`the ${kind} notice is missing from main`);
				expect(block.p.chatPart).toBe("note");
				const runs = workRuns(main);
				expect(runs).toEqual([main.slice(main.findIndex(node => node.k === "tool"))]);
				expect(runs[0]!.filter(node => node.k === "tool")).toHaveLength(2);
				expect(runs[0]).toContain(block);
			} finally {
				controller.dispose();
			}
		});
	}
});
