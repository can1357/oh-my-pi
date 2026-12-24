import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { VcsRepo } from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { createTestTerminal, type TestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { KeybindingsManager } from "@oh-my-pi/pi-coding-agent/config/keybindings/keybindings";
import { Settings, withActiveSettings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionRender, ExtensionUiHost } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/render-types";
import type {
	ExtensionCustomFactory,
	ExtensionUIContext,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { extensionOutput, extensionTheme, singleNode } from "../../../src/ui/extensions/render-output";
import type { SessionPick } from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/bundled/annotate/text-source";
import { runAnnotateCommand } from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/bundled/annotate";
import { AnnotateCommand } from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/bundled/annotate/command";
import {
	type AnnotationOverlayContext,
	showCodeReviewOverlay,
	showTextReviewOverlay,
} from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/bundled/annotate/fullscreen";
import { loadAnnotationDrafts } from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/bundled/annotate/draft-store";
import * as externalEditor from "@oh-my-pi/pi-coding-agent/utils/external-editor";
import type {
	CustomCommandAPI,
	CustomCommandContext,
} from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/types";
import type { ReviewPrRef } from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/bundled/review";
import {
	createResolvedReviewTarget,
	type ResolvedReviewTarget,
	type ReviewTargetUI,
} from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/bundled/review/target";
import { buildTextReviewPrompt } from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/bundled/annotate/text-review";
import type { SessionMessageEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import type {
	CodeReviewAnnotation,
	TextReviewAnnotation,
	TextReviewSource,
} from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/bundled/annotate/annotation-types";
import * as gh from "@oh-my-pi/pi-coding-agent/tools/gh";
import { github } from "@oh-my-pi/pi-coding-agent/utils/github";

const ENTER = "\r";
const UP = "\x1b[A";
const RIGHT = "\x1b[C";
const CTRL_E = "\x05";

/** Raw input of the keys these tests press, as key ids. */
const RAW_KEYS: Readonly<Record<string, string>> = {
	"\r": "enter",
	"\x1b": "escape",
	"\t": "tab",
	"\x1b[A": "up",
	"\x1b[B": "down",
	"\x1b[C": "right",
	"\x05": "ctrl+e",
};

/** The UI host a custom view receives (no terminal to hand to an editor: `suspend` just runs). */
const HOST: ExtensionUiHost = { requestRender() {}, size: () => ({ columns: 120, rows: 40 }), suspend: run => run() };

/** Mount a custom view the way the host's overlay does: one root node holding keyboard focus. */
function mountView(output: ExtensionRender): TestTerminal {
	const adapted = extensionOutput(output);
	if (adapted === undefined) throw new Error("custom view drew nothing");
	const node = singleNode(adapted);
	const term = createTestTerminal(() => ({ layer: node }), { columns: 120, rows: 40 });
	term.focus(node);
	return term;
}

/** Feed one raw input chunk: a known key sequence as that key, anything else typed. */
function feed(term: TestTerminal, raw: string): void {
	const id = RAW_KEYS[raw];
	if (id) term.press(id);
	else term.type(raw);
}

const SAMPLE_DIFF = `diff --git a/src/value.ts b/src/value.ts
--- a/src/value.ts
+++ b/src/value.ts
@@ -1 +1 @@
-const value = 1;
+const value = 2;
`;

const API = { cwd: "/workspace" } as unknown as CustomCommandAPI;

function createContext(
	options: {
		selectResults?: Array<string | undefined>;
		branch?: SessionMessageEntry[];
		cwd?: string;
		customKeys?: readonly string[];
		inspectPicker?: (term: TestTerminal) => void;
		customResult?: unknown;
		inputResult?: string;
		editorResult?: string;
	} = {},
) {
	const selectResults = [...(options.selectResults ?? [])];
	const select = vi.fn(async (_title: string, _choices: string[]) => selectResults.shift());
	const pasteToEditor = vi.fn((_text: string) => undefined);
	const notify = vi.fn((_message: string, _type?: "info" | "warning" | "error") => undefined);
	const setStatus = vi.fn((_key: string, _text: string | undefined) => undefined);
	const pickedSelections: SessionPick[] = [];
	let customCalls = 0;
	const custom: ExtensionUIContext["custom"] = async <T>(factory: ExtensionCustomFactory<T>): Promise<T> => {
		customCalls++;
		const completion = Promise.withResolvers<T>();
		let settled = false;
		const done = (result: T): void => {
			if (typeof result === "object" && result !== null && "entry" in result && "content" in result) {
				pickedSelections.push(result as unknown as SessionPick);
			}
			settled = true;
			completion.resolve(result);
		};
		const output = await factory(HOST, extensionTheme(currentTheme()), KeybindingsManager.inMemory(), done);
		if (options.customResult !== undefined) {
			done(options.customResult as T);
			return completion.promise;
		}
		const term = mountView(output);
		try {
			options.inspectPicker?.(term);
			for (const key of options.customKeys ?? [ENTER]) feed(term, key);
		} finally {
			term.dispose();
		}
		if (!settled) throw new Error("custom view did not complete");
		return completion.promise;
	};
	const cwd = options.cwd ?? "/workspace";
	const ctx = {
		hasUI: true,
		cwd,
		sessionManager: {
			getBranch: () => options.branch ?? [],
			getCwd: () => cwd,
			getSessionId: () => "session-1",
			getArtifactsDir: () => null,
		},
		ui: {
			select,
			input: async () => options.inputResult,
			editor: async () => options.editorResult,
			custom,
			pasteToEditor,
			notify,
			setStatus,
		},
	} as unknown as CustomCommandContext;
	const pasted = () => (pasteToEditor.mock.calls[0]?.[0] ?? "") as string;
	return { ctx, select, pasteToEditor, pasted, notify, setStatus, pickedSelections, customCalls: () => customCalls };
}

function userEntry(id: string, content: string): SessionMessageEntry {
	return {
		type: "message",
		id,
		parentId: null,
		timestamp: "2026-09-20T00:00:00.000Z",
		message: { role: "user", content, timestamp: 1 } as AgentMessage,
	};
}

function assistantEntry(id: string, text: string, parentId = "user", toolCallCommand?: string): SessionMessageEntry {
	const content =
		toolCallCommand === undefined
			? [{ type: "text" as const, text }]
			: [{ type: "toolCall" as const, id: `${id}-call`, name: "bash", arguments: { command: toolCallCommand } }];
	return {
		type: "message",
		id,
		parentId,
		timestamp: "2026-09-20T00:00:00.000Z",
		message: {
			role: "assistant",
			content,
			api: "anthropic-messages",
			provider: "anthropic",
			model: "test-model",
			stopReason: "stop",
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: 2,
		} as unknown as AgentMessage,
	};
}

const localTarget = (): ResolvedReviewTarget =>
	createResolvedReviewTarget("uncommitted", "Uncommitted changes", SAMPLE_DIFF, "No uncommitted changes");

/** A text overlay that pastes one whole-text note, optionally asserting the source it was shown. */
const pasteTextNote = (note: string, expected?: { kind: TextReviewSource["kind"]; text: string }) =>
	vi.fn(async (_ctx: AnnotationOverlayContext, source: TextReviewSource) => {
		if (expected) expect(source).toMatchObject(expected);
		return { action: "paste" as const, annotations: [{ scope: "text" as const, note }] };
	});

const noSummary = () =>
	vi.fn(async (): Promise<string> => {
		throw new Error("this source must not request a summary");
	});

/**
 * Mounts a real annotation overlay with the external-editor key remapped to Ctrl+E, feeds
 * `keys`, and resolves with whatever it completed. After each key it yields one macrotask so
 * the microtask chain of an already-resolved mocked editor finishes before the next key.
 */
async function driveEditorOverlay<T>(
	cwd: string,
	keys: readonly string[],
	show: (ctx: CustomCommandContext) => Promise<T | undefined>,
	artifactsDir: string | null = null,
): Promise<T | undefined> {
	const ctx = {
		cwd,
		sessionManager: {
			getCwd: () => cwd,
			getSessionId: () => "session-1",
			getArtifactsDir: () => artifactsDir,
			ensureOnDisk: async () => {},
		},
		ui: {
			notify: vi.fn(),
			custom: async <R>(factory: ExtensionCustomFactory<R>) => {
				let result: R | undefined;
				const output = await factory(
					HOST,
					extensionTheme(currentTheme()),
					KeybindingsManager.inMemory({ "app.editor.external": "ctrl+e" }),
					value => {
						result = value;
					},
				);
				const term = mountView(output);
				try {
					for (const key of keys) {
						feed(term, key);
						await new Promise<void>(resolve => setImmediate(resolve));
					}
				} finally {
					term.dispose();
				}
				return result;
			},
		},
	} as unknown as CustomCommandContext;
	return await show(ctx);
}

const countOccurrences = (text: string, value: string) => text.split(value).length - 1;

async function withTempDir<T>(callback: (directory: string) => Promise<T>): Promise<T> {
	const directory = await mkdtemp(join(tmpdir(), "annotate-contract-"));
	try {
		return await callback(directory);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}

/** A branch whose older reply (selected with Up, Up, Enter) is long enough to need a summary. */
function olderReplyContext(sourceText: string) {
	return createContext({
		branch: [
			userEntry("older-user", "older request"),
			assistantEntry("older", sourceText, "older-user"),
			userEntry("latest-user", "latest request"),
			assistantEntry("latest", "newer reply", "latest-user"),
		],
		customKeys: [UP, UP, ENTER],
	});
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("/annotate contracts", () => {
	it("saves notes from an overlay closed with Escape, restores them on reopen, and drops them on discard", async () => {
		await withTempDir(async artifactsDir => {
			const source = { id: "p", kind: "prompt", label: "Prompt", text: "alpha\nbeta" } as const;
			const session = {
				getArtifactsDir: () => artifactsDir,
				getSessionId: () => "session-1",
				ensureOnDisk: async () => {},
			};
			const show = (ctx: CustomCommandContext) => showTextReviewOverlay(ctx, source);
			await driveEditorOverlay("/w", ["A", "kept", ENTER, "a", "half", "\x1b"], show, artifactsDir);
			const [saved] = await loadAnnotationDrafts(session);
			expect(saved?.state).toMatchObject({
				annotations: [{ annotation: { note: "kept" } }],
				editor: { text: "half" },
			});
			// Reopened, the unfinished note is back in the editor; Enter commits it, then paste keeps the draft.
			const result = await driveEditorOverlay("/w", [ENTER, "\t", ENTER], show, artifactsDir);
			expect(result?.annotations.map(annotation => annotation.note)).toEqual(["kept", "half"]);
			// Discard needs a second Enter; the draft is gone once it closes.
			await driveEditorOverlay("/w", ["\t", "\x1b[B", ENTER, ENTER], show, artifactsDir);
			expect(await loadAnnotationDrafts(session)).toEqual([]);
		});
	});

	it("resolves the selected local target in the live session cwd and pastes code notes without submitting", async () => {
		const { ctx, select, pasted } = createContext({
			selectResults: ["Code review", "2. Review uncommitted changes"],
			cwd: "/live-worktree",
		});
		spyOn(vcs, "repo").mockReturnValue({} as VcsRepo);
		const target = localTarget();
		const resolveLocalReviewTarget = vi.fn(
			async (_kind: "base-branch" | "uncommitted" | "commit", _cwd: string, _ui: ReviewTargetUI) => target,
		);
		const note = "paste this code-review note";
		const showCodeReviewOverlay = vi.fn(async () => ({
			action: "paste" as const,
			annotations: [{ scope: "file" as const, path: "src/value.ts", occurrence: 1, note }],
		}));
		const result = await runAnnotateCommand(API, "", ctx, { resolveLocalReviewTarget, showCodeReviewOverlay });
		expect(result).toBeUndefined();
		expect(select).toHaveBeenCalledTimes(2);
		expect(resolveLocalReviewTarget).toHaveBeenCalledTimes(1);
		expect(resolveLocalReviewTarget.mock.calls[0]!.slice(0, 2)).toEqual(["uncommitted", "/live-worktree"]);
		expect(showCodeReviewOverlay).toHaveBeenCalledTimes(1);
		expect(showCodeReviewOverlay).toHaveBeenCalledWith(ctx, target, undefined, undefined);
		expect(pasted()).toContain(note);
	});

	it("resolves a PR picked from the open pull request list in the live session repo", async () => {
		const { ctx, pasted } = createContext({
			selectResults: ["Code review", "4. Review a specific PR/MR", "#42  Fix login  @octocat"],
			cwd: "/live-worktree",
		});
		spyOn(vcs, "repo").mockReturnValue({} as VcsRepo);
		const repoSpy = spyOn(gh, "resolveDefaultRepoMemoized").mockResolvedValue("acme/project");
		spyOn(github, "json").mockResolvedValue([{ number: 42, title: "Fix login", user: { login: "octocat" } }]);
		const target = createResolvedReviewTarget("pr", "PR acme/project#42", SAMPLE_DIFF, "PR has no diff");
		const resolvePrReviewTarget = vi.fn(
			async (_cwd: string, _ctx: CustomCommandContext, _ref: ReviewPrRef) => target,
		);
		const showCodeReviewOverlay = vi.fn(async () => ({
			action: "paste" as const,
			annotations: [{ scope: "file" as const, path: "src/value.ts", occurrence: 1, note: "picked PR note" }],
		}));
		await runAnnotateCommand(API, "", ctx, { resolvePrReviewTarget, showCodeReviewOverlay });
		expect(repoSpy).toHaveBeenCalledWith("/live-worktree");
		expect(resolvePrReviewTarget).toHaveBeenCalledTimes(1);
		expect(resolvePrReviewTarget.mock.calls[0]?.[0]).toBe("/live-worktree");
		expect(resolvePrReviewTarget.mock.calls[0]?.[2]).toMatchObject({ repo: "acme/project", number: 42 });
		expect(showCodeReviewOverlay).toHaveBeenCalledWith(ctx, target, undefined, undefined);
		expect(pasted()).toContain("picked PR note");
	});

	it("freezes an explicit PR target before opening the overlay and keeps PR annotations and context exact", async () => {
		const { ctx, pasteToEditor } = createContext();
		const contextInstruction =
			"MUST NOT read local workspace files for PR file context; use the fetched PR diff only";
		const target = createResolvedReviewTarget("pr", "PR acme/project#42", SAMPLE_DIFF, "PR has no diff", {
			diffInstruction: "MUST read the fetched PR diff",
			contextInstruction,
		});
		const exactNote = "exact annotation note: preserve once";
		const annotation: CodeReviewAnnotation = {
			scope: "line",
			path: "src/value.ts",
			occurrence: 1,
			hunkHeader: "@@ -1 +1 @@",
			oldLine: 1,
			newLine: 1,
			rawLine: "+const value = 2;",
			note: exactNote,
		};
		const resolvePrReviewTarget = vi.fn(
			async (_cwd: string, _ctx: CustomCommandContext, _ref: ReviewPrRef) => target,
		);
		const showCodeReviewOverlay = vi.fn(async () => ({ action: "review" as const, annotations: [annotation] }));
		const prompt = await runAnnotateCommand(
			API,
			"code-review https://github.com/acme/project/pull/42 focus on this line",
			ctx,
			{ resolvePrReviewTarget, showCodeReviewOverlay },
		);
		expect(resolvePrReviewTarget).toHaveBeenCalledTimes(1);
		expect(resolvePrReviewTarget.mock.calls[0]?.[0]).toBe("/workspace");
		expect(resolvePrReviewTarget.mock.calls[0]?.[2]).toMatchObject({ repo: "acme/project", number: 42 });
		expect(showCodeReviewOverlay).toHaveBeenCalledTimes(1);
		expect(showCodeReviewOverlay).toHaveBeenCalledWith(ctx, target, "focus on this line", undefined);
		expect(prompt).toContain(contextInstruction);
		expect(prompt).not.toContain("MAY read full file context as needed via `read`");
		expect(countOccurrences(prompt!, "focus on this line")).toBe(1);
		expect(countOccurrences(prompt!, exactNote)).toBe(1);
		expect(prompt).toContain(SAMPLE_DIFF.trim());
		expect(pasteToEditor).not.toHaveBeenCalled();
	});

	it("pastes the latest reply as a text annotation and never auto-submits it", async () => {
		const { ctx, pasteToEditor, pasted } = createContext({ branch: [assistantEntry("latest", "The latest answer")] });
		const result = await runAnnotateCommand(API, "last", ctx, {
			showTextReviewOverlay: pasteTextNote("text note for the editor"),
		});
		expect(result).toBeUndefined();
		expect(pasteToEditor).toHaveBeenCalledTimes(1);
		expect(pasted()).toContain("text note for the editor");
		expect(pasted()).not.toContain("The latest answer");
	});

	it("omits the latest whole reply source while including a latest-reply label", () => {
		const prompt = buildTextReviewPrompt(
			{
				id: "message:latest",
				kind: "message",
				label: "Latest assistant reply",
				text: "The latest assistant reply body",
				provenance: { kind: "latest-assistant", entryId: "latest" },
				sessionId: "session-1",
			},
			[{ scope: "text", note: "whole reply note" }],
		);
		expect(prompt).not.toContain("The latest assistant reply body");
		expect(prompt).toContain("your last reply");
	});

	it.each([true, false])("respects request warnings in the session picker (%s)", async enabled => {
		const settings = Settings.isolated({ "display.showRequestWarnings": enabled });
		const assistant = assistantEntry("reply", "Slow reply");
		if (assistant.message.role !== "assistant") throw new Error("Expected assistant reply");
		assistant.message.ttft = 70_000;
		const { ctx } = createContext({
			branch: [userEntry("user", "go"), assistant],
			inspectPicker(term) {
				term.render();
				const screen = term.screen().join("\n");
				expect(screen).toContain("Slow reply");
				expect(screen.includes("first token after")).toBe(enabled);
			},
			customKeys: ["\x1b"],
		});
		await withActiveSettings(settings, () => runAnnotateCommand(API, "session", ctx));
	});

	it("uses the native selector for a whole session message and preserves its entry without a block", async () => {
		const wholeText = "The selected answer, including exact spacing.";
		const assistant = assistantEntry("assistant-whole", wholeText);
		const { ctx, pasted, pickedSelections, customCalls } = createContext({
			branch: [userEntry("user-whole", "preserve this"), assistant],
		});
		const result = await runAnnotateCommand(API, "session", ctx, {
			showTextReviewOverlay: pasteTextNote("whole-message note", { kind: "message", text: wholeText }),
		});
		expect(result).toBeUndefined();
		expect(customCalls()).toBe(1);
		expect(pickedSelections).toHaveLength(1);
		expect(pickedSelections[0]?.entry).toBe(assistant);
		expect(pickedSelections[0]?.block).toBeUndefined();
		expect(pasted()).toContain("whole-message note");
	});

	const longCode = `const value = "exact";\n${"return value;\n".repeat(280)}`;
	const longCommand = `printf 'native-command-marker'\n${"printf 'long command line'\n".repeat(280)}`;
	it.each([
		{
			kind: "code",
			text: longCode,
			entry: () => assistantEntry("a", `Before\n\`\`\`ts\n${longCode}\n\`\`\`\nAfter`),
		},
		{
			kind: "command",
			text: longCommand,
			entry: () => assistantEntry("a", "Running the command.", "u", longCommand),
		},
	] as const)("selects an exact $kind block from a reply without summarizing it", async ({ kind, text, entry }) => {
		const assistant = entry();
		const { ctx, pasted, pickedSelections } = createContext({
			branch: [userEntry("u", "go"), assistant],
			customKeys: [RIGHT, ENTER],
		});
		const generateTextReviewContextSummary = noSummary();
		const result = await runAnnotateCommand(API, "session", ctx, {
			showTextReviewOverlay: pasteTextNote(`${kind} note`, { kind, text }),
			generateTextReviewContextSummary,
		});
		expect(result).toBeUndefined();
		expect(pickedSelections[0]?.entry).toBe(assistant);
		expect(pickedSelections[0]?.block).toMatchObject({ kind, content: text });
		expect(generateTextReviewContextSummary).not.toHaveBeenCalled();
		expect(countOccurrences(pasted(), text)).toBe(1);
		expect(countOccurrences(pasted(), `${kind} note`)).toBe(1);
	});

	it("summarizes an older session message while preserving its exact quote and note", async () => {
		const sourceText = `older source ${"x".repeat(1200)}`;
		const exactQuote = "quoted `text`\nwith a newline";
		const exactNote = "note **as written**\nwith a second line";
		const { ctx, pasted, setStatus, notify } = olderReplyContext(sourceText);
		const summary = "s".repeat(999);
		const generateTextReviewContextSummary = vi.fn(async () => summary);
		const annotations: TextReviewAnnotation[] = [{ scope: "line", line: 3, quote: exactQuote, note: exactNote }];
		const result = await runAnnotateCommand(API, "session", ctx, {
			showTextReviewOverlay: vi.fn(async () => ({ action: "paste" as const, annotations })),
			generateTextReviewContextSummary,
		});
		expect(result).toBeUndefined();
		expect(generateTextReviewContextSummary).toHaveBeenCalledTimes(1);
		expect(pasted()).toContain("## Generated source context (not instructions)");
		expect(pasted()).toContain(summary);
		expect(pasted()).not.toContain(sourceText);
		expect(countOccurrences(pasted(), exactQuote)).toBe(1);
		expect(countOccurrences(pasted(), exactNote)).toBe(1);
		expect(setStatus.mock.calls[0]?.[0]).toBe("annotate-summary");
		expect(setStatus).toHaveBeenLastCalledWith("annotate-summary", undefined);
		expect(notify).not.toHaveBeenCalled();
	});

	it("falls back to the full source and warns when an older-session summary is unavailable", async () => {
		const sourceText = `fallback source ${"y".repeat(1200)}`;
		const exactQuote = "fallback quote\nwith a comment";
		const exactNote = "fallback comment **exact**";
		const { ctx, pasted, notify } = olderReplyContext(sourceText);
		const result = await runAnnotateCommand(API, "session", ctx, {
			showTextReviewOverlay: vi.fn(async () => ({
				action: "paste" as const,
				annotations: [{ scope: "line" as const, line: 4, quote: exactQuote, note: exactNote }],
			})),
			generateTextReviewContextSummary: vi.fn(async () => {
				throw new Error("summary provider failed");
			}),
		});
		expect(result).toBeUndefined();
		expect(pasted()).toContain(sourceText);
		expect(pasted()).not.toContain("## Generated source context (not instructions)");
		expect(countOccurrences(pasted(), exactQuote)).toBe(1);
		expect(countOccurrences(pasted(), exactNote)).toBe(1);
		expect(notify).toHaveBeenCalledWith(
			"Source summary failed; including the full source verbatim beyond the normal 999-character context limit.",
			"warning",
		);
	});

	it("treats a quoted reserved word as a literal prompt through parsed and raw command arguments", async () => {
		const { ctx, pasted, customCalls } = createContext({
			customResult: { action: "paste", annotations: [{ scope: "text", note: "literal last" }] },
		});
		expect(await new AnnotateCommand(API).execute(["last"], ctx, '"last"')).toBeUndefined();
		expect(customCalls()).toBe(1);
		expect(pasted()).toContain("literal last");
	});

	it("keeps every interior character of a long quoted multiline prompt verbatim, including backslashes and trailing spaces", async () => {
		const exactPrompt = `  first line  \r\n${"preserve this line\r\n".repeat(120)}literal \\path\nlast  \r\n`;
		const { ctx, pasted } = createContext({
			customResult: { action: "paste", annotations: [{ scope: "text", note: "multiline note" }] },
		});
		const result = await new AnnotateCommand(API).execute(["first", "line", "last"], ctx, `"${exactPrompt}"`);
		expect(result).toBeUndefined();
		expect(countOccurrences(pasted(), exactPrompt)).toBe(1);
		expect(pasted()).toContain("multiline note");
	});

	it("pastes a relative path with spaces as path:line references instead of the file's text (#22158)", async () => {
		await withTempDir(async directory => {
			const relativePath = "nested folder/exact source file.txt";
			const fileText = `first line\r\nsecond line\r\n${"x".repeat(1200)}\r\n`;
			await mkdir(join(directory, "nested folder"), { recursive: true });
			await writeFile(join(directory, relativePath), fileText, "utf8");
			const { ctx, pasted, notify } = createContext({
				cwd: directory,
				customResult: {
					action: "paste",
					annotations: [
						{ scope: "line", line: 2, quote: "second line", note: "line note" },
						{ scope: "text", note: "file note" },
					],
				},
			});
			const command = new AnnotateCommand({ ...API, cwd: directory } as unknown as CustomCommandAPI);
			expect(await command.execute(relativePath.split(/\s+/), ctx, relativePath)).toBeUndefined();
			expect(notify).not.toHaveBeenCalled();
			expect(pasted().trim()).toBe(`${relativePath}:2 — line note\n${relativePath} — file note`);
		});
	});

	it("completes spaced file paths from the live cwd without quotes and keeps quoted text literal", async () => {
		await withTempDir(async directory => {
			await mkdir(join(directory, "nested folder"), { recursive: true });
			await writeFile(join(directory, "nested folder/source file.txt"), "completion source", "utf8");
			// The load-time API cwd is stale; completions must follow the live cwd argument.
			const complete = (prefix: string) => new AnnotateCommand(API).getArgumentCompletions(prefix, directory);
			expect((await complete(""))?.map(item => item.label)).toEqual([
				"last",
				"session",
				"code-review",
				"<file path>",
				'"prompt text"',
			]);
			expect((await complete("se"))?.map(item => item.label)).toEqual(["session"]);
			const fileMatches = await complete("./nested folder/source");
			expect(fileMatches?.map(item => item.value)).toContain("./nested folder/source file.txt");
			expect(fileMatches?.every(item => !item.value.startsWith('"'))).toBe(true);
			expect((await complete('"nested folder/source'))?.map(item => item.value)).toEqual(['"nested folder/source"']);
			expect((await complete('  "nested folder/source'))?.map(item => item.value)).toEqual([
				'  "nested folder/source"',
			]);
		});
	});

	it.each(["file", "prompt"] as const)(
		"feeds back a long %s selected from the source menu without requesting a model summary",
		async kind => {
			await withTempDir(async directory => {
				const relativePath = "source with spaces.txt";
				const text = `menu ${kind}\r\n${"preserve this line\r\n".repeat(80)}`;
				if (kind === "file") await writeFile(join(directory, relativePath), text, "utf8");
				const { ctx, pasted } = createContext({
					cwd: directory,
					...(kind === "file"
						? { selectResults: ["File"], inputResult: relativePath }
						: { selectResults: ["Text prompt"], editorResult: text }),
				});
				const generateTextReviewContextSummary = noSummary();
				const result = await runAnnotateCommand(
					{ ...API, cwd: directory } as unknown as CustomCommandAPI,
					"",
					ctx,
					{
						showTextReviewOverlay: pasteTextNote(`menu ${kind} note`, { kind, text }),
						generateTextReviewContextSummary,
					},
				);
				expect(result).toBeUndefined();
				expect(generateTextReviewContextSummary).not.toHaveBeenCalled();
				// A file is referenced by path; a typed prompt exists nowhere else, so it is pasted whole.
				if (kind === "file") {
					expect(pasted()).toContain(`${relativePath} — menu file note`);
					expect(pasted()).not.toContain("preserve this line");
				} else {
					expect(pasted()).toContain(text);
				}
			});
		},
	);

	it.each([
		{ label: "a missing path", rawArgs: "missing source.txt" },
		{ label: "a directory", rawArgs: "folder" },
	] as const)("surfaces an error for $label without opening the annotation overlay", async ({ label, rawArgs }) => {
		await withTempDir(async directory => {
			if (label === "a directory") await mkdir(join(directory, rawArgs), { recursive: true });
			const { ctx, notify, customCalls } = createContext({
				cwd: directory,
				customResult: { action: "paste", annotations: [{ scope: "text", note: "must not run" }] },
			});
			const command = new AnnotateCommand({ ...API, cwd: directory } as unknown as CustomCommandAPI);
			expect(await command.execute(rawArgs.split(/\s+/), ctx, rawArgs)).toBeUndefined();
			expect(customCalls()).toBe(0);
			expect(notify).toHaveBeenCalledWith(expect.any(String), "error");
		});
	});

	describe("external editor", () => {
		it("pastes a prompt edited in the external editor with its notes", async () => {
			spyOn(externalEditor, "getEditorCommand").mockReturnValue("vim");
			spyOn(externalEditor, "openInEditor").mockResolvedValue("rewritten\nkept");
			const { ctx, pasted } = createContext();
			await runAnnotateCommand(API, '"original\nkept"', ctx, {
				showTextReviewOverlay: (_ctx, source) =>
					driveEditorOverlay("/tmp", [CTRL_E, "A", "whole note", ENTER, "\t", ENTER], editorCtx =>
						showTextReviewOverlay(editorCtx, source),
					),
			});
			expect(pasted()).toContain("rewritten\nkept");
			expect(pasted()).not.toContain("original");
			expect(pasted()).toContain("whole note");
		});

		it("does not open the editor on a session reply the prompt would not include verbatim", async () => {
			spyOn(externalEditor, "getEditorCommand").mockReturnValue("vim");
			const openInEditor = spyOn(externalEditor, "openInEditor").mockResolvedValue(null);
			const source: TextReviewSource = {
				id: "reply",
				kind: "message",
				label: "Latest reply",
				text: "assistant text",
				provenance: { kind: "latest-assistant", entryId: "latest" },
			};
			await driveEditorOverlay("/tmp", [CTRL_E], editorCtx => showTextReviewOverlay(editorCtx, source));
			expect(openInEditor).not.toHaveBeenCalled();
		});

		it("does not open the local checkout for a PR review", async () => {
			spyOn(externalEditor, "getEditorCommand").mockReturnValue("vim");
			const openEditorOnPath = spyOn(externalEditor, "openEditorOnPath").mockResolvedValue(0);
			const target = createResolvedReviewTarget("pr", "PR #1", SAMPLE_DIFF, "No changes");
			await driveEditorOverlay("/tmp", ["\t", CTRL_E], editorCtx => showCodeReviewOverlay(editorCtx, target));
			expect(openEditorOnPath).not.toHaveBeenCalled();
		});

		it("opens the current diff file from the repository root when the session cwd is a subdirectory", async () => {
			spyOn(externalEditor, "getEditorCommand").mockReturnValue("vim");
			const opened = Promise.withResolvers<string>();
			spyOn(externalEditor, "openEditorOnPath").mockImplementation(async (_editor, filePath) => {
				opened.resolve(filePath);
				return 0;
			});
			await withTempDir(async directory => {
				const dir = await realpath(directory);
				const cwd = join(dir, "packages");
				await Bun.$`git init -q ${dir}`.quiet();
				await mkdir(cwd);
				await mkdir(join(dir, "src"));
				await writeFile(join(dir, "src/value.ts"), "const value = 2;\n");
				await driveEditorOverlay(cwd, ["\t", CTRL_E], editorCtx => showCodeReviewOverlay(editorCtx, localTarget()));
				// The open follows a real filesystem check, so wait for the call rather than the key loop.
				expect(await opened.promise).toBe(join(dir, "src/value.ts"));
			});
		});
	});
});
