import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ToolCall } from "@oh-my-pi/pi-ai";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import type { ToolActivityMode } from "@oh-my-pi/pi-coding-agent/modes/settings";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { activityClock } from "../../../src/ui/overlays/pickers/agent-hub-model";
import { contextDisplay, createInteractiveModeContext, renderTranscript } from "../../helpers/interactive-mode-context";
import { type NativeNode, nativeShell } from "../../helpers/native-shell";
import { useTruecolorTheme } from "../../helpers/tcodingagen30-composer";
import { assistantMessage } from "../../helpers/ucodingagen12";

const LIST_OUTPUT = "LIST-OUTPUT-MARKER";
const FILE_CONTENT = "FILE-CONTENT-MARKER";
const HEREDOC_BODY = "HEREDOC-BODY-MARKER";
const FAILURE = "exit code 2: TESTS-FAILED-MARKER";

const listCall: ToolCall = {
	type: "toolCall",
	id: "call-list",
	name: "bash",
	arguments: { command: `cat <<'EOF'\n${HEREDOC_BODY}\nEOF`, i: "Listing files: which changed?" },
};
const readCall: ToolCall = { type: "toolCall", id: "call-read", name: "read", arguments: { path: "src/a.ts" } };
const testCall: ToolCall = {
	type: "toolCall",
	id: "call-test",
	name: "bash",
	arguments: { command: "bun test", i: "Running tests" },
};

const assistant = (content: AssistantMessage["content"], timestamp = 1) =>
	assistantMessage(content, { model: "claude-sonnet", stopReason: "toolUse", timestamp });

function context(toolActivity: ToolActivityMode): InteractiveModeContext {
	const ctx = createInteractiveModeContext({ settings: Settings.isolated() });
	contextDisplay(ctx).toolActivity.set(toolActivity);
	return ctx;
}

const text = (ctx: InteractiveModeContext) => renderTranscript(ctx).join("\n");
/** The transcript rows that mention `needle`. */
const rowsWith = (ctx: InteractiveModeContext, needle: string) =>
	renderTranscript(ctx).filter(row => row.includes(needle));
const glyph = (status: "running" | "success" | "error") => currentTheme().symbols.symbol(`status.${status}`);

async function send(controller: EventController, event: unknown): Promise<void> {
	await controller.handleEvent(event as AgentSessionEvent);
}

async function start(controller: EventController, call: ToolCall): Promise<void> {
	await send(controller, {
		type: "tool_execution_start",
		toolCallId: call.id,
		toolName: call.name,
		args: call.arguments,
	});
}

/** A concise-mode context whose controller has streamed one assistant message calling `calls`. */
async function streamed(...calls: ToolCall[]) {
	const ctx = context("concise");
	const controller = new EventController(ctx);
	const message = assistant(calls);
	await send(controller, { type: "message_start", message: assistant([]) });
	await send(controller, {
		type: "message_update",
		message,
		assistantMessageEvent: {
			type: "toolcall_end",
			contentIndex: calls.length - 1,
			toolCall: calls.at(-1),
			partial: message,
		},
	});
	await send(controller, { type: "message_end", message });
	return { ctx, controller };
}

async function end(
	controller: EventController,
	call: ToolCall,
	output: string,
	isError = false,
	details?: unknown,
): Promise<void> {
	await send(controller, {
		type: "tool_execution_end",
		toolCallId: call.id,
		toolName: call.name,
		result: { content: [{ type: "text", text: output }], details },
		isError,
	});
}

// Glyphs follow the test terminal's emoji support, not the host terminal's.
useTruecolorTheme();

beforeEach(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true, overrides: { "display.smoothStreaming": false } });
});

afterEach(() => {
	resetSettingsForTest();
});

