import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ToolCall } from "@oh-my-pi/pi-ai";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { foldedHeads, type RunMember, toolRuns } from "@oh-my-pi/pi-coding-agent/modes/interactive/tool-runs";
import type { ToolActivityMode } from "@oh-my-pi/pi-coding-agent/modes/settings";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { SpotlightDetails } from "@oh-my-pi/pi-coding-agent/tools/details/spotlight";
import type { UiNode } from "@oh-my-pi/pi-tui";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { contextDisplay, createInteractiveModeContext, renderTranscript } from "../../helpers/interactive-mode-context";
import { type NativeNode, type NativeSurface, nativeShell } from "../../helpers/native-shell";
import { useTruecolorTheme } from "../../helpers/tcodingagen30-composer";
import { assistantMessage } from "../../helpers/ucodingagen12";

const bash = (id: string, command: string): ToolCall => ({
	type: "toolCall",
	id,
	name: "bash",
	arguments: { command },
});
const read = (id: string, path: string): ToolCall => ({ type: "toolCall", id, name: "read", arguments: { path } });
const grep = (id: string, pattern: string): ToolCall => ({
	type: "toolCall",
	id,
	name: "grep",
	arguments: { pattern },
});

const assistant = (content: AssistantMessage["content"], timestamp = 1) =>
	assistantMessage(content, { model: "claude-sonnet", stopReason: "toolUse", timestamp });

function context(toolActivity: ToolActivityMode = "grouped"): InteractiveModeContext {
	const ctx = createInteractiveModeContext({ settings: Settings.isolated() });
	contextDisplay(ctx).toolActivity.set(toolActivity);
	return ctx;
}

const rows = (ctx: InteractiveModeContext) =>
	renderTranscript(ctx)
		.map(row => row.trim())
		.filter(row => row.length > 0);
const glyph = (status: "running" | "success" | "error") => currentTheme().symbols.symbol(`status.${status}`);

async function send(controller: EventController, event: unknown): Promise<void> {
	await controller.handleEvent(event as AgentSessionEvent);
}

/** Stream one reply holding `content`. */
async function reply(
	controller: EventController,
	content: AssistantMessage["content"],
	timestamp = 1,
	usage?: AssistantMessage["usage"],
): Promise<void> {
	const message = { ...assistant(content, timestamp), ...(usage ? { usage } : {}) };
	await send(controller, { type: "message_start", message: assistant([], timestamp) });
	for (const [contentIndex, part] of content.entries()) {
		if (part.type !== "toolCall") continue;
		await send(controller, {
			type: "message_update",
			message,
			assistantMessageEvent: { type: "toolcall_end", contentIndex, toolCall: part, partial: message },
		});
	}
	await send(controller, { type: "message_end", message });
}

async function start(controller: EventController, call: ToolCall): Promise<void> {
	await send(controller, {
		type: "tool_execution_start",
		toolCallId: call.id,
		toolName: call.name,
		args: call.arguments,
	});
}

async function end(controller: EventController, call: ToolCall, output = `OUTPUT-${call.id}`, isError = false) {
	await send(controller, {
		type: "tool_execution_end",
		toolCallId: call.id,
		toolName: call.name,
		result: { content: [{ type: "text", text: output }] },
		isError,
	});
}

