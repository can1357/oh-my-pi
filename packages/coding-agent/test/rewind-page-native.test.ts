/**
 * The rewind page and the session resets as Tern receives them: the page is a
 * screen surface of the branch's own blocks with the bar docked under them,
 * and a reset leaves the welcome card over the new session's first line.
 */
import { beforeEach, describe, expect, it } from "bun:test";
import * as os from "node:os";
import type { AssistantMessage, ToolResultMessage, UserMessage } from "@oh-my-pi/pi-ai";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { ColdStore } from "@oh-my-pi/pi-coding-agent/session/cold-store";
import type { CustomMessage } from "@oh-my-pi/pi-coding-agent/session/transcript/messages";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { type NativeNode, nativeShell } from "./helpers/native-shell";
import { interactiveFixture } from "./helpers/ucodingagen25";

const UP = "\x1b[A";
const RIGHT = "\x1b[C";
const LEFT = "\x1b[D";
const ESCAPE = "\x1b[27u";

function user(text: string): UserMessage {
	return { role: "user", content: text, timestamp: 1 };
}

function assistant(text: string): AssistantMessage {
	const sample = createAssistantMessage(text);
	return {
		...sample,
		model: "claude-sonnet-4-5",
		usage: { ...sample.usage, input: 10, output: 5, totalTokens: 15 },
		timestamp: 2,
	};
}

/** A reply that only calls `bash`: the run goes on. */
function bashCall(callId: string): AssistantMessage {
	return {
		...assistant(""),
		content: [{ type: "toolCall", id: callId, name: "bash", arguments: { command: "ls" } }],
		stopReason: "toolUse",
	};
}

function bashResult(callId: string): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: callId,
		toolName: "bash",
		content: [{ type: "text", text: "file.txt" }],
		isError: false,
		timestamp: 3,
	};
}

type Ui = Awaited<ReturnType<typeof nativeShell>>;

/** `kind:role` of a node, with its mark when it carries one. */
function sig(node: NativeNode): string {
	const { role, mark } = node.p;
	return `${node.k}${typeof role === "string" ? `:${role}` : ""}${typeof mark === "string" ? ` [${mark}]` : ""}`;
}

/** `kind:role [mark]` of each reply part (thinking `section`, text `md`) inside a reply's `col`. */
function parts(ui: Ui, node: NativeNode): string[] {
	if (node.k !== "col") return [];
	return node.c
		.map(id => ui.get(id))
		.filter(child => child.k === "md" || child.k === "section")
		.map(sig);
}

/** The text a node shows: its spans or plain text, and its children's. */
function textOf(ui: Ui, node: NativeNode): string {
	const { text, spans } = node.p;
	const own = Array.isArray(spans)
		? spans.map((span: { t: string }) => span.t).join("")
		: typeof text === "string"
			? text
			: "";
	return [own, ...node.c.map(id => textOf(ui, ui.get(id)))].filter(Boolean).join(" ");
}

function find(ui: Ui, nodes: readonly NativeNode[], kind: string): NativeNode | undefined {
	for (const node of nodes) {
		if (node.k === kind) return node;
		const inner = find(
			ui,
			node.c.map(id => ui.get(id)),
			kind,
		);
		if (inner) return inner;
	}
	return undefined;
}

/** Whether `node` or a node under it has role `role`. */
function hasRole(ui: Ui, node: NativeNode, role: string): boolean {
	return node.p.role === role || node.c.some(id => hasRole(ui, ui.get(id), role));
}

