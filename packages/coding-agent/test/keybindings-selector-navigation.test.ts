import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { KeybindingsManager, setKeybindings } from "@oh-my-pi/pi-coding-agent/config/keybindings/keybindings";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { Extension } from "@oh-my-pi/pi-coding-agent/extensibility/inventory/types";
import { HistoryStorage } from "@oh-my-pi/pi-coding-agent/session/history-storage";
import type { SessionMessageEntry, SessionTreeNode } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { TempDir } from "@oh-my-pi/pi-utils";
import { ExtensionListModel } from "../src/ui/overlays/panels/extension-list-model";
import { HistorySearch } from "../src/ui/overlays/pickers/history-search";
import { RewindSelector } from "../src/ui/overlays/pickers/rewind-selector";
import { SessionSelector } from "../src/ui/overlays/pickers/session-selector";
import { TreeSelector } from "../src/ui/overlays/pickers/tree-selector";
import { type LayerTerminal, mountLayer } from "./helpers/layer-terminal";

const CTRL_N = "\x0e";
const CTRL_P = "\x10";
const ALT_UP = "\x1b[1;3A";
const ALT_DOWN = "\x1b[1;3B";
const SHIFT_LEFT = "\x1b[1;2D";
const SHIFT_RIGHT = "\x1b[1;2C";
const HOME = "\x1b[H";
const END = "\x1b[F";
const PAGE_UP = "\x1b[5~";
const PAGE_DOWN = "\x1b[6~";
const TEST_KEYBINDINGS = KeybindingsManager.inMemory({ "tui.select.up": "ctrl+p", "tui.select.down": "ctrl+n" });
// Branch navigation ships unbound; traversal tests opt into the documented Shift+arrow bindings.
const BRANCH_KEYBINDINGS = KeybindingsManager.inMemory({
	"app.tree.previousBranch": "shift+left",
	"app.tree.nextBranch": "shift+right",
});

const tempDirs: TempDir[] = [];
const mounted: LayerTerminal[] = [];

beforeAll(() => {
	// The default registry is TUI-only; the app registry carries the `app.tree.*` branch bindings.
	setKeybindings(KeybindingsManager.inMemory());
});

afterEach(async () => {
	for (const selector of mounted.splice(0)) selector.dispose();
	setKeybindings(KeybindingsManager.inMemory());
	HistoryStorage.close();
	await Bun.sleep(0);
	await Promise.all(tempDirs.splice(0).map(tempDir => tempDir.remove().catch(() => {})));
});

/** Mounts a selector whose `onSelect` records into the returned list; `press` sends each key then Enter. */
function mount(render: (onSelect: (value: string) => void) => unknown, fullscreen = false) {
	const selected: string[] = [];
	const layer = mountLayer(() => render(value => selected.push(value)) as never, { fullscreen });
	mounted.push(layer);
	const press = (...keys: string[]) => {
		for (const key of keys) {
			layer.handleInput(key);
			layer.handleInput("\n");
		}
		return selected;
	};
	return { layer, selected, press };
}

const mountTree = (roots: SessionTreeNode[], currentLeafId: string) =>
	mount(onSelect => TreeSelector({ roots, currentLeafId, terminalHeight: 40, onSelect, onCancel: () => {} }), true);

const toolResult = (text: string): AgentMessage => ({
	role: "toolResult",
	toolCallId: `call-${text}`,
	toolName: "read",
	content: [{ type: "text", text }],
	isError: false,
	timestamp: 2,
});

/** A tree node; a `model` node is a model_change entry the default filter hides. */
function node(
	id: string,
	children: SessionTreeNode[] = [],
	message: AgentMessage | "model" = { role: "user", content: id, timestamp: 1 },
): SessionTreeNode {
	const base = { id, parentId: null, timestamp: "2024-01-01T00:00:00Z" };
	for (const child of children) child.entry.parentId = id;
	return {
		entry:
			message === "model"
				? { ...base, type: "model_change", model: "test/model" }
				: { ...base, type: "message", message },
		children,
	};
}

function createExtension(id: string): Extension {
	return {
		id,
		kind: "tool",
		name: id,
		displayName: id,
		description: id,
		path: `/tmp/${id}.md`,
		source: { provider: "test-provider", providerName: "Test Provider", level: "project" },
		state: "active",
		raw: {},
	};
}

async function mountHistory(prompts: string[]) {
	const dir = TempDir.createSync("omp-history-nav-");
	tempDirs.push(dir);
	HistoryStorage.close();
	const storage = HistoryStorage.open(dir.join("history.db"));
	// add() batches writes behind a 100ms timer; fake timers make the flush instant.
	vi.useFakeTimers();
	try {
		const writes = prompts.map(prompt => storage.add(prompt));
		vi.advanceTimersByTime(100);
		await Promise.all(writes);
	} finally {
		vi.useRealTimers();
	}
	return mount(onSelect => HistorySearch({ source: storage, onSelect, onCancel: () => {} }));
}

