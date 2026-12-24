/** The `/copy` picker lists the transcript on screen: a focused subagent's branch, not the main session's. */
import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import { cfgDisplayShowRequestWarnings } from "@oh-my-pi/pi-coding-agent/modes/settings";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import type { SessionMessageEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import * as clipboard from "@oh-my-pi/pi-coding-agent/utils/clipboard";
import { createRoot } from "@oh-my-pi/pi-tui";
import * as copySelectorModule from "../../../src/ui/overlays/pickers/copy-selector";
import { renderRows } from "../../helpers/mode-terminal";
import { assistantMessage } from "../../helpers/ucodingagen14";

function sessionWithReply(reply: string) {
	const entries = [
		{
			type: "message",
			id: "u1",
			parentId: null,
			timestamp: "",
			message: { role: "user", content: "go", timestamp: 1 },
		},
		{
			type: "message",
			id: "a1",
			parentId: "u1",
			timestamp: "",
			message: assistantMessage([{ type: "text", text: reply }], { ttft: 70_000 }),
		},
	] as SessionMessageEntry[];
	return {
		sessionManager: { getBranch: () => entries, getEntries: () => entries, getCwd: () => "/tmp" },
		getToolByName: () => undefined,
		hasBuiltInTool: () => false,
		extensionRunner: undefined,
	};
}

describe("SelectorController.showCopySelector", () => {
	beforeEach(async () => {
		await Settings.init({ inMemory: true, cwd: process.cwd() });
	});
	afterEach(() => {
		vi.restoreAllMocks();
		resetSettingsForTest();
	});

	it.each([true, false])("copies the focused subagent's reply with request warnings %s", async enabled => {
		cfgDisplayShowRequestWarnings.set(Settings.instance, enabled);
		const { CopySelector } = copySelectorModule;
		const copySpy = spyOn(clipboard, "copyToClipboard").mockResolvedValue(undefined);
		let picker: copySelectorModule.CopySelectorProps | undefined;
		spyOn(copySelectorModule, "CopySelector").mockImplementation(props => {
			picker = props;
			return [];
		});
		const close = vi.fn();
		const main = sessionWithReply("main reply");
		const ctx = {
			shell: {
				focus: vi.fn(),
				native: () => false,
				size: () => ({ columns: 120, rows: 40 }),
				overlays: {
					show: vi.fn((factory: () => unknown) => {
						createRoot(factory);
						return { node: {}, closed: false, close };
					}),
				},
			},
			settings: Settings.instance,
			session: main,
			sessionManager: main.sessionManager,
			viewSession: sessionWithReply("worker reply"),
			showStatus: vi.fn(),
		} as unknown as InteractiveModeContext;

		await new SelectorController(ctx).showCopySelector();
		if (!picker) throw new Error("Expected the copy picker");
		const props = picker;
		const listed = renderRows(() => CopySelector(props)).join("\n");
		expect(listed.includes("first token after")).toBe(enabled);
		expect(listed).toContain("worker reply");
		expect(listed).not.toContain("main reply");
		picker.onPick("worker reply", "reply", "turn" as never);

		expect(copySpy).toHaveBeenCalledWith("worker reply");
		expect(close).toHaveBeenCalledTimes(1);
	});
});