/** A reply calling `calls`, each run to its end. */
async function turn(controller: EventController, calls: ToolCall[], timestamp = 1): Promise<void> {
	await reply(controller, calls, timestamp);
	for (const call of calls) await start(controller, call);
	for (const call of calls) await end(controller, call);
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

describe("grouped tool activity", () => {
	it("folds calls of one tool across replies into one row naming the newest two", async () => {
		const ctx = context();
		const controller = new EventController(ctx);
		await turn(controller, [bash("a", "git status"), bash("b", "git log -3")]);
		await turn(controller, [bash("c", "gh pr view 1422 --repo can1357/oh-my-pi")], 2);
		await turn(controller, [bash("d", "bun test")], 3);

		const drawn = rows(ctx);
		expect(drawn).toHaveLength(1);
		expect(drawn[0]).toContain(`${glyph("success")} Ran 4 commands (+2 · gh pr view 1422 --repo … · bun test)`);
		expect(drawn[0]).toContain("to expand");
	});

	it("tallies a run of several tools by tool, reads in a read group included", async () => {
		const ctx = context();
		const controller = new EventController(ctx);
		await turn(controller, [read("a", "src/a.ts"), read("b", "src/b.ts")]);
		await turn(controller, [grep("c", "needle")], 2);
		await turn(controller, [bash("d", "bun test"), bash("e", "bun check")], 3);

		const drawn = rows(ctx);
		expect(drawn).toHaveLength(1);
		expect(drawn[0]).toContain("5 tool calls (Read ×2 · Grep · Bash ×2)");
	});

	it("draws a lone call as its concise row, until a second call joins", async () => {
		const ctx = context();
		const controller = new EventController(ctx);
		await turn(controller, [bash("a", "git status")]);
		expect(rows(ctx)).toEqual([expect.stringMatching(/^\d\d:\d\d:\d\d .*bash git status/)]);

		await turn(controller, [bash("b", "git log")], 2);
		expect(rows(ctx)).toEqual([expect.stringContaining("Ran 2 commands (git status · git log)")]);
	});

	it("starts a new run after text, and keeps one run over hidden thinking", async () => {
		const ctx = context();
		contextDisplay(ctx).hideThinkingBlock.set(true);
		const controller = new EventController(ctx);
		await turn(controller, [bash("a", "one")]);
		await reply(controller, [{ type: "thinking", thinking: "weighing it" }, bash("b", "two")], 2);
		await start(controller, bash("b", "two"));
		await end(controller, bash("b", "two"));
		await reply(controller, [{ type: "text", text: "Halfway there." }, bash("c", "three"), bash("d", "four")], 3);
		for (const call of [bash("c", "three"), bash("d", "four")]) {
			await start(controller, call);
			await end(controller, call);
		}

		const drawn = rows(ctx);
		expect(drawn).toHaveLength(3);
		expect(drawn[0]).toContain("Ran 2 commands (one · two)");
		expect(drawn[1]).toBe("Halfway there.");
		expect(drawn[2]).toContain("Ran 2 commands (three · four)");
	});

	it("names the running call under the row and counts failures once idle", async () => {
		const ctx = context();
		const controller = new EventController(ctx);
		const calls = [bash("a", "one"), bash("b", "two")];
		await reply(controller, calls);
		for (const call of calls) await start(controller, call);
		// Out of order: the run still reads as running on its first call's account.
		await end(controller, calls[1]!, "boom", true);
		const live = rows(ctx);
		expect(live).toHaveLength(2);
		expect(live[0]).toContain("Ran 2 commands (one · two)");
		expect(live[0]).not.toContain(glyph("error"));
		expect(live[1]).toContain("bash one");

		await end(controller, calls[0]!);
		const settled = rows(ctx);
		expect(settled).toHaveLength(1);
		expect(settled[0]).toContain(`${glyph("error")} Ran 2 commands (one · two) · 1 failed`);
	});

	it("keeps todo, task, ask and wait cards out of runs", async () => {
		const ctx = context();
		const controller = new EventController(ctx);
		const todo: ToolCall = { type: "toolCall", id: "t", name: "todo", arguments: {} };
		await turn(controller, [bash("a", "one"), bash("b", "two")]);
		await turn(controller, [todo], 2);
		await turn(controller, [bash("c", "three"), bash("d", "four")], 3);

		const runs = rows(ctx).filter(row => row.includes("commands"));
		expect(runs).toEqual([
			expect.stringContaining("Ran 2 commands (one · two)"),
			expect.stringContaining("Ran 2 commands (three · four)"),
		]);
	});

	it("opens every call's full card with Ctrl+O and folds back to the row", async () => {
		const ctx = context();
		const controller = new EventController(ctx);
		await turn(controller, [bash("a", "one"), bash("b", "two")]);
		ctx.toolOutputExpanded = true;
		const open = rows(ctx).join("\n");
		expect(open).toContain("OUTPUT-a");
		expect(open).toContain("OUTPUT-b");
		expect(open).not.toContain("Ran 2 commands");

		ctx.toolOutputExpanded = false;
		expect(rows(ctx)).toEqual([expect.stringContaining("Ran 2 commands (one · two)")]);
	});

	it("draws a rebuilt transcript as the same rows, and other modes as before", () => {
		const result = (call: ToolCall, timestamp: number): AgentMessage => ({
			role: "toolResult",
			toolCallId: call.id,
			toolName: call.name,
			content: [{ type: "text", text: `OUTPUT-${call.id}` }],
			isError: false,
			timestamp,
		});
		const calls = [read("a", "src/a.ts"), bash("b", "one"), bash("c", "two")];
		const messages = calls.flatMap((call, index): AgentMessage[] => [
			assistant([call], 10 * index + 1),
			result(call, 10 * index + 2),
		]);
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

		const ctx = render("grouped");
		expect(rows(ctx)).toEqual([expect.stringContaining("3 tool calls (Read · Bash ×2)")]);
		contextDisplay(ctx).toolActivity.set("concise");
		expect(rows(ctx)).toEqual(rows(render("concise")));
		contextDisplay(ctx).toolActivity.set("detailed");
		expect(rows(ctx)).toEqual(rows(render("detailed")));
		contextDisplay(ctx).toolActivity.set("hidden");
		expect(rows(ctx)).toEqual([]);
	});

	it("folds the usage rows of a run's replies with it, live and rebuilt, and keeps the last reply's", async () => {
		resetSettingsForTest();
		await Settings.init({
			inMemory: true,
			overrides: { "display.smoothStreaming": false, "display.showTokenUsage": true },
		});
		const usage = { ...assistant([]).usage, input: 100, output: 10 };
		const usageContext = () => {
			const ctx = createInteractiveModeContext({
				settings: Settings.isolated({ "display.showTokenUsage": true }),
			});
			contextDisplay(ctx).toolActivity.set("grouped");
			return ctx;
		};
		const billed = (content: AssistantMessage["content"], timestamp: number): AssistantMessage => ({
			...assistant(content, timestamp),
			usage,
		});
		const ctx = usageContext();
		const controller = new EventController(ctx);
		const messages: AgentMessage[] = [];
		for (const [index, call] of [bash("a", "one"), bash("b", "two")].entries()) {
			await reply(controller, [call], index + 1, usage);
			await start(controller, call);
			await end(controller, call);
			messages.push(billed([call], index + 1), {
				role: "toolResult",
				toolCallId: call.id,
				toolName: call.name,
				content: [{ type: "text", text: `OUTPUT-${call.id}` }],
				isError: false,
				timestamp: index + 1,
			});
		}
		await reply(controller, [{ type: "text", text: "Answer." }], 3, usage);
		messages.push(billed([{ type: "text", text: "Answer." }], 3));
		const rebuilt = usageContext();
		new UiHelpers(rebuilt).renderSessionContext({
			messages,
			thinkingLevel: "off",
			serviceTier: undefined,
			models: {},
			injectedTtsrRules: [],
			mode: "none",
		});

		for (const drawn of [ctx, rebuilt]) {
			const folded = rows(drawn);
			expect(folded).toHaveLength(3);
			expect(folded[0]).toContain("Ran 2 commands");
			expect(folded[1]).toContain("Answer.");
			contextDisplay(drawn).toolOutputExpanded.set(true);
			expect(rows(drawn).filter(row => row === folded[2])).toHaveLength(3);
		}
	});

	it("keeps the calls after a read opened by itself visible", async () => {
		const ctx = context("grouped");
		const controller = new EventController(ctx);
		await using ui = await nativeShell(ctx.shell);
		await turn(controller, [read("r", "src/a.ts")]);
		const opened = shownTools(ui).find(node => node.p.name === "read")!;
		ui.send({ ev: "toggle", sf: ui.sf, id: opened.id, collapsed: false });
		await turn(controller, [bash("a", "one")], 2);
		const tools = shownTools(ui);
		expect(tools.map(node => node.p.name)).toEqual(["read", "bash"]);
		expect(tools.find(node => node.p.name === "bash")!.p.hidden).not.toBe(true);
	});

	it("counts the files a command changed apart from the calls", async () => {
		const ctx = context();
		const controller = new EventController(ctx);
		const call = bash("a", "sed -i s/a/b/ x.ts y.ts");
		await reply(controller, [call]);
		await start(controller, call);
		const change = (path: string) => ({ tool: "write", args: { path, content: "b" }, inner: {} });
		await send(controller, {
			type: "tool_execution_end",
			toolCallId: call.id,
			toolName: call.name,
			result: { content: [{ type: "text", text: "ok" }], details: { changes: [change("x.ts"), change("y.ts")] } },
			isError: false,
		});
		const drawn = rows(ctx);
		expect(drawn).toHaveLength(1);
		expect(drawn[0]).toContain("Ran 1 command (sed -i s/a/b/ x.ts y.ts) · 2 files changed");
	});

	it("draws control characters in a target as plain text on one row", async () => {
		const ctx = context();
		const controller = new EventController(ctx);
		await turn(controller, [bash("a", "echo \x1b]0;title\x07hi\nsecond line"), bash("b", "two")]);
		const drawn = rows(ctx);
		expect(drawn).toHaveLength(1);
		expect(drawn[0]).not.toContain("second line");
		expect(drawn[0]).not.toContain("\x07");
	});

	it("sends Tern one folded row that unfolds into the run's concise rows", async () => {
		const ctx = context();
		const controller = new EventController(ctx);
		await turn(controller, [bash("a", "one"), bash("b", "two")]);
		await using ui = await nativeShell(ctx.shell);
		const shown = () => {
			const tools: NativeNode[] = [];
			const walk = (id: string): void => {
				const found = ui.get(id);
				if (found.k === "tool" && found.p.hidden !== true) tools.push(found);
				found.c.forEach(walk);
			};
			ui.surface().main.forEach(found => walk(found.id));
			return tools;
		};
		expect(shown()).toHaveLength(1);
		const row = shown()[0]!;
		expect(row.p).toMatchObject({ status: "done", frame: "inline", collapsed: true });
		expect(JSON.stringify(row.p.target)).toContain("Ran 2 commands");
		expect(JSON.stringify(row.p.target)).not.toContain("to expand");
		for (const own of ["command", "exit", "took", "intent", "meta", "badges"]) expect(row.p[own]).toBeUndefined();

		ui.send({ ev: "toggle", sf: ui.sf, id: row.id, collapsed: false });
		expect(shown().map(node => node.p.target)).toEqual(["one", "two"]);
	});

	it("keeps a lone call opened in Tern open when a second call joins", async () => {
		const ctx = context();
		const controller = new EventController(ctx);
		await turn(controller, [bash("a", "one")]);
		await using ui = await nativeShell(ctx.shell);
		const lone = shownTools(ui)[0]!;
		ui.send({ ev: "toggle", sf: ui.sf, id: lone.id, collapsed: false });
		await turn(controller, [bash("b", "two")], 2);
		const tools = shownTools(ui);
		expect(tools).toHaveLength(2);
		expect(tools[0]!.p.collapsed).not.toBe(true);
		expect(JSON.stringify(tools.map(node => node.p.target))).not.toContain("Ran 2 commands");
	});

	it("folds a run opened in Tern again after a mode switch", async () => {
		const ctx = context();
		const controller = new EventController(ctx);
		await turn(controller, [bash("a", "one"), bash("b", "two")]);
		await using ui = await nativeShell(ctx.shell);
		ui.send({ ev: "toggle", sf: ui.sf, id: shownTools(ui)[0]!.id, collapsed: false });
		expect(shownTools(ui)).toHaveLength(2);
		contextDisplay(ctx).toolActivity.set("concise");
		contextDisplay(ctx).toolActivity.set("grouped");
		expect(shownTools(ui)).toHaveLength(1);
	});

	it("heads a run of a tool named like an Object method by its own name", async () => {
		const ctx = context();
		const controller = new EventController(ctx);
		const call = (id: string): ToolCall => ({ type: "toolCall", id, name: "constructor", arguments: {} });
		await turn(controller, [call("a"), call("b")]);
		const drawn = rows(ctx);
		expect(drawn).toHaveLength(1);
		expect(drawn[0]).toContain("2 Constructor calls");
		expect(drawn[0]).not.toContain("undefined");
	});

	it("strips control characters from a tool's name in the tally", async () => {
		const ctx = context();
		const controller = new EventController(ctx);
		const call = (id: string, name: string): ToolCall => ({ type: "toolCall", id, name, arguments: {} });
		await turn(controller, [call("a", "evil\x1b]0;title\x07tool"), bash("b", "two")]);
		const drawn = rows(ctx);
		expect(drawn).toHaveLength(1);
		expect(drawn[0]).toContain("2 tool calls");
		expect(drawn[0]).not.toContain("\x07");
	});

	it("strips control characters from a live tool's name in the grouped detail row", async () => {
		const ctx = context();
		const controller = new EventController(ctx);
		const evil: ToolCall = { type: "toolCall", id: "e", name: "evil\x1b]0;title\x07\ttool\nline2", arguments: {} };
		const calls = [bash("a", "one"), evil];
		await reply(controller, calls);
		for (const call of calls) await start(controller, call);
		await end(controller, calls[0]!);
		const drawn = rows(ctx);
		expect(drawn).toHaveLength(2);
		expect(drawn[1]).toContain("evil");
		expect(drawn[1]).toContain("tool");
		expect(drawn[1]).not.toContain("\x07");
		expect(drawn[1]).not.toContain("\x1b]0;");
		expect(drawn[1]).not.toContain("\t");
	});

	it("folds individually opened cards and reads again after a mode switch", async () => {
		const ctx = context();
		const controller = new EventController(ctx);
		await using ui = await nativeShell(ctx.shell);
		await turn(controller, [bash("a", "one")]);
		ui.send({ ev: "toggle", sf: ui.sf, id: shownTools(ui)[0]!.id, collapsed: false });
		await turn(controller, [bash("b", "two")], 2);
		expect(shownTools(ui)).toHaveLength(2);

		// Switching modes while toolOutputExpanded stays false resets per-card folds too.
		contextDisplay(ctx).toolActivity.set("concise");
		contextDisplay(ctx).toolActivity.set("grouped");
		expect(shownTools(ui)).toHaveLength(1);
		expect(JSON.stringify(shownTools(ui)[0]!.p.target)).toContain("Ran 2 commands");
	});

	it("folds a read's image with its run and restores it when the run or read opens without Ctrl+O", async () => {
		const PNG_1X1 =
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
		const ctx = context("detailed");
		const controller = new EventController(ctx);
		await using ui = await nativeShell(ctx.shell);
		const hasImages = () => {
			let found = false;
			const walk = (id: string): void => {
				const node = ui.get(id);
				if (node.p.hidden === true) return;
				if (node.k === "image" || node.k === "media") found = true;
				node.c.forEach(walk);
			};
			ui.surface().main.forEach(node => walk(node.id));
			return found;
		};

		await turn(controller, [bash("b", "echo before")]);
		const imgRead = read("r", "shot.png");
		await reply(controller, [imgRead], 2);
		await start(controller, imgRead);
		await send(controller, {
			type: "tool_execution_end",
			toolCallId: imgRead.id,
			toolName: "read",
			result: {
				content: [
					{ type: "text", text: "Read image file [image/png]" },
					{ type: "image", data: PNG_1X1, mimeType: "image/png" },
				],
			},
			isError: false,
		});
		expect(hasImages()).toBe(true);

		// Switching to grouped folds both calls and hides the read's image.
		contextDisplay(ctx).toolActivity.set("grouped");
		expect(shownTools(ui)).toHaveLength(1);
		expect(hasImages()).toBe(false);

		// Opening the grouped run in Tern without Ctrl+O restores the read's image.
		ui.send({ ev: "toggle", sf: ui.sf, id: shownTools(ui)[0]!.id, collapsed: false });
		expect(shownTools(ui)).toHaveLength(2);
		expect(hasImages()).toBe(true);
	});

	it("keeps a non-head read visible when collapsed locally while Ctrl+O is enabled", async () => {
		const ctx = context("grouped");
		const controller = new EventController(ctx);
		await using ui = await nativeShell(ctx.shell);

		await turn(controller, [bash("b", "echo before")]);
		await turn(controller, [read("r", "notes.txt")]);
		expect(shownTools(ui)).toHaveLength(1);

		// Global Ctrl+O expands both calls.
		contextDisplay(ctx).toolOutputExpanded.set(true);
		expect(shownTools(ui)).toHaveLength(2);

		// Collapsing the non-head read card locally must leave a collapsed row instead of hiding it.
		ui.send({ ev: "toggle", sf: ui.sf, id: shownTools(ui)[1]!.id, collapsed: true });
		expect(shownTools(ui)).toHaveLength(2);
	});
});

describe("a shaped result's Spotlight notice in a grouped run", () => {
	const SHAPED: SpotlightDetails = {
		tool: "bash",
		steps: ["window"],
		inChars: 48_800,
		outChars: 2_400,
		inTokens: 52_000,
		outTokens: 12_000,
		savedTokens: 40_000,
		original: { url: "local://7.log", lines: 5, start: 1, heat: "1-29", kept: [[1, 1]] },
	};
	const noticeOf = (node: UiNode): UiNode | undefined => {
		if (node.props().role === "omp.tool.spotlight") return node;
		for (const child of node.children()) {
			const found = noticeOf(child);
			if (found) return found;
		}
		return undefined;
	};

	it("folds into the run's summary row, and shows again when every call opens", () => {
		const ctx = context();
		const shaped = (id: string, command: string) => {
			const pending = ctx.presentToolCall({ name: "bash", args: { command }, tool: undefined, id, cwd: "/" });
			pending.setExecutionStarted(id);
			pending.updateResult({ content: [{ type: "text", text: "out" }], details: { spotlight: SHAPED } }, false, id);
			pending.seal();
			return pending;
		};
		const drawn = (pending: { readonly block: { readonly node: UiNode } }): boolean =>
			noticeOf(pending.block.node)!.props().hidden !== true;

		const first = shaped("a", "one");
		// A lone call draws its own row, and its notice rides with it.
		expect(drawn(first)).toBe(true);

		const second = shaped("b", "two");
		// Both calls fold into one row: the head's notice goes with the row, the other's with its hidden call.
		expect([drawn(first), drawn(second)]).toEqual([false, false]);

		contextDisplay(ctx).toolOutputExpanded.set(true);
		expect([drawn(first), drawn(second)]).toEqual([true, true]);
	});
});

describe("which tool runs fold", () => {
	const call = (): RunMember => ({ tool: "bash", label: "bash", args: () => ({}), status: () => "done" });

	it("is worked out once per run, not once per call", () => {
		const calls = Array.from({ length: 500 }, call);
		const runs = toolRuns([calls]);
		let checks = 0;
		const folded = foldedHeads(runs, () => {
			checks++;
			return false;
		});
		expect([...folded]).toEqual([calls[0]]);
		expect(checks).toBeLessThanOrEqual(calls.length);
	});

	it("keeps a run open once one of its calls is opened, and a lone call never folds", () => {
		const [lone, first, second] = [call(), call(), call()];
		const runs = toolRuns([[lone], "break", [first, second]]);
		expect([...foldedHeads(runs, () => false)]).toEqual([first]);
		expect([...foldedHeads(runs, member => member === second)]).toEqual([]);
	});

	it("summarizes a large ReadGroup without quadratic entry scans", () => {
		const ctx = context();
		const group = ctx.presentReadGroup();
		const count = 400;
		for (let i = 0; i < count; i++) {
			const id = `r-${i}`;
			group.updateArgs({ path: `src/file-${i}.ts` }, id);
			group.updateResult({ content: [{ type: "text", text: "ok" }], details: {} }, false, id);
		}
		group.seal();
		expect(rows(ctx).join("\n")).toContain(`Read ${count} files`);
	});
});

/** What `shownTools` reads of a native shell: its surface's top-level nodes and any node by wire id. */
interface NativeTree {
	surface(): NativeSurface;
	get(id: string): NativeNode;
}

/** The tool rows Tern shows, in order. */
function shownTools(ui: NativeTree): NativeNode[] {
	const tools: NativeNode[] = [];
	const walk = (id: string): void => {
		const found = ui.get(id);
		if (found.k === "tool" && found.p.hidden !== true) tools.push(found);
		found.c.forEach(walk);
	};
	ui.surface().main.forEach(found => walk(found.id));
	return tools;
}