describe("selector navigation keybindings", () => {
	it("uses tui.select.down in the session selector and session tree", () => {
		setKeybindings(TEST_KEYBINDINGS);
		const session = (id: string) => ({
			path: `/tmp/${id}.jsonl`,
			id,
			cwd: "/tmp",
			title: id,
			created: new Date("2024-01-01T00:00:00Z"),
			modified: new Date("2024-01-02T00:00:00Z"),
			messageCount: 1,
			size: 0,
			firstMessage: `${id} first message`,
			allMessagesText: `${id} first message`,
		});
		const sessions = mount(onSelect =>
			SessionSelector({
				sessions: [session("session-a"), session("session-b")],
				onSelect: info => onSelect(info.path),
				onCancel: () => {},
			}),
		);
		expect(sessions.press(CTRL_N)).toEqual(["/tmp/session-b.jsonl"]);
		expect(mountTree([node("root", [node("child")])], "root").press(CTRL_N)).toEqual(["child"]);
	});

	it("traverses actual turns and jumps to first/last visible tree items", () => {
		const assistant: AgentMessage = {
			role: "assistant",
			content: [{ type: "text", text: "Working on it" }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "test",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: 2,
		};
		const roots = [
			node("first-user", [
				node(
					"assistant",
					[
						node(
							"first-tool-result",
							[node("second-user", [node("trailing-tool-result", [], toolResult("second"))])],
							toolResult("first"),
						),
					],
					assistant,
				),
			]),
		];
		expect(mountTree(roots, "trailing-tool-result").press(ALT_UP, ALT_UP, ALT_UP, ALT_DOWN, END, HOME)).toEqual([
			"second-user",
			"assistant",
			"first-user",
			"assistant",
			"trailing-tool-result",
			"first-user",
		]);
	});

	it("honors configured row bindings before Alt+Up and Alt+Down turn traversal", () => {
		setKeybindings(KeybindingsManager.inMemory({ "tui.select.up": "alt+up", "tui.select.down": "alt+down" }));
		const roots = [node("first-user", [node("tool-result", [node("second-user")], toolResult("file"))])];
		expect(mountTree(roots, "first-user").press(ALT_DOWN, ALT_UP)).toEqual(["tool-result", "first-user"]);
	});

	it("uses rendered tree order for Home and End across branches", () => {
		const roots = [node("root", [node("active-branch"), node("inactive-branch")])];
		// Side branches list before the line they left goes on: the active branch is last.
		expect(mountTree(roots, "active-branch").press(END, HOME)).toEqual(["active-branch", "root"]);
	});

	it("leaves branch navigation unbound by default and follows configured bindings", () => {
		const roots = () => [node("root", [node("active-branch"), node("sibling-branch")])];
		// Default registry: Shift+arrows do nothing, so Enter re-selects the starting row.
		expect(mountTree(roots(), "active-branch").press(SHIFT_RIGHT, SHIFT_LEFT)).toEqual([
			"active-branch",
			"active-branch",
		]);
		setKeybindings(KeybindingsManager.inMemory({ "app.tree.nextBranch": "ctrl+n" }));
		expect(mountTree(roots(), "active-branch").press(CTRL_N)).toEqual(["sibling-branch"]);
	});

	it.each([
		[
			"cycles visible branches through filtered heads",
			[
				node("root", [
					node("active-branch"),
					node("filtered-branch", [], "model"),
					node("promoted-head", [node("promoted-message")], "model"),
				]),
			],
			"active-branch",
			[SHIFT_RIGHT, SHIFT_LEFT],
			["promoted-message", "active-branch"],
		],
		[
			"wraps Shift+Left past a branch head that is itself a fork",
			[node("root", [node("a", [node("a1"), node("a2")]), node("b")])],
			"a1",
			Array(5).fill(SHIFT_LEFT),
			["a2", "a", "b", "a1", "a2"],
		],
		[
			"continues across nested fork depths",
			[
				node("root", [
					node("outer-active", [node("inner-active", [node("inner-leaf")]), node("inner-sibling")]),
					node("outer-sibling"),
				]),
			],
			"inner-leaf",
			[SHIFT_RIGHT, SHIFT_RIGHT, SHIFT_LEFT],
			["outer-sibling", "outer-active", "outer-sibling"],
		],
	])("branch navigation %s", (_name, roots, leaf, keys, expected) => {
		setKeybindings(BRANCH_KEYBINDINGS);
		expect(mountTree(roots, leaf).press(...keys)).toEqual(expected);
	});

	/** What a run that worked on after its last reply saves beside `reply`, and a sampling change made there. */
	function journalBeside(reply: SessionTreeNode): SessionTreeNode {
		const base = { parentId: reply.entry.id, activeLeafId: reply.entry.id, timestamp: "2024-01-01T00:00:00Z" };
		reply.children.unshift(
			{ entry: { ...base, id: `${reply.entry.id}-time`, type: "custom", customType: "active-time" }, children: [] },
			{ entry: { ...base, id: `${reply.entry.id}-sampling`, type: "sampling_change", sampling: {} }, children: [] },
		);
		return reply;
	}

	it("finds no branch in a session that only has bookkeeping journaled beside it", () => {
		setKeybindings(BRANCH_KEYBINDINGS);
		const last = journalBeside(node("reply-3"));
		const second = journalBeside(node("reply-2", [node("prompt-3", [last])]));
		const first = journalBeside(node("reply-1", [node("prompt-2", [second])]));
		const tree = mountTree([node("prompt-1", [first])], "reply-3");
		expect(tree.press(SHIFT_LEFT, SHIFT_LEFT, SHIFT_RIGHT)).toEqual(["reply-3", "reply-3", "reply-3"]);
		// Alt+A lists the bookkeeping too; it still is no branch.
		tree.layer.handleInput("\x1ba");
		expect(tree.press(SHIFT_LEFT)).toEqual(["reply-3", "reply-3", "reply-3", "reply-3"]);
	});

	it("still finds the branches of a fork that has bookkeeping beside them", () => {
		setKeybindings(BRANCH_KEYBINDINGS);
		const fork = journalBeside(node("fork", [node("active-branch"), node("sibling-branch")]));
		expect(mountTree([node("root", [fork])], "active-branch").press(SHIFT_RIGHT, SHIFT_RIGHT)).toEqual([
			"sibling-branch",
			"active-branch",
		]);
	});

	it("recomputes branch targets after the filter changes", () => {
		setKeybindings(BRANCH_KEYBINDINGS);
		const tree = mountTree(
			[node("root", [node("active-branch"), node("model-branch", [], "model")])],
			"active-branch",
		);
		tree.press(SHIFT_RIGHT);
		// Alt+A reveals the model-change branch hidden by the default filter.
		tree.layer.handleInput("\x1ba");
		expect(tree.press(SHIFT_RIGHT)).toEqual(["active-branch", "model-branch"]);
	});

	it("uses PageUp and PageDown to move by a visible page in the session tree", () => {
		let chain = node("node-25");
		for (let index = 24; index >= 0; index--) chain = node(`node-${index}`, [chain]);
		expect(mountTree([chain], "node-0").press(PAGE_DOWN, PAGE_UP)).toEqual(["node-20", "node-0"]);
	});

	it("uses tui.select.up in the esc-esc rewind selector", async () => {
		await Settings.init({ inMemory: true, cwd: process.cwd() });
		try {
			setKeybindings(TEST_KEYBINDINGS);
			const ids = ["first", "second", "third"];
			const entries: SessionMessageEntry[] = ids.map((id, index) => ({
				type: "message",
				id,
				parentId: index === 0 ? null : ids[index - 1]!,
				timestamp: "2024-01-01T00:00:00Z",
				message: { role: "user", content: `${id} prompt`, timestamp: 1 },
			}));
			const rewind = mount(onSelect => RewindSelector({ entries, onSelect, onCancel: () => {} }), true);
			expect(rewind.press(CTRL_P)).toEqual(["second"]);
		} finally {
			resetSettingsForTest();
		}
	});

	it("navigates the extension list with tui.select.down while bare j/k feed the search filter", () => {
		setKeybindings(TEST_KEYBINDINGS);
		const list = new ExtensionListModel(["tool-a", "tool-b"].map(createExtension));
		list.key("ctrl+n", undefined);
		expect(list.selectedExtension()?.id).toBe("tool-a");
		const search = new ExtensionListModel(["jira", "json", "apple"].map(createExtension));
		for (const ch of "jira") search.key(ch, ch);
		expect(search.search.text).toBe("jira");
	});

	it("uses tui.select.down in history search", async () => {
		setKeybindings(TEST_KEYBINDINGS);
		const history = await mountHistory(["old prompt", "middle prompt", "new prompt"]);
		expect(history.press(CTRL_N)).toEqual(["middle prompt"]);
	});

	it("supports page and home/end navigation in history search", async () => {
		// getRecent returns newest-first, so index 0 is "p14" and index 14 is "p0".
		const history = await mountHistory(Array.from({ length: 15 }, (_, i) => `p${i}`));
		// 0 → 10 (p4), End → 14 (p0), 14 → 4 (p10), Home → 0 (p14).
		expect(history.press(PAGE_DOWN, END, PAGE_UP, HOME)).toEqual(["p4", "p0", "p10", "p14"]);
	});
});
