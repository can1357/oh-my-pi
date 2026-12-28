import { afterEach, beforeAll, beforeEach, describe, expect, it, type Mock, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import type { UserMessage } from "@oh-my-pi/pi-ai";
import { createRoot, type JSXNode, type KeyEvent, type UiNode } from "@oh-my-pi/pi-tui";
import { bubbleKey, pathTo } from "@oh-my-pi/pi-tui/dispatch";
import { initTheme } from "../src/ui/theme/service";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import type { SessionTreeNode } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";

import { cfgBranchSummaryEnabled } from "@oh-my-pi/pi-coding-agent/session/context-settings";

const ENTER: KeyEvent = { id: "enter", kind: "press", raw: "\r" };
const SHIFT_ENTER: KeyEvent = { id: "shift+enter", kind: "press", raw: "\x1b[13;2u" };

let settingsState: SettingsTestState | undefined;

beforeAll(() => {
	initTheme();
});

beforeEach(async () => {
	settingsState = beginSettingsTest();
	await Settings.init({ inMemory: true });
});

afterEach(() => {
	restoreSettingsTestState(settingsState);
	settingsState = undefined;
});

type NavigateTree = (
	entryId: string,
	options: {
		summarize: boolean;
		customInstructions: string | undefined;
		allowAskReopen: boolean;
		requireIdle: boolean;
	},
) => Promise<{ cancelled: boolean }>;
type ShowHookSelector = (title: string, options: string[]) => Promise<string | undefined>;

interface TreeSummaryHarness {
	controller: SelectorController;
	navigateTree: Mock<NavigateTree>;
	navigation: Promise<void>;
	/** Press `key` on the shown tree picker (from its `picker` node up, as the terminal routes it). */
	press(key: KeyEvent): void;
	showHookSelector: Mock<ShowHookSelector>;
	/** The first error shown. */
	error: Promise<string>;
}

function createHarness(
	summaryChoice: string,
	message: UserMessage = { role: "user", content: "Root prompt", timestamp: 1 },
): TreeSummaryHarness {
	const navigation = Promise.withResolvers<void>();
	const error = Promise.withResolvers<string>();
	const root: SessionTreeNode = {
		entry: {
			type: "message",
			id: "root",
			parentId: null,
			timestamp: "2026-01-01T00:00:00Z",
			message,
		},
		children: [],
	};
	const showHookSelector = vi.fn<ShowHookSelector>(async () => summaryChoice);
	const navigateTree = vi.fn<NavigateTree>(async () => {
		navigation.resolve();
		return { cancelled: false };
	});
	let view: UiNode | undefined;
	const ctx = {
		sessionManager: {
			getTree: () => [root],
			getLeafId: () => null,
			getEntry: (id: string) => (id === root.entry.id ? root.entry : undefined),
			getBranch: () => [],
			appendLabelChange: vi.fn(),
			getSessionName: () => undefined,
		},
		shell: { size: () => ({ columns: 120, rows: 40 }), focused: () => null },
		showEditorAreaDialog: vi.fn((factory: () => JSXNode) => {
			view = createRoot(() => factory() as UiNode);
			return { node: view, closed: false, close: vi.fn() };
		}),
		composer: {
			text: () => "",
			richText: () => [],
			pendingImages: [],
			pendingImageLinks: [],
			setDraft: vi.fn(),
			addKeyHandler: vi.fn(() => () => {}),
		},
		statusLine: { refresh: vi.fn() },
		showStatus: vi.fn(),
		showError: error.resolve,
		showHookSelector,
		keybindings: { keysFor: () => ["escape"], matches: () => false },
		showHookEditor: vi.fn(),
		showWorking: vi.fn(),
		clearWorking: vi.fn(() => true),
		viewInterruptKey: () => "escape",
		renderInitialMessages: vi.fn(),
		reloadTodos: vi.fn(async () => {}),
		session: {
			navigateTree,
			isBusyForSnapshot: false,
			abortBranchSummary: vi.fn(),
		},
	} as unknown as InteractiveModeContext;
	const controller = new SelectorController(ctx);
	return {
		controller,
		navigateTree,
		navigation: navigation.promise,
		press: key => {
			if (!view) throw new Error("Expected tree selector to be shown");
			const picker = findPicker(view);
			bubbleKey(pathTo([view], picker), key);
		},
		showHookSelector,
		error: error.promise,
	};
}

function findPicker(node: UiNode): UiNode {
	if (node.kind === "picker") return node;
	for (const child of node.children()) {
		const found = findPicker(child);
		if (found.kind === "picker") return found;
	}
	return node;
}

describe("SelectorController tree branch summaries", () => {
	it.each([
		["switches without a summary or prompt on plain enter by default", false, ENTER, false, false],
		["summarizes and switches on shift+enter without showing the prompt", false, SHIFT_ENTER, false, true],
		["skips the summary prompt on shift+enter even when branchSummary.enabled is on", true, SHIFT_ENTER, false, true],
		["still offers the summary prompt on plain enter when branchSummary.enabled is on", true, ENTER, true, true],
	])("%s", async (_name, enabled, key, prompts, summarize) => {
		if (enabled) cfgBranchSummaryEnabled.set(Settings.instance, true);
		const harness = createHarness("Summarize");
		await harness.controller.showTreeSelector();
		harness.press(key);
		await harness.navigation;
		if (prompts) {
			expect(harness.showHookSelector).toHaveBeenCalledWith(
				"Summarize branch?",
				["No summary", "Summarize", "Summarize with custom prompt"],
				undefined,
				{ kind: "user" },
			);
		} else {
			expect(harness.showHookSelector).not.toHaveBeenCalled();
		}
		expect(harness.navigateTree).toHaveBeenCalledWith("root", {
			summarize,
			customInstructions: undefined,
			allowAskReopen: true,
			requireIdle: true,
		});
	});

	it("refuses a prompt with a missing recording before asking about a summary", async () => {
		cfgBranchSummaryEnabled.set(Settings.instance, true);
		const harness = createHarness("Summarize", {
			role: "user",
			richText: ["Root prompt ", { type: "audio", n: 1 }],
			content: "Root prompt ",
			timestamp: 1,
		});
		await harness.controller.showTreeSelector();
		harness.press(ENTER);
		const shown = await Promise.race([harness.error, harness.navigation]);
		expect(harness.showHookSelector).not.toHaveBeenCalled();
		expect(shown).toEqual(expect.stringContaining("audio #1"));
		expect(harness.navigateTree).not.toHaveBeenCalled();
	});
});