describe("native rewind page and session reset", () => {
	const fixture = interactiveFixture("pi-rewind-page-");

	beforeEach(() => {
		const manager = fixture.session.sessionManager;
		manager.appendMessage(user("first prompt"));
		manager.appendMessage(assistant("first answer"));
		manager.appendMessage(user("second prompt"));
		manager.appendMessage(assistant("second answer"));
	});

	async function rewind() {
		const ui = await nativeShell(fixture.mode.shell);
		try {
			await fixture.mode.showUserMessageSelector();
			return ui;
		} catch (error) {
			await ui[Symbol.asyncDispose]();
			throw error;
		}
	}

	it("opens a screen surface of the branch's blocks with the latest turn picked and the bar docked", async () => {
		await using ui = await rewind();

		const page = ui.surface("screen");
		expect(page?.role).toBe("omp.rewind");
		expect(page?.main.map(sig)).toEqual(["card:omp.user", "col:omp.assistant", "card:omp.user", "col:omp.assistant"]);
		// The latest reply's text is picked: its own node, not the reply's.
		expect(parts(ui, page!.main[3]!)).toEqual(["md [pick]"]);
		expect(page?.dock.map(sig)).toEqual(["row:omp.rewind.bar"]);
		expect(textOf(ui, page!.dock.at(-1)!)).toContain("4/4");
		// The page is no sheet of the fixture.session.
		expect(ui.surface("inline")?.layer).toEqual([]);
	});

	it("keeps a rapid third Escape on the last item and reveals its bottom", async () => {
		fixture.session.sessionManager.appendMessage(assistant("final paragraph\n\n".repeat(90)));
		await using ui = await nativeShell(fixture.mode.shell);
		new InputController(fixture.mode).setupKeyHandlers();
		fixture.mode.shell.focus(fixture.mode.composer.field);
		ui.type(ESCAPE);
		ui.type(ESCAPE);
		expect(ui.surface("screen")?.role).toBe("omp.rewind");
		ui.type(ESCAPE);

		const page = ui.surface("screen")!;
		const last = page.main.at(-1)!;
		const pick = ui.children(last).find(node => node.p.mark === "pick")!;
		expect(textOf(ui, pick)).toContain("final paragraph");
		expect(page.reveals.at(-1)).toEqual([pick.id, "end"]);

		ui.type(ESCAPE);
		expect(ui.surface("screen")).toBeUndefined();
	});

	it("moves the outline with the keys: the turns a rewind drops are marked", async () => {
		await using ui = await rewind();
		ui.type(UP);

		const page = ui.surface("screen")!;
		expect(page.main.map(sig)).toEqual([
			"card:omp.user",
			"col:omp.assistant",
			"card:omp.user [pick]",
			"col:omp.assistant [drop]",
		]);
		expect(parts(ui, page.main[3]!)).toEqual(["md"]);
		expect(textOf(ui, page!.dock.at(-1)!)).toContain("3/4");
	});

	it("outlines the turn Tern clicks", async () => {
		await using ui = await rewind();
		const first = ui.surface("screen")!.main[0]!;
		expect(first.p).toMatchObject({ actions: { click: "rewind-pick" } });
		ui.send({ ev: "action", sf: ui.sf, id: first.id, act: "rewind-pick" });

		const page = ui.surface("screen")!;
		expect(page.main.map(sig)).toEqual([
			"card:omp.user [pick]",
			"col:omp.assistant [drop]",
			"card:omp.user [drop]",
			"col:omp.assistant [drop]",
		]);
		expect(textOf(ui, page!.dock.at(-1)!)).toContain("1/4");
	});

	it("replays and searches stowed messages without retaining their payloads on the branch", async () => {
		const manager = fixture.session.sessionManager;
		const output = `${"file.txt\n".repeat(300)}needle`;
		const reply = bashCall("cold");
		reply.content.unshift({ type: "text", text: "Listing files. ".repeat(160) });
		reply.providerPayload = { type: "openaiResponsesHistory", items: [{ id: output }] };
		const result: ToolResultMessage = {
			...bashResult("cold"),
			content: [{ type: "text", text: output }],
			details: { exitCode: 0, output },
		};
		const messages = [user("Please list the files. ".repeat(100)), reply, result];
		const store = ColdStore.open(os.tmpdir())!;
		for (const message of messages) {
			manager.appendMessage(message);
			store.stow(message, "content");
		}
		store.stow(reply, "providerPayload");
		store.stow(result, "details");

		await using ui = await rewind();
		ui.type("f");
		const field = find(ui, ui.surface("screen")!.dock, "input")!;
		const reads = [0, 0, 0];
		for (const [index, message] of messages.entries()) {
			const load = Object.getOwnPropertyDescriptor(message, "content")!.get!;
			Object.defineProperty(message, "content", {
				get() {
					reads[index]!++;
					return load.call(message);
				},
			});
		}
		ui.send({ ev: "edit", sf: ui.sf, id: field.id, from: 0, to: 0, text: "n", cursor: 1, len: 0 });
		expect(reads).toEqual([1, 1, 1]);
		expect(textOf(ui, ui.surface("screen")!.dock.at(-1)!)).toContain("no matches");
		ui.send({ ev: "edit", sf: ui.sf, id: field.id, from: 1, to: 1, text: "ee", cursor: 3, len: 1 });
		ui.send({ ev: "edit", sf: ui.sf, id: field.id, from: 3, to: 3, text: "dle", cursor: 6, len: 3 });
		expect(reads[0]).toBe(1);
		const page = ui.surface("screen")!;
		expect(textOf(ui, page.main[0]!)).toContain("Listing files.");
		expect(textOf(ui, page.dock.at(-1)!)).toContain("2/2");
		ui.send({ ev: "edit", sf: ui.sf, id: field.id, from: 0, to: 6, text: "please", cursor: 6, len: 6 });
		expect(ui.surface("screen")!.main.map(node => node.p.role)).toEqual(["omp.user"]);
		for (const message of messages) expect(Object.getOwnPropertyDescriptor(message, "content")?.get).toBeDefined();
		expect(Object.getOwnPropertyDescriptor(reply, "providerPayload")?.get).toBeDefined();
		expect(Object.getOwnPropertyDescriptor(result, "details")?.get).toBeDefined();
	});

	it("filters the page to the matching turns and Escape leaves the filter, then the page", async () => {
		await using ui = await rewind();
		ui.type("f");
		const field = find(ui, ui.surface("screen")!.dock, "input")!;
		expect(field.p).toMatchObject({ text: "", prompt: "filter: ", sendable: false });
		ui.send({ ev: "edit", sf: ui.sf, id: field.id, from: 0, to: 0, text: "second", cursor: 6, len: 0 });

		let page = ui.surface("screen")!;
		expect(page.main.map(sig)).toEqual(["card:omp.user", "col:omp.assistant"]);
		expect(parts(ui, page.main[1]!)).toEqual(["md [pick]"]);
		expect(textOf(ui, page!.dock.at(-1)!)).toContain("2/2");
		expect(textOf(ui, page!.dock.at(-1)!)).toContain("Show all");

		ui.send({ ev: "edit", sf: ui.sf, id: field.id, from: 6, to: 6, text: " zzz", cursor: 10, len: 6 });
		page = ui.surface("screen")!;
		expect(page.main.map(sig)).toEqual(["text:omp.rewind.empty"]);
		expect(textOf(ui, page.main[0]!)).toBe('No turns match "second zzz"');
		expect(textOf(ui, page!.dock.at(-1)!)).toContain("no matches");

		ui.type(ESCAPE);
		page = ui.surface("screen")!;
		expect(find(ui, page.dock, "input")).toBeUndefined();
		expect(page.main).toHaveLength(4);

		ui.type(ESCAPE);
		expect(ui.surface("screen")).toBeUndefined();
		expect(fixture.mode.shell.overlays.open()).toBe(false);
	});

	it("replays a long branch's tail first and loads the rest on `a`", async () => {
		const manager = fixture.session.sessionManager;
		for (let index = 0; index < 640; index++) manager.appendMessage(user(`prompt ${index}`));
		await using ui = await rewind();

		let page = ui.surface("screen")!;
		expect(sig(page.main[0]!)).toBe("row:omp.rewind.earlier");
		expect(textOf(ui, page.main[0]!)).toBe("load earlier turns");
		expect(textOf(ui, page!.dock.at(-1)!)).toContain("600/600");
		expect(textOf(ui, page!.dock.at(-1)!)).toContain("earlier turns");

		ui.type("a");
		page = ui.surface("screen")!;
		expect(sig(page.main[0]!)).toBe("card:omp.user");
		expect(textOf(ui, page.main[0]!)).toContain("first prompt");
		// The outline stays on the turn it was on.
		expect(textOf(ui, page!.dock.at(-1)!)).toContain("644/644");
		expect(sig(page.main.at(-1)!)).toBe("card:omp.user [pick]");
	});

	it("shows the totals of the branch's first run, however that run started", async () => {
		// A run an extension starts (`sendCustomMessage(…, { triggerTurn: true })`) opens with no prompt.
		const manager = fixture.session.sessionManager;
		manager.resetLeaf();
		const trigger: CustomMessage = {
			role: "custom",
			customType: "test-trigger",
			content: "check the build",
			display: true,
			attribution: "agent",
			timestamp: 1,
		};
		manager.appendMessage(trigger);
		manager.appendMessage(assistant("the build passes"));
		await using ui = await rewind();

		const reply = ui.surface("screen")!.main.at(-1)!;
		expect(parts(ui, reply)).toEqual(["md [pick]"]);
		expect(hasRole(ui, reply, "omp.turn.usage")).toBe(true);
	});

	it("leaves out the totals of a run the tail opens partway through, until `a` loads its start", async () => {
		const manager = fixture.session.sessionManager;
		manager.appendMessage(user("run the sweep"));
		for (let index = 0; index < 330; index++) {
			manager.appendMessage(bashCall(`call-${index}`));
			manager.appendMessage(bashResult(`call-${index}`));
		}
		manager.appendMessage(assistant("swept"));
		await using ui = await rewind();

		// The tail's totals would count only its part of the run.
		let reply = ui.surface("screen")!.main.at(-1)!;
		expect(parts(ui, reply)).toEqual(["md [pick]"]);
		expect(hasRole(ui, reply, "omp.turn.usage")).toBe(false);

		ui.type("a");
		reply = ui.surface("screen")!.main.at(-1)!;
		expect(parts(ui, reply)).toEqual(["md [pick]"]);
		expect(hasRole(ui, reply, "omp.turn.usage")).toBe(true);
	});

	it("shows the welcome card again, without the old lines, in a new session", async () => {
		// The mode's own frame: it shows the welcome card (the shared test frame starts quiet).
		fixture.useWelcomeFrame();
		await using ui = await nativeShell(fixture.mode.shell);
		fixture.mode.present(() => "an old line");
		expect(ui.surface("inline")?.main.map(sig)).toEqual(["spacer", "card:omp.welcome", "spacer", "text"]);
		await fixture.mode.handleClearCommand();

		expect(ui.surface("inline")!.main.map(sig)).toEqual(["spacer", "card:omp.welcome", "spacer"]);
	});
});

