/** `/permissions`, `/guard` and the mode key: the approval mode each leaves the session in, and what it answers. */
import { describe, expect, test, vi } from "bun:test";
import { KEYBINDINGS } from "../../src/config/keybindings/app-keybindings";
import { KeybindingsManager } from "../../src/config/keybindings/keybindings";
import { Settings, type SettingsMirrorSource } from "../../src/config/settings";
import type { GuardDenial, GuardModelStatus } from "../../src/guard/types";
import { InputController } from "../../src/modes/controllers/input-controller";
import { BUILTIN_SLASH_COMMANDS, executeBuiltinSlashCommand } from "../../src/slash-commands/builtin-registry";
import type { ApprovalMode } from "../../src/tools/approval";
import { cfgToolsApprovalMode } from "../../src/tools/settings";
import { acpSlash } from "../helpers/codingagen-29";
import { attachTerminal, createInteractiveModeContext } from "../helpers/interactive-mode-context";
import { action, denial, guard, scriptedModel } from "./harness";

const MODES: ApprovalMode[] = ["always-ask", "always-ask-cached", "write", "guard", "yolo"];
const MODE_KEY = "alt+shift+a";
const HAIKU: GuardModelStatus = { kind: "ok", model: "anthropic/claude-haiku" };
const NO_REVIEWER: GuardModelStatus = { kind: "unavailable", reason: "no credentials" };
const OLDER = { id: "older", at: 1, toolCallId: "call-1", toolName: "bash", summary: "cd repo &&", rationale: "No." };
const NEWER = { ...OLDER, id: "newer", at: 2, toolCallId: "call-2" };

interface Start {
	mode: ApprovalMode;
	/** The mode in the user's own settings; `mode` unless given. */
	configured?: ApprovalMode;
	/** Started with `--auto-approve`. */
	pinned?: boolean;
	/** The reviewer as guard mode last found it, and the one a review would run on now. */
	modelStatus?: GuardModelStatus;
	reviewer?: GuardModelStatus;
	denials?: readonly GuardDenial[];
}

/** A session open in a terminal, over real settings layers: the user's, and a repository's that ask for yolo. */
function open({ mode, configured = mode, pinned = false, ...state }: Start) {
	const settings = Settings.mirror({} as SettingsMirrorSource, {
		...Settings.isolated().mirrorState(),
		global: { tools: { approvalMode: configured } },
		project: { tools: { approvalMode: "yolo" } },
	}).overlay({ "tools.approvalMode": mode });
	const current = () => cfgToolsApprovalMode.get(settings);
	const allowed: string[] = [];
	const ctx = createInteractiveModeContext({
		settings,
		session: {
			prewarmModelConnection() {},
			approvalModePinned: pinned,
			get approvalMode() {
				return current();
			},
			setApprovalMode(next) {
				cfgToolsApprovalMode.override(settings, next);
				return true;
			},
			guard: {
				stats: { reviews: 12, allowed: 9, denied: 2, escalated: 1, failures: 0, meanLatencyMs: 840 },
				recentDenials: state.denials ?? [],
				modelStatus: state.modelStatus,
				reviewerStatus: () => state.reviewer ?? HAIKU,
				approveDenial: id => allowed.push(id) > 0,
			},
		},
	});
	const term = attachTerminal(ctx);
	new InputController(ctx).setupKeyHandlers();
	/** The same session behind a host without a TUI. */
	const acp = acpSlash(ctx.session, { settings });
	ctx.showStatus = ctx.showWarning = acp.output;
	return {
		ctx,
		term,
		current,
		configured: () => settings.operatorUnderlyingValue(cfgToolsApprovalMode),
		/** The blocked calls allowed so far. */
		allowed,
		/** What the session has answered so far, in the TUI or to the other host. */
		answers: () => acp.output.mock.calls.map(([text]) => text),
		acp,
		/** Runs `command` in the TUI. `pick` chooses from the picker's rows; without it, no picker may open. */
		async type(command: string, pick?: (rows: string[], preselected?: string) => string | undefined) {
			ctx.showHookSelector = async (_title, options, dialog) => {
				if (!pick) throw new Error(`${command} opened a picker`);
				const rows = options.map(option => (typeof option === "string" ? option : option.label));
				return pick(rows, rows[dialog?.initialIndex ?? -1]);
			};
			expect(await executeBuiltinSlashCommand(command, { ctx, draftDetached: true })).toBe(true);
		},
		[Symbol.dispose]: () => term.dispose(),
	};
}

