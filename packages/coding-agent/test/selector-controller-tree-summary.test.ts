import { afterEach, beforeAll, beforeEach, describe, expect, it, type Mock, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import { createRoot, type JSXNode, type KeyEvent, type UiNode } from "@oh-my-pi/pi-tui";
import { bubbleKey, pathTo } from "@oh-my-pi/pi-tui/dispatch";
import { initTheme } from "../src/ui/theme/service";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import type { InputOrigin } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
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
		origin: InputOrigin;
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
	withRewind: Mock<(abort: boolean, move: () => Promise<unknown>) => Promise<unknown>>;
	/** For each summary choice, then each navigation, whether it ran inside the session's rewind. */
	insideRewind: { choices: boolean[]; navigations: boolean[] };
}

function createHarness(summaryChoice: string): TreeSummaryHarness {
	const navigation = Promise.withResolvers<void>();
	const root: SessionTreeNode = {
		entry: {
			type: "message",
			id: "root",
			parentId: null,
			timestamp: "2026-01-01T00:00:00Z",
			message: { role: "user", content: "Root prompt", timestamp: 1 },
		},
		children: [],
	};
	let rewinding = false;
	const insideRewind = { choices: [] as boolean[], navigations: [] as boolean[] };
	const withRewind = vi.fn(async (_abort: boolean, move: () => Promise<unknown>) => {
		rewinding = true;
		try {
			return await move();
		} finally {
			rewinding = false;
		}
	});
	const showHookSelector = vi.fn<ShowHookSelector>(async () => {
		insideRewind.choices.push(rewinding);
		return summaryChoice;
	});
	const navigateTree = vi.fn<NavigateTree>(async () => {
		insideRewind.navigations.push(rewinding);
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
		showError: vi.fn(),
		showHookSelector,
		keybindings: { keysFor: () => ["escape"], matches: () => false },
		showHookEditor: vi.fn(),
		showWorking: vi.fn(),
		clearWorking: vi.fn(() => true),
		maintenanceInterruptKey: () => "escape",
		renderInitialMessages: vi.fn(),
		reloadTodos: vi.fn(async () => {}),
		session: {
			navigateTree,
			withRewind,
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
		withRewind,
		insideRewind,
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
			// The person picked the entry: an explicit request, which may summarize after a refused run.
			origin: "outside",
		});
	});

	// Failure mode: the summary choice waits between the rewind's abort and its move with queue drains running, so a
	// background delivery the abort left waiting is recorded on the branch the move then leaves.
	it("asks for the summary choice and navigates inside the session's rewind, with no run to stop", async () => {
		cfgBranchSummaryEnabled.set(Settings.instance, true);
		const harness = createHarness("No summary");
		await harness.controller.showTreeSelector();
		harness.press(ENTER);
		await harness.navigation;

		expect(harness.withRewind).toHaveBeenCalledTimes(1);
		expect(harness.withRewind).toHaveBeenCalledWith(false, expect.any(Function));
		expect(harness.insideRewind).toEqual({ choices: [true], navigations: [true] });
	});
});