describe("native rewind page at a fork behind entries between turns", () => {
	const fixture = interactiveFixture("pi-rewind-fork-");

	beforeEach(() => {
		// A reminder journaled between turns is where the branches part: `hi` under it, and a second reminder
		// leading to `hi again` (the current branch).
		const manager = fixture.session.sessionManager;
		manager.appendMessage(user("start"));
		manager.appendMessage(assistant("started"));
		const reminder = manager.appendCustomEntry("date-cwd-reminder", {});
		manager.appendMessage(user("hi"));
		manager.appendMessage(assistant("hello"));
		manager.branch(reminder);
		manager.appendCustomEntry("date-cwd-reminder", {});
		manager.appendMessage(user("hi again"));
		manager.appendMessage(assistant("hello again"));
	});

	async function rewind() {
		const ui = await nativeShell(fixture.mode.shell);
		try {
			await fixture.mode.showUserMessageSelector();
			return ui;
		} catch (error) {
			await ui[Symbol.asyncDispose]();
			throw error;
		}
	}

	/** The strip's columns, and which one is active. */
	function columns(ui: Ui): { heads: string[]; active: number } {
		const strip = ui.surface("screen")!.main.find(node => node.p.role === "omp.rewind.strip")!;
		const cols = strip.c.map(id => ui.get(id));
		return {
			heads: cols.map(col => textOf(ui, ui.get(col.c[0]!))),
			active: cols.findIndex(col => col.p.tone === "accent"),
		};
	}

	it("marks the forking turn with its branch count, and its strip once outlined", async () => {
		await using ui = await rewind();
		const main = ui.surface("screen")!.main;
		expect(main.map(sig)).toEqual([
			"card:omp.user",
			"col:omp.assistant",
			"text:omp.rewind.fork",
			"card:omp.user",
			"col:omp.assistant",
		]);
		const marker = main[2]!;
		expect(marker.p).toMatchObject({ title: "2 branches here", wrap: "none", actions: { click: "rewind-fork" } });
		expect(textOf(ui, marker)).toEndWith("2");

		ui.send({ ev: "action", sf: ui.sf, id: marker.id, act: "rewind-fork" });
		const page = ui.surface("screen")!;
		expect(page.main.map(sig)).toEqual(["card:omp.user", "col:omp.assistant", "row:omp.rewind.strip"]);
		const { heads, active } = columns(ui);
		expect(heads).toHaveLength(2);
		expect(heads[1]).toContain("hi");
		expect(active).toBe(0);
	});

	it("slides only between the branches with ←/→ at a fork", async () => {
		await using ui = await rewind();
		ui.type(UP);
		ui.type(LEFT);
		expect(columns(ui).active).toBe(0);
		ui.type(RIGHT);
		ui.type(RIGHT);
		expect(columns(ui).active).toBe(1);
		ui.type(LEFT);
		ui.type(LEFT);
		expect(columns(ui).active).toBe(0);
	});
});