describe("approval mode", () => {
	// Each row: the session's mode, the configured mode, what the user enters, and the mode after each entry.
	// Every answer names the mode it leaves the session in and says what that mode does.
	test.each<[ApprovalMode, ApprovalMode, string[], ApprovalMode[]]>([
		["write", "always-ask", MODES.map(mode => `/permissions  ${mode.toUpperCase()} `), MODES],
		["always-ask", "write", Array(6).fill(MODE_KEY), [...MODES.slice(1), "always-ask", "always-ask-cached"]],
		// Turning guard off returns to the mode it replaced, however and however often it was turned on.
		["always-ask-cached", "yolo", ["/guard", "/guard"], ["guard", "always-ask-cached"]],
		["write", "yolo", ["/guard  ON ", "/guard on", "/guard Off", "/guard off"], ["guard", "guard", "write", "write"]],
		["write", "yolo", ["/permissions guard", "/permissions guard", "/guard off"], ["guard", "guard", "write"]],
		["write", "yolo", [MODE_KEY, "/guard off"], ["guard", "write"]],
		// A session that started in guard returns to the user's configured mode, or asks when that is guard too.
		["guard", "write", ["/guard off"], ["write"]],
		["guard", "guard", ["/guard off"], ["always-ask"]],
	])("in %s with %s configured, %j", async (mode, configured, entries, expected) => {
		using session = open({ mode, configured });
		const modes: ApprovalMode[] = [];
		for (const entry of entries) {
			if (entry === MODE_KEY) session.term.press(entry);
			else expect(await session.acp.run(entry)).toEqual({ consumed: true });
			modes.push(session.current());
		}
		expect(modes).toEqual(expected);
		const naming = (mode: ApprovalMode) => expect.stringMatching(new RegExp(`\\b${mode} (on\\. |\\().+`, "i"));
		expect(session.answers()).toEqual(expected.map(naming));
		expect(session.configured()).toBe(configured);
	});

	test("a session pinned to yolo by --auto-approve refuses every other mode, and says why", async () => {
		using session = open({ mode: "yolo", configured: "write", pinned: true });
		session.term.press(MODE_KEY);
		await session.type("/permissions");
		await session.type("/permissions write");
		for (const command of ["/permissions guard", "/guard on", "/guard"]) await session.acp.run(command);
		expect(session.answers()).toEqual(Array(6).fill(expect.stringContaining("pinned to yolo")));
		expect(session.current()).toBe("yolo");
		expect(session.configured()).toBe("write");
	});

	test("the mode key acts once per press, keeps the draft and replaces its last notice", () => {
		using session = open({ mode: "write" });
		session.ctx.composer.setText("keep my draft");
		session.term.press(MODE_KEY);
		session.term.press(MODE_KEY, { kind: "release" });
		expect(session.current()).toBe("guard");
		expect(session.ctx.composer.text()).toBe("keep my draft");
		expect(session.ctx.showStatus).toHaveBeenCalledWith(expect.stringContaining("guard"), { key: "approval-mode" });
	});

	test("no other action uses the mode key, and Shift+Tab still cycles thinking", () => {
		const keys = KeybindingsManager.inMemory();
		const actions = Object.keys(KEYBINDINGS) as (keyof typeof KEYBINDINGS)[];
		expect(keys.keysFor("app.approvalMode.cycle")).toEqual([MODE_KEY]);
		expect(actions.filter(id => keys.keysFor(id).includes(MODE_KEY))).toHaveLength(1);
		expect(keys.keysFor("app.thinking.cycle")).toEqual(["shift+tab"]);
	});
});