describe("concise tool activity", () => {
	it("draws a live turn as one status row per call: running, done and failed, without arguments or output", async () => {
		const { ctx, controller } = await streamed(listCall, readCall, testCall);

		await start(controller, listCall);
		const running = rowsWith(ctx, "Listing files");
		expect(running).toHaveLength(1);
		expect(running[0]).toMatch(/^\d\d:\d\d:\d\d /);
		expect(running[0]).toContain(`${glyph("running")} bash Listing files`);
		expect(running[0]).toMatch(/ 0s$/);

		await end(controller, listCall, LIST_OUTPUT);
		await start(controller, readCall);
		await end(controller, readCall, FILE_CONTENT);
		await start(controller, testCall);
		await end(controller, testCall, `3 pass\n1 fail\n\n${FAILURE}\n`, true);

		expect(rowsWith(ctx, "Listing files")[0]).toContain(`${glyph("success")} bash Listing files`);
		expect(rowsWith(ctx, "src/a.ts")).toEqual([expect.stringContaining(`${glyph("success")} read src/a.ts`)]);
		// The failure stays readable on its row: the error glyph and the last line it reported.
		expect(rowsWith(ctx, "Running tests")).toEqual([
			expect.stringContaining(`${glyph("error")} bash Running tests — ${FAILURE}`),
		]);
		const settled = text(ctx);
		for (const hidden of [LIST_OUTPUT, FILE_CONTENT, HEREDOC_BODY, "bun test", "3 pass"])
			expect(settled).not.toContain(hidden);
	});

	it("opens every call's full card with Ctrl+O and folds back to rows", async () => {
		const { ctx, controller } = await streamed(listCall);
		await start(controller, listCall);
		await end(controller, listCall, LIST_OUTPUT);
		expect(text(ctx)).not.toContain(LIST_OUTPUT);

		ctx.toolOutputExpanded = true;
		expect(text(ctx)).toContain(LIST_OUTPUT);
		expect(text(ctx)).toContain(HEREDOC_BODY);

		ctx.toolOutputExpanded = false;
		expect(text(ctx)).not.toContain(LIST_OUTPUT);
		expect(rowsWith(ctx, "Listing files")).toHaveLength(1);
	});

	it("draws a rebuilt transcript by the current mode, clocked by the recorded call times", async () => {
		const at = Date.UTC(2026, 10, 3, 14, 2, 11);
		const result = (call: ToolCall, output: string, timestamp: number): AgentMessage => ({
			role: "toolResult",
			toolCallId: call.id,
			toolName: call.name,
			content: [{ type: "text", text: output }],
			isError: false,
			timestamp,
		});
		const messages: AgentMessage[] = [
			assistant([listCall], at),
			result(listCall, LIST_OUTPUT, at + 5),
			assistant([readCall], at + 60_000),
			result(readCall, FILE_CONTENT, at + 60_005),
		];
		const render = (mode: ToolActivityMode) => {
			const ctx = context(mode);
			new UiHelpers(ctx).renderSessionContext({
				messages,
				thinkingLevel: "off",
				serviceTier: undefined,
				models: {},
				injectedTtsrRules: [],
				mode: "none",
			});
			return ctx;
		};

		const concise = render("concise");
		expect(rowsWith(concise, "Listing files")).toEqual([
			`${activityClock(at)} ${glyph("success")} bash Listing files`,
		]);
		expect(rowsWith(concise, "src/a.ts")).toEqual([
			`${activityClock(at + 60_005)} ${glyph("success")} read src/a.ts`,
		]);
		expect(text(concise)).not.toContain(LIST_OUTPUT);

		// Detailed draws the full cards, as before the mode existed.
		const detailed = text(render("detailed"));
		expect(detailed).toContain(LIST_OUTPUT);
		expect(detailed).toContain(HEREDOC_BODY);
		expect(detailed).not.toContain(activityClock(at));

		// Switching modes redraws the same blocks.
		contextDisplay(concise).toolActivity.set("detailed");
		expect(text(concise)).toContain(LIST_OUTPUT);
		contextDisplay(concise).toolActivity.set("hidden");
		expect(text(concise)).not.toContain("Listing files");
	});

	it("sends Tern a folded inline row that unfolds into the full card", async () => {
		const { ctx, controller } = await streamed(testCall);
		await using ui = await nativeShell(ctx.shell);
		await start(controller, testCall);
		expect(ui.node("tool").p).toMatchObject({ status: "running", frame: "inline", collapsed: true });

		await end(controller, testCall, FAILURE, true);
		const row = ui.node("tool");
		// One row: the summary with the failure, no command and no body.
		expect(row.p).toMatchObject({
			status: "error",
			frame: "inline",
			collapsed: true,
			preview: "none",
			target: `Running tests — ${FAILURE}`,
		});
		expect(row.p.command).toBeUndefined();
		expect(row.c).toHaveLength(0);

		ui.send({ ev: "toggle", sf: ui.sf, id: row.id, collapsed: false });
		// The bash card itself: its command and output body, open.
		const card = ui.node("tool");
		expect(card.p).toMatchObject({ status: "error", command: "bun test", collapsed: false, preview: "children" });
		expect(JSON.stringify(ui.tree(card.id))).toContain("TESTS-FAILED-MARKER");

		ui.send({ ev: "toggle", sf: ui.sf, id: card.id, collapsed: true });
		expect(ui.node("tool").p).toMatchObject({ collapsed: true, preview: "none" });
	});

	it("tells Tern the files and lines each folded row changed, which it totals and lists for the turn", async () => {
		const call = (id: string, name: string, args: Record<string, unknown>): ToolCall => ({
			type: "toolCall",
			id,
			name,
			arguments: args,
		});
		const edit = call("call-edit", "edit", { input: "[src/a.ts#1A2B]\nPUT 2.=2:\n+two\n+three" });
		const write = call("call-write", "write", { path: "src/new.ts", content: "one\ntwo\nthree\n" });
		const refused = call("call-refused", "write", { path: "src/refused.ts", content: "one\n" });
		const shell = call("call-sed", "bash", { command: "sed -i s/a/b/ src/b.ts", i: "Renaming a" });
		const interrupted = call("call-cut", "edit", { input: "[src/c.ts#1A2B]\nPUT 1.=1:\n+c" });
		const { ctx, controller } = await streamed(edit, write, refused, shell, interrupted);
		await using ui = await nativeShell(ctx.shell);
		const settle = async (item: ToolCall, isError: boolean, details?: unknown) => {
			await start(controller, item);
			await end(controller, item, "done", isError, details);
		};
		await settle(edit, false, {
			path: "/tmp/src/a.ts",
			firstChangedLine: 2,
			diff: " 1|one\n-2|old\n+2|two\n+3|three",
		});
		await settle(write, false, { resolvedPath: "/tmp/src/new.ts" });
		await settle(refused, true);
		await settle(shell, false, {
			changes: [{ tool: "edit", args: { path: "/tmp/src/b.ts" }, inner: { diff: "-1|a\n+1|b" } }],
		});
		await start(controller, interrupted);
		await send(controller, {
			type: "tool_execution_update",
			toolCallId: interrupted.id,
			toolName: interrupted.name,
			args: interrupted.arguments,
			partialResult: {
				content: [{ type: "text", text: "" }],
				details: { path: "/tmp/src/c.ts", diff: "-1|old\n+1|c" },
			},
		});
		for (const tool of ctx.pendingTools.values()) tool.seal();

		const tools = (nodes: readonly NativeNode[]): NativeNode[] =>
			nodes.flatMap(node => (node.k === "tool" ? [node] : tools(ui.children(node))));
		const rows = tools(ui.surface().main);
		expect(rows.map(row => [row.p.name, row.p.status, row.p.meta])).toEqual([
			["edit", "done", ["+2 −1"]],
			["write", "done", ["+3"]],
			["write", "error", undefined],
			["bash", "done", undefined],
			// Its streamed diff never landed.
			["edit", "cancelled", undefined],
			// The file the shell changed has a row of its own.
			["edit", "done", ["+1 −1"]],
		]);
		// Each is still one folded row. Those that changed a file carry it for the turn's review: a diff
		// names its own, a written file's content is named by the row.
		expect(rows.every(row => row.p.collapsed === true && row.p.preview === "none")).toBe(true);
		const files = rows.map(row => {
			const [body] = ui.children(row).filter(node => node.k === "diff" || node.k === "code");
			return body ? [body.k, body.p.path, row.p.path] : [];
		});
		expect(files).toEqual([
			["diff", expect.stringMatching(/src\/a\.ts$/), undefined],
			["code", expect.anything(), "src/new.ts"],
			[],
			[],
			[],
			["diff", expect.stringMatching(/src\/b\.ts$/), undefined],
		]);
	});
});