describe("native rewind page items", () => {
	const fixture = interactiveFixture("pi-rewind-items-");
	const ENTER = "\r";

	function call(id: string): AssistantMessage["content"][number] {
		return { type: "toolCall", id, name: "bash", arguments: { command: "ls" } };
	}

	/** `go`, then a reply with `content` (its calls answered), then a closing reply `done`. */
	function seed(content: AssistantMessage["content"]): void {
		const manager = fixture.session.sessionManager;
		manager.appendMessage(user("go"));
		const reply: AssistantMessage = { ...assistant(""), content, stopReason: "toolUse" };
		manager.appendMessage(reply);
		for (const part of content) if (part.type === "toolCall") manager.appendMessage(bashResult(part.id));
		manager.appendMessage(assistant("done"));
		// Thinking draws once the session has shown some.
		fixture.mode.noteDisplayableThinkingContent(reply);
	}

	async function rewind() {
		const ui = await nativeShell(fixture.mode.shell);
		try {
			await fixture.mode.showUserMessageSelector();
			return ui;
		} catch (error) {
			await ui[Symbol.asyncDispose]();
			throw error;
		}
	}

	/** Rewind on the item `ups` stops above the latest, and the branch it leaves: each message's role and parts. */
	async function rewindAt(ups: number): Promise<string[]> {
		await using ui = await rewind();
		for (let index = 0; index < ups; index++) ui.type(UP);
		ui.type(ENTER);
		for (let wait = 0; wait < 400 && ui.surface("screen"); wait++) await Bun.sleep(5);
		return fixture.session.sessionManager.getBranch().flatMap(entry => {
			if (entry.type !== "message") return [];
			const message = entry.message;
			if (message.role === "assistant")
				return [
					`assistant ${message.content.map(part => (part.type === "toolCall" ? part.id : part.type)).join(",")} (${message.stopReason})`,
				];
			if (message.role === "toolResult") return [`result ${message.toolCallId}`];
			return [message.role];
		});
	}

	it("steps over each part of a reply, marking the picked part's own node and every item after it", async () => {
		seed([
			{ type: "thinking", thinking: "Weighing the options." },
			{ type: "text", text: "I will look" },
			call("c1"),
		]);
		await using ui = await rewind();
		const step = (): string[][] => {
			const main = ui.surface("screen")!.main;
			return main.map(node => [sig(node), ...parts(ui, node)]);
		};
		// The latest reply's text.
		expect(step()).toEqual([
			["card:omp.user"],
			["col:omp.assistant", "section:omp.thinking", "md"],
			["tool:omp.tool.bash"],
			["col:omp.assistant", "md [pick]"],
		]);
		ui.type(UP);
		expect(step()).toEqual([
			["card:omp.user"],
			["col:omp.assistant", "section:omp.thinking", "md"],
			["tool:omp.tool.bash [pick]"],
			["col:omp.assistant [drop]", "md"],
		]);
		ui.type(UP);
		ui.type(UP);
		expect(step()).toEqual([
			["card:omp.user"],
			["col:omp.assistant", "section:omp.thinking [pick]", "md [drop]"],
			["tool:omp.tool.bash [drop]"],
			["col:omp.assistant [drop]", "md"],
		]);
		ui.type(UP);
		expect(step()).toEqual([
			["card:omp.user [pick]"],
			["col:omp.assistant [drop]", "section:omp.thinking", "md"],
			["tool:omp.tool.bash [drop]"],
			["col:omp.assistant [drop]", "md"],
		]);
		// A click on a part outlines it.
		const thinking = ui.get(ui.surface("screen")!.main[1]!.c[0]!);
		ui.send({ ev: "action", sf: ui.sf, id: thinking.id, act: "rewind-pick" });
		expect(step()[1]).toEqual(["col:omp.assistant", "section:omp.thinking [pick]", "md [drop]"]);
	});

	describe("rewinding", () => {
		beforeEach(() =>
			seed([
				{ type: "thinking", thinking: "Weighing the options." },
				call("c1"),
				{ type: "text", text: "next" },
				call("c2"),
			]),
		);

		it("drops a picked user message, its text back in the editor", async () => {
			expect(await rewindAt(5)).toEqual([]);
			expect(fixture.mode.composer.text()).toBe("go");
		});

		it("keeps a reply's last tool call as recorded, with every result", async () => {
			expect(await rewindAt(1)).toEqual([
				"user",
				"assistant thinking,c1,text,c2 (toolUse)",
				"result c1",
				"result c2",
			]);
		});

		it("cuts a reply after a tool call another follows, keeping its result", async () => {
			expect(await rewindAt(3)).toEqual(["user", "assistant thinking,c1 (toolUse)", "result c1"]);
		});

		it("cuts a reply after its thinking", async () => {
			expect(await rewindAt(4)).toEqual(["user", "assistant thinking (stop)"]);
		});

		it("cuts a reply after its text, keeping the calls above it with their results", async () => {
			expect(await rewindAt(2)).toEqual(["user", "assistant thinking,c1,text (stop)", "result c1"]);
		});

		it("keeps the cut-off line as a branch", async () => {
			await rewindAt(3);
			const manager = fixture.session.sessionManager;
			const original = manager
				.getEntries()
				.find(
					entry =>
						entry.type === "message" && entry.message.role === "assistant" && entry.message.content.length === 4,
				);
			expect(original).toBeDefined();
		});
	});
});