describe("answers", () => {
	// The last column is the mode afterwards, where the command changes it.
	test.each<[string, Start, RegExp, ApprovalMode?]>([
		["/permissions", { mode: "write", configured: "yolo" }, /\bwrite\b[^]*Usage: \/permissions/],
		["/guard", { mode: "guard", configured: "write" }, /^Guard off\b/, "write"],
		["/guard on", { mode: "write", modelStatus: NO_REVIEWER }, /no reviewer.*no credentials/, "guard"],
		["/guard status", { mode: "write" }, /^Guard: off.*\bwrite\b.*\nReviewer: anthropic\/claude-haiku\n/],
		["/guard status", { mode: "yolo", reviewer: NO_REVIEWER }, /unavailable.*no credentials/],
		["/guard status", { mode: "guard", modelStatus: HAIKU }, /^Guard: on\nReviewer: anthropic\/claude-haiku\n/],
		["/guard status", { mode: "guard" }, /12.*allowed 9.*denied 2.*escalated 1.*failed 0\n.*\b840ms$/],
		["/guard denials", { mode: "guard" }, /not blocked anything/],
	])("%s in %j", async (command, start, answer, modeAfter = start.mode) => {
		using session = open(start);
		expect(await session.acp.run(command)).toEqual({ consumed: true });
		expect(session.acp.printed()).toMatch(answer);
		expect(session.current()).toBe(modeAfter);
	});

	test.each(["/permissions yolo now", "/guard status please"])("%s fails with the usage", async command => {
		using session = open({ mode: "write" });
		expect(await session.acp.run(command)).toEqual({ consumed: true, failed: true });
		expect(session.acp.printed()).toContain(`Usage: ${command.split(" ", 1)} [`);
		expect(session.current()).toBe("write");
	});

	test.each<[ApprovalMode, ApprovalMode | undefined]>([
		["write", "yolo"],
		["guard", undefined],
	])("the /permissions picker opens on %s and applies %s", async (mode, choice) => {
		using session = open({ mode, configured: "always-ask" });
		const pick = vi.fn((_rows: string[], _preselected?: string) => choice);
		await session.type("/permissions", pick);
		expect(pick.mock.calls).toEqual([[MODES, mode]]);
		expect(session.current()).toBe(choice ?? mode);
		expect(session.answers()).toEqual(choice ? [expect.stringContaining(choice)] : []);
		expect(session.configured()).toBe("always-ask");
	});

	test("a mode typed in the TUI applies without the picker", async () => {
		using session = open({ mode: "write" });
		await session.type("/permissions  YOLO ");
		expect(session.current()).toBe("yolo");
		expect(session.answers()).toEqual([expect.stringContaining("yolo")]);
	});

	test("/guard completes a started subcommand and leaves the bare command alone", async () => {
		const complete = BUILTIN_SLASH_COMMANDS.find(command => command.name === "guard")!.getArgumentCompletions!;
		const names = async (typed: string) => (await complete(typed))?.map(item => item.label);
		expect(await names("")).toBeUndefined();
		expect([await names("o"), await names("s"), await names("d")]).toEqual([["on", "off"], ["status"], ["denials"]]);
	});
});

describe("/guard denials", () => {
	test("lists the blocked calls newest first, each on one clean line, and allows none", async () => {
		const newer = { ...NEWER, summary: "git push\x1b[31m --force", rationale: "Not\nrequested." };
		using session = open({ mode: "guard", denials: [OLDER, newer] });
		await session.acp.run("/guard denials");
		const lines = ["Recently blocked by guard:", "git push --force", "Not requested.", "cd repo &&", "No."];
		expect(session.acp.printed().split(/\n */)).toEqual(lines);
		expect(session.allowed).toEqual([]);
	});

	test("keeps the twenty newest distinct calls", async () => {
		const limits = { "guard.maxConsecutiveDenials": 50, "guard.maxRecentDenials": 50 };
		const { controller } = guard(scriptedModel(denial()), { settings: limits });
		const items = Array.from({ length: 23 }, (_, index) => `item-${index + 1}`);
		for (const command of [...items, "item-8"]) await controller.review(action({ command }));
		using session = open({ mode: "guard", denials: controller.recentDenials });
		await session.acp.run("/guard denials");
		const newest = items.slice(3).toReversed();
		expect(session.acp.printed().match(/item-\d+/g)).toEqual(["item-8", ...newest.filter(item => item !== "item-8")]);
	});

	test("in the TUI allows the row picked, even when two blocked calls read the same", async () => {
		using session = open({ mode: "guard", denials: [OLDER, NEWER] });
		await session.type("/guard denials", rows => rows.at(-1));
		expect(session.allowed).toEqual(["older"]);
		await session.type("/guard denials", rows => rows[0]);
		expect(session.allowed).toEqual(["older", "newer"]);
		// The transcript reports the approval, so the command adds no notice of its own.
		expect(session.answers()).toEqual([]);
	});
});
