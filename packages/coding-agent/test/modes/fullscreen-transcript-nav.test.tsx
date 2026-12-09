/** @jsxImportSource @oh-my-pi/pi-tui */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import * as url from "node:url";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { createSurface, signal } from "@oh-my-pi/pi-tui";
import { bubblePaste, pathTo } from "@oh-my-pi/pi-tui/dispatch";
import { widgetContext, widgetFor } from "@oh-my-pi/pi-tui/term/widgets";
import type { TranscriptBlockActionId, TranscriptBlockActionTarget } from "@oh-my-pi/pi-tui/term/transcript-pointer";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { createTestTerminal, type TestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import {
	extractTranscriptBlockContent,
	hasTranscriptBlockContent,
	parsePathLocation,
	resolveAndOpenTranscriptLink,
	type TranscriptBlockContent,
} from "../../src/modes/interactive/transcript-nav";
import type { AssistantView } from "../../src/modes/types";
import { Composer } from "../../src/ui/composer";
import { StatusHud, StatusHudModel } from "../../src/ui/dock/status";
import "../../src/ui/styles/messages/assistant";
import "../../src/ui/styles/overlays/bare-sheet";
import "../../src/ui/tools";
import { ApprovalDialog } from "../../src/ui/overlays/panels/approval-dialog";
import { BlockViewer } from "../../src/ui/overlays/panels/block-viewer";
import { Overlays } from "../../src/ui/shell/overlays";
import "../../src/ui/shell/transcript";
import { ExecRun } from "../../src/ui/transcript/exec-run";
import * as providerText from "../../src/ui/transcript/provider-text";
import { ReadGroup } from "../../src/ui/transcript/read-group";
import { ToolCall } from "../../src/ui/transcript/tool-block";
import { readTextFromClipboard } from "../../src/utils/clipboard";
import { applyFileLinkSetting } from "../../src/utils/file-links";
import { assistantMessage, fakeProcess, spySpawn, usePlatformEnv } from "../helpers/ucodingagen14";

const setPlatform = usePlatformEnv([
	"WSL_DISTRO_NAME",
	"WSL_INTEROP",
	"DISPLAY",
	"WAYLAND_DISPLAY",
	"TERMUX_VERSION",
	"SSH_TTY",
	"SSH_CONNECTION",
	"SSH_CLIENT",
	"PI_LINK_SCHEME",
	"PI_LINK_HOST",
]);

let term: TestTerminal | undefined;
const tempDirs: string[] = [];

function makeTempDir(): string {
	const dir = fs.mkdtempSync(path.join(import.meta.dir, ".tmp-pr5-nav-"));
	tempDirs.push(dir);
	return dir;
}

function makeAssistantView(message: AssistantMessage | undefined): AssistantView {
	const msg = signal<AssistantMessage | undefined>(message);
	const transient = signal(false);
	const finalized = signal(true);
	return {
		block: {} as never,
		model: {} as unknown as AssistantView["model"],
		message: msg,
		transient,
		finalized,
		linkTargets: signal(new Map()),
		toolResultMedia: signal(new Map()),
		setToolResultMedia: () => {},
		cacheInvalidation: signal(undefined),
		servedModelMismatch: signal(undefined),
		turnUsage: signal(undefined),
		rewound: signal(false),
		errorPinned: signal(false),
		errorExpanded: signal(false),
		request: signal(undefined),
	};
}

afterEach(() => {
	term?.dispose();
	term = undefined;
	applyFileLinkSetting({});
	vi.restoreAllMocks();
	for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("resolveAndOpenTranscriptLink", () => {
	it("enforces an explicit URI scheme allowlist, handles case-insensitive extension schemes, redacts URL credentials, and verifies local paths", () => {
		const dir = makeTempDir();
		const nested = path.join(dir, "src", "routes", "[id]");
		fs.mkdirSync(nested, { recursive: true });
		const routeFile = path.join(nested, "page.tsx");
		fs.writeFileSync(routeFile, "export default function Page() {}\n");
		const cjkDir = path.join(dir, "docs");
		fs.mkdirSync(cjkDir, { recursive: true });
		const cjkFile = path.join(cjkDir, "设计.md");
		fs.writeFileSync(cjkFile, "# Design\n");

		const opened: string[] = [];
		const extLinks: string[] = [];
		const base = {
			cwd: dir,
			extensionSchemes: ["myext"],
			onExtensionLink: (href: string) => extLinks.push(href),
			open: (target: string) => opened.push(target),
			terminalId: "ghostty" as const,
		};

		// Registered extension schemes route case-insensitively to onExtensionLink and mark extension: true.
		const extLower = resolveAndOpenTranscriptLink({ target: "myext://item/42", kind: "url" }, base);
		const extUpper = resolveAndOpenTranscriptLink({ target: "MYEXT://item/99", kind: "osc8" }, base);
		expect(extLower).toMatchObject({ opened: true, extension: true });
		expect(extUpper).toMatchObject({ opened: true, extension: true });
		expect(extLinks).toEqual(["myext://item/42", "MYEXT://item/99"]);
		expect(opened).toEqual([]);

		// Any non-allowlisted OS or script scheme is blocked.
		for (const dangerous of [
			"javascript:alert(1)",
			"data:text/html,<script>alert(1)</script>",
			"vbscript:msgbox(1)",
			"smb://evil.example/share/doc",
			"ms-msdt:/id/PCWDiagnostic",
			"search-ms:query=secret",
			"ssh://attacker.example",
			"telnet://attacker.example",
			"vnc://attacker.example",
			"applescript://com.apple.scripteditor",
		]) {
			expect(resolveAndOpenTranscriptLink({ target: dangerous, kind: "osc8" }, base).opened).toBe(false);
		}
		// Empty scheme-only targets are rejected.
		for (const emptyUri of ["https://", "http:///", "mailto:", "vscode://"]) {
			expect(resolveAndOpenTranscriptLink({ target: emptyUri, kind: "url" }, base).opened).toBe(false);
		}
		// Single-letter Windows drive path is NOT mistaken for a URI scheme and fails local existence check.
		expect(resolveAndOpenTranscriptLink({ target: "C:\\missing\\demo.ts", kind: "osc8" }, base).opened).toBe(false);
		expect(opened).toEqual([]);

		// Direct UNC and Windows device namespace paths (including expandPath prefixes and file://// UNC forms)
		// are rejected before touching fs.statSync.
		const statSpy = vi.spyOn(fs, "statSync");
		for (const uncTarget of [
			"\\\\attacker\\share\\a.txt",
			"//attacker/share/a.txt",
			"\\\\?\\UNC\\attacker\\share\\a.txt",
			"\\\\?\\C:\\Windows\\System32\\calc.exe",
			"\\\\.\\pipe\\evil",
			"@\\\\attacker\\share\\a.txt",
			":\\\\attacker\\share\\a.txt",
			"@//attacker/share/a.txt",
			"://attacker/share/a.txt",
			"@\\\\?\\UNC\\attacker\\share\\a.txt",
			":\\\\.\\pipe\\evil",
			"\\/attacker/share/a.txt",
			"/\\attacker\\share\\a.txt",
			"\\??\\UNC\\attacker\\share\\a.txt",
			"file:////attacker/share/a.txt",
		]) {
			expect(resolveAndOpenTranscriptLink({ target: uncTarget, kind: "osc8" }, base).opened).toBe(false);
		}
		expect(statSpy).not.toHaveBeenCalled();
		statSpy.mockRestore();

		// vscode:// only permits vscode://file/<non-empty non-UNC path> without userinfo or port.
		for (const badVscode of [
			"vscode://vscode.git/clone?url=https://evil.example/repo",
			"vscode://file//attacker/share/a.ts",
			"vscode://file/\\\\attacker\\share\\a.ts",
			"vscode://file/%2fattacker/share/a.ts",
			"vscode://file/%5c%5cattacker%5cshare/a.ts",
			"vscode://file",
			"vscode://file/",
			"vscode://file///",
			"vscode://user@file/home/user/a.ts",
			"vscode://file:8080/home/user/a.ts",
		]) {
			expect(resolveAndOpenTranscriptLink({ target: badVscode, kind: "osc8" }, base).opened).toBe(false);
		}
		expect(
			resolveAndOpenTranscriptLink({ target: "vscode://file/home/user/repo/a.ts:10:2", kind: "osc8" }, base).opened,
		).toBe(true);
		expect(
			resolveAndOpenTranscriptLink({ target: "vscode://FILE/C:/repo/src/a.ts:12:4", kind: "url" }, base).opened,
		).toBe(true);
		expect(opened).toEqual(["vscode://file/home/user/repo/a.ts:10:2", "vscode://FILE/C:/repo/src/a.ts:12:4"]);
		opened.length = 0;

		// Allowlisted web and mailto URLs open; credentials and sensitive query tokens are redacted from display label.
		const web = resolveAndOpenTranscriptLink(
			{ target: "https://alice:hunter2@omp.sh/guide?api_key=secret123#frag", kind: "url" },
			base,
		);
		expect(web.opened).toBe(true);
		expect(opened.at(-1)).toBe("https://alice:hunter2@omp.sh/guide?api_key=secret123#frag");
		expect(web.label).not.toContain("alice");
		expect(web.label).not.toContain("hunter2");
		expect(web.label).not.toContain("secret123");
		expect(web.label).not.toContain("#frag");

		expect(resolveAndOpenTranscriptLink({ target: "mailto:dev@omp.sh", kind: "url" }, base).opened).toBe(true);

		// Existing bracketed and CJK relative local paths open; missing paths do not.
		const relRoute = resolveAndOpenTranscriptLink({ target: "src/routes/[id]/page.tsx:12:4", kind: "path" }, base);
		expect(relRoute).toMatchObject({ opened: true, target: routeFile });
		const relCjk = resolveAndOpenTranscriptLink({ target: "docs/设计.md:1", kind: "path" }, base);
		expect(relCjk).toMatchObject({ opened: true, target: cjkFile });
		expect(resolveAndOpenTranscriptLink({ target: "./src/does-not-exist.ts:5", kind: "path" }, base).opened).toBe(
			false,
		);

		// VS Code terminal uses vscode://file/<path>:<line>:<col>.
		const vscode = resolveAndOpenTranscriptLink(
			{ target: "src/routes/[id]/page.tsx:12:4", kind: "path" },
			{ ...base, terminalId: "vscode" },
		);
		expect(vscode.opened).toBe(true);
		expect(vscode.target).toBe(
			`vscode://file${routeFile
				.split("/")
				.map(segment => encodeURIComponent(segment))
				.join("/")}:12:4`,
		);

		// file:// rejects remote hosts, accepts local/localhost existing files, and ignores non-positive line/col.
		expect(
			resolveAndOpenTranscriptLink({ target: "file://attacker.example/share/a.ts", kind: "osc8" }, base).opened,
		).toBe(false);
		const fileUri = url.pathToFileURL(cjkFile).href;
		const badPos = resolveAndOpenTranscriptLink(
			{ target: `${fileUri}?line=-5&col=0`, kind: "osc8" },
			{ ...base, terminalId: "vscode" },
		);
		expect(badPos.opened).toBe(true);
		expect(badPos.target).not.toContain(":-5");
		expect(badPos.target).not.toContain(":0");

		const localhostUri = fileUri.replace("file:///", "file://localhost/");
		const goodPos = resolveAndOpenTranscriptLink(
			{ target: `${localhostUri}?line=3&col=2`, kind: "osc8" },
			{ ...base, terminalId: "vscode" },
		);
		expect(goodPos.opened).toBe(true);
		expect(goodPos.target).toEndWith(":3:2");
		// Long labels are truncated to fit status display width.
		expect(visibleWidth(goodPos.label!)).toBeLessThanOrEqual(100);

		expect(
			resolveAndOpenTranscriptLink(
				{ target: url.pathToFileURL(path.join(dir, "missing.ts")).href, kind: "osc8" },
				base,
			).opened,
		).toBe(false);

		// applyFileLinkSetting runtime state drives custom handler URI and allowlists that configured scheme.
		applyFileLinkSetting({ scheme: "custom-ide", host: "devbox" });
		const customOpened = resolveAndOpenTranscriptLink({ target: "docs/设计.md:7:2", kind: "path" }, base);
		expect(customOpened.opened).toBe(true);
		expect(customOpened.target).toStartWith("custom-ide://devbox/");
		expect(customOpened.target).toContain("line=7&col=2");
		expect(
			resolveAndOpenTranscriptLink({ target: "custom-ide://devbox/src/app.ts?line=4", kind: "osc8" }, base).opened,
		).toBe(true);

		// Invalid file-link setting falls back to plain local path rather than passing a raw file:// URI.
		applyFileLinkSetting({ scheme: "bad scheme!" });
		const fallbackOpened = resolveAndOpenTranscriptLink({ target: "docs/设计.md:7", kind: "path" }, base);
		expect(fallbackOpened).toMatchObject({ opened: true, target: cjkFile });

		expect(parsePathLocation("foo/bar.ts#L42-L50")).toEqual({ rawPath: "foo/bar.ts", line: 42 });
	});
});

describe("hasTranscriptBlockContent and extractTranscriptBlockContent", () => {
	it("extracts assistant replies, read groups, user prompts, tool calls, and exec runs while keeping hasTranscriptBlockContent lightweight", async () => {
		const displaySpy = vi.spyOn(providerText, "providerDisplayText");
		const assistantEntry = {
			kind: "assistant" as const,
			view: makeAssistantView(assistantMessage([{ type: "text", text: "Hello **world**" }])),
		};
		// Hover/paint check must not trigger providerDisplayText or full content extraction.
		expect(hasTranscriptBlockContent(assistantEntry)).toBe(true);
		expect(displaySpy).not.toHaveBeenCalled();
		expect(extractTranscriptBlockContent(assistantEntry)).toEqual({
			title: "Assistant Reply",
			copyLabel: "assistant message",
			content: "Hello **world**",
			format: "markdown",
		});
		expect(displaySpy).toHaveBeenCalledTimes(1);

		const emptyAssistant = {
			kind: "assistant" as const,
			view: makeAssistantView(assistantMessage([{ type: "text", text: "   " }])),
		};
		expect(hasTranscriptBlockContent(emptyAssistant)).toBe(false);
		expect(extractTranscriptBlockContent(emptyAssistant)).toBeUndefined();

		const thinkingAssistant = {
			kind: "assistant" as const,
			view: makeAssistantView(assistantMessage([{ type: "thinking", thinking: "step 1" }])),
		};
		expect(hasTranscriptBlockContent(thinkingAssistant)).toBe(true);
		expect(extractTranscriptBlockContent(thinkingAssistant)).toMatchObject({
			title: "Assistant Thinking",
			content: "step 1",
		});

		const group = new ReadGroup();
		group.updateArgs({ path: "src/a.ts" }, "r1");
		group.updateResult({ content: [{ type: "text", text: "const a = 1;\n" }] }, false, "r1");
		const groupEntry = {
			kind: "tool" as const,
			tool: {
				block: {} as never,
				group,
				updateArgs: () => {},
				updateStreamPreview: () => {},
				updateResult: () => {},
				setArgsComplete: () => {},
				setExecutionStarted: () => {},
				parkAsBackground: () => {},
				seal: () => {},
			},
		};
		expect(hasTranscriptBlockContent(groupEntry)).toBe(true);
		expect(extractTranscriptBlockContent(groupEntry)).toEqual({
			title: "Read Output",
			copyLabel: "read output",
			content: "// src/a.ts\nconst a = 1;",
			format: "code",
		});

		const userEntry = {
			kind: "message" as const,
			message: {
				role: "user" as const,
				content: [{ type: "text" as const, text: "Fix the bug" }],
				timestamp: 1,
			},
		};
		expect(hasTranscriptBlockContent(userEntry)).toBe(true);
		expect(extractTranscriptBlockContent(userEntry)).toEqual({
			title: "User Prompt",
			copyLabel: "user message",
			content: "Fix the bug",
			format: "markdown",
		});

		const call = new ToolCall({ id: "t1", name: "bash", label: "Bash", args: { command: "echo hi" } });
		call.updateResult({ content: [{ type: "text", text: "hi\n" }] }, false);
		const toolEntry = {
			kind: "tool" as const,
			tool: {
				block: {} as never,
				call,
				updateArgs: () => {},
				updateStreamPreview: () => {},
				updateResult: () => {},
				setArgsComplete: () => {},
				setExecutionStarted: () => {},
				parkAsBackground: () => {},
				seal: () => {},
			},
		};
		expect(hasTranscriptBlockContent(toolEntry)).toBe(true);
		expect(extractTranscriptBlockContent(toolEntry)).toEqual({
			title: "Bash Output",
			copyLabel: "bash output",
			content: "$ echo hi\n\nhi",
			format: "code",
			language: "bash",
		});
		call.dispose();

		const grepCall = new ToolCall({ id: "t2", name: "grep", label: "Grep", args: { pattern: "needle" } });
		grepCall.updateResult({ content: [{ type: "text", text: "src/a.ts:3: needle\n" }] }, false);
		const grepEntry = {
			kind: "tool" as const,
			tool: {
				block: {} as never,
				call: grepCall,
				updateArgs: () => {},
				updateStreamPreview: () => {},
				updateResult: () => {},
				setArgsComplete: () => {},
				setExecutionStarted: () => {},
				parkAsBackground: () => {},
				seal: () => {},
			},
		};
		expect(hasTranscriptBlockContent(grepEntry)).toBe(true);
		expect(extractTranscriptBlockContent(grepEntry)).toEqual({
			title: "Grep Output",
			copyLabel: "grep output",
			content: "needle\n\nsrc/a.ts:3: needle",
			format: "code",
		});
		grepCall.dispose();

		const run = new ExecRun({ kind: "bash", source: "ls -la" });
		run.setComplete(0, false, { output: "\x1b[31mfile1\x1b[0m\n\x1b]52;c;ZXZpbA==\x07file2\x07\n" });
		expect(hasTranscriptBlockContent({ kind: "exec", run })).toBe(true);
		expect(extractTranscriptBlockContent({ kind: "exec", run })).toEqual({
			title: "Bash Run",
			copyLabel: "bash output",
			content: "ls -la\n\nfile1\nfile2",
			format: "code",
			language: "bash",
		});

		const ptyRun = new ExecRun({ kind: "bash", source: "top" });
		await ptyRun.appendPtyChunk("\x1b[32mgreen line\x1b[0m\r\n");
		expect(ptyRun.lines().join("\n")).toContain("\x1b");
		const ptyExtracted = extractTranscriptBlockContent({ kind: "exec", run: ptyRun });
		expect(ptyExtracted?.content).toContain("green line");
		expect(ptyExtracted?.content).not.toContain("\x1b");
	});

	it("extracts code-block targets with language-aware labels and triggers independent code-block [Copy] / [View] inside rendered assistant messages", () => {
		const tsCode = [
			"// 测试目的：1) 块级 [Copy] 与 [View]；2) 超长 URL 软换行还原；3) 硬换行保留",
			"export interface TuiSelectionCheck {",
			"  readonly longUrlWithoutSpaces: string;",
			"  readonly lines: string[];",
			"}",
			"",
			"export const selectionFixture: TuiSelectionCheck = {",
			'  longUrlWithoutSpaces: "https://example.invalid/codeblock/soft-wrap-unwrap-check/abcdefghijklmnopqrstuvwxyz0123456789/中文路径测试/end",',
			"  lines: [",
			'    "第一行硬换行内容",',
			'    "第二行硬换行内容",',
			"  ],",
			"};",
		].join("\n");
		const pyCode = "print('hello')\nprint('world')";
		const bareCode = "raw snippet line 1\nraw snippet line 2";
		const fullMarkdown = [
			"### 1. 第一节说明",
			"",
			"开篇段落 1",
			"开篇段落 2",
			"开篇段落 3",
			"",
			"### 2. Python 与无语言代码块",
			"",
			"~~~python",
			pyCode,
			"~~~",
			"",
			"```",
			bareCode,
			"```",
			"",
			"### 3. 带 [Copy] / [View] 的代码块（含超长单行 + 多行硬换行）",
			"",
			"```typescript",
			tsCode,
			"```",
			"",
			"### 4. 结尾段落",
			"",
			"结尾说明正文",
		].join("\n");

		const assistantEntry = {
			kind: "assistant" as const,
			view: makeAssistantView(assistantMessage([{ type: "text", text: fullMarkdown }])),
		};

		// Unit extraction checks for language-tagged and bare code blocks.
		expect(hasTranscriptBlockContent(assistantEntry, { kind: "code", language: "typescript", code: tsCode })).toBe(
			true,
		);
		expect(hasTranscriptBlockContent(assistantEntry, { kind: "code", language: "typescript", code: "   " })).toBe(
			false,
		);
		expect(
			extractTranscriptBlockContent(assistantEntry, { kind: "code", language: "typescript", code: tsCode }),
		).toEqual({
			title: "typescript Code",
			copyLabel: "typescript code block",
			content: tsCode,
			format: "code",
			language: "typescript",
		});
		expect(extractTranscriptBlockContent(assistantEntry, { kind: "code", code: bareCode })).toEqual({
			title: "Code Block",
			copyLabel: "code block",
			content: bareCode,
			format: "code",
		});

		// Render through real `omp.block` + `omp.assistant` painters with a fullscreen BlockViewer and dock StatusHud.
		const statusHud = new StatusHudModel();
		const viewer = signal<TranscriptBlockContent | undefined>(undefined);
		const copiedPayloads: { text: string; status: string }[] = [];
		const actions = [
			{ id: "copy" as const, label: "Copy" },
			{ id: "view" as const, label: "View" },
		];

		term = createTestTerminal(
			() => ({
				main: (
					<col role="omp.block">
						<col role="omp.assistant">
							<md text={fullMarkdown} />
						</col>
					</col>
				),
				dock: (
					<col>
						<StatusHud model={statusHud} />
						<rows lines={["> draft"]} />
					</col>
				),
				layer: () => {
					const active = viewer();
					if (!active) return undefined;
					return (
						<overlay role="omp.sheet.bare" size="full" modal>
							<BlockViewer
								title={active.title}
								content={active.content}
								format={active.format}
								language={active.language}
								onCopy={() =>
									copiedPayloads.push({
										text: active.content,
										status: `Copied ${active.copyLabel} to clipboard`,
									})
								}
								onClose={() => viewer.set(undefined)}
							/>
						</overlay>
					);
				},
			}),
			{
				columns: 72,
				rows: 16,
				screen: () => "fullscreen",
				blockActions: (_node, target) => (hasTranscriptBlockContent(assistantEntry, target) ? actions : undefined),
				onBlockAction: (_node, action: TranscriptBlockActionId, target?: TranscriptBlockActionTarget) => {
					const extracted = extractTranscriptBlockContent(assistantEntry, target);
					if (!extracted) return;
					if (action === "copy") {
						const status = `Copied ${extracted.copyLabel} to clipboard`;
						copiedPayloads.push({ text: extracted.content, status });
						statusHud.showNotice(status, 5000);
						return;
					}
					viewer.set(extracted);
				},
			},
		);

		// Scroll so Section 3 and ```typescript are in the upper-middle viewport while message start is above viewport.
		term.backend.scroll("start");
		term.render();
		for (let step = 0; step < 30; step++) {
			const idx = term.screen().findIndex(line => line.includes("```typescript"));
			if (idx >= 2 && idx <= 6) break;
			term.backend.scroll(2);
			term.render();
		}
		const fenceRow = term.screen().findIndex(line => line.includes("```typescript"));
		expect(fenceRow).toBeGreaterThanOrEqual(2);
		expect(fenceRow).toBeLessThanOrEqual(6);
		expect(term.screen()[0]).not.toContain("第一节说明");

		// Click inside the TypeScript code block -> [Copy] [View] appears on the ```typescript row.
		term.mouse({ action: "press", row: fenceRow + 2, col: 4, button: "left", mods: [] });
		term.mouse({ action: "release", row: fenceRow + 2, col: 4, button: "left", mods: [] });
		expect(term.screen()[fenceRow]).toContain("[Copy]");
		expect(term.screen()[fenceRow]).toContain("[View]");

		// Click [Copy] -> copies ONLY the clean TypeScript code block and displays dock status feedback while scrolled up.
		const copyCol = term.screen()[fenceRow]!.indexOf("[Copy]");
		term.mouse({ action: "press", row: fenceRow, col: copyCol + 1, button: "left", mods: [] });
		term.mouse({ action: "release", row: fenceRow, col: copyCol + 1, button: "left", mods: [] });
		expect(copiedPayloads).toEqual([{ text: tsCode, status: "Copied typescript code block to clipboard" }]);
		expect(statusHud.occupied()).toBe(true);
		expect(term.screen().join("\n")).toContain("Copied typescript code block to clipboard");
		statusHud.clearNotice();
		term.render();
		expect(statusHud.occupied()).toBe(false);

		// Hover the TypeScript code block and click [View] -> opens BlockViewer with ONLY that TypeScript code block.
		term.mouse({ action: "move", row: fenceRow + 2, col: 4, button: "none", mods: [] });
		const viewCol = term.screen()[fenceRow]!.indexOf("[View]");
		term.mouse({ action: "press", row: fenceRow, col: viewCol + 1, button: "left", mods: [] });
		term.mouse({ action: "release", row: fenceRow, col: viewCol + 1, button: "left", mods: [] });
		const viewerScreen = term.screen().join("\n");
		expect(viewerScreen).toContain("typescript Code");
		expect(viewerScreen).toContain("TuiSelectionCheck");
		expect(viewerScreen).not.toContain("第一节说明");
		expect(viewerScreen).not.toContain("```typescript");
		term.mouse({
			action: "press",
			row: 0,
			col: term.screen()[0]!.indexOf("[Close]") + 1,
			button: "left",
			mods: [],
		});
		expect(viewer()).toBeUndefined();

		// Click non-code prose (### 3. heading) -> [Copy] [View] attaches to row 0 and copies the full assistant message.
		const headingRow = term.screen().findIndex(line => line.includes("### 3."));
		expect(headingRow).toBeGreaterThanOrEqual(0);
		term.mouse({ action: "press", row: headingRow, col: 4, button: "left", mods: [] });
		term.mouse({ action: "release", row: headingRow, col: 4, button: "left", mods: [] });
		expect(term.screen()[0]).toContain("[Copy]");
		const fullCopyCol = term.screen()[0]!.indexOf("[Copy]");
		term.mouse({ action: "press", row: 0, col: fullCopyCol + 1, button: "left", mods: [] });
		term.mouse({ action: "release", row: 0, col: fullCopyCol + 1, button: "left", mods: [] });
		expect(copiedPayloads.at(-1)).toEqual({
			text: fullMarkdown,
			status: "Copied assistant message to clipboard",
		});
	});
});

describe("BlockViewer overlay", () => {
	it("scrolls code and markdown, clamps offset before scrolling up after resize, and aligns header hits on narrow widths", () => {
		let copiedCount = 0;
		let closedCount = 0;
		const longCode = Array.from({ length: 30 }, (_, i) => `const line_${i} = ${i};`).join("\n");
		const open = signal(true);
		term = createTestTerminal(
			() => ({
				main: <rows lines={["behind"]} />,
				layer: () =>
					open() ? (
						<overlay role="omp.sheet.bare" size="full" modal>
							<BlockViewer
								title="Bash Output"
								content={longCode}
								format="code"
								language="ts"
								onCopy={() => copiedCount++}
								onClose={() => {
									closedCount++;
									open.set(false);
								}}
							/>
						</overlay>
					) : undefined,
			}),
			{ columns: 50, rows: 10, screen: () => "fullscreen" },
		);

		const overlayRoot = term.surface.layer()[0]!;
		const viewerNode = overlayRoot.children()[0]!;
		term.focus(viewerNode);
		const actionsRow = viewerNode.children().find(child => child.key() === "actions")!;
		const copyButton = actionsRow.children().find(child => child.key() === "copy")!;
		const copyLabel = copyButton.children().find(child => child.kind === "text")!;
		const copyLabelText = (): unknown => {
			const props = copyLabel.props();
			return "text" in props ? props.text : undefined;
		};
		expect(copyButton.props().title).toBe("Copy");
		expect(copyLabelText()).toBe("Copy");
		expect(term.screen()[0]).toContain("Bash Output");
		expect(term.screen()[0]).toContain("[Copy]");
		expect(term.screen()[0]).toContain("[Close]");
		expect(term.screen()[2]).toContain("const line_0");

		// Mouse wheel scrolls body down.
		term.mouse({ action: "press", row: 4, col: 5, button: "wheel-down", mods: [] });
		expect(term.screen()[2]).toContain("const line_3");

		// Jump to bottom (offset = 24), then grow terminal taller (maxOffset drops to 14): first Up must move immediately.
		term.press("end");
		expect(term.screen()[7]).toContain("const line_29");
		term.resize(50, 20);
		expect(term.screen()[2]).toContain("const line_14");
		term.press("up");
		expect(term.screen()[2]).toContain("const line_13");

		// Narrow header (16 cols): controls never overflow and clicks hit exact rendered columns before and after [Copied].
		term.resize(16, 10);
		expect(visibleWidth(term.rows()[0]!)).toBe(16);
		const narrowCopyCol = term.screen()[0]!.indexOf("[Copy]");
		expect(narrowCopyCol).toBeGreaterThanOrEqual(0);
		term.mouse({ action: "press", row: 0, col: narrowCopyCol + 1, button: "left", mods: [] });
		expect(copiedCount).toBe(1);
		expect(visibleWidth(term.rows()[0]!)).toBe(16);
		expect(term.screen()[0]).toContain("[Copied]");
		expect(term.screen()[0]).toContain("[Close]");
		// ActionButton label updates reactively without rebuilding the button or text nodes.
		expect(actionsRow.children().find(child => child.key() === "copy")).toBe(copyButton);
		expect(copyButton.children().find(child => child.kind === "text")).toBe(copyLabel);
		expect(copyButton.props().title).toBe("Copied");
		expect(copyLabelText()).toBe("Copied");

		// Ultra-narrow header (12 cols): degrades to compact [✓] [×] without clipping and [×] closes accurately.
		term.resize(12, 10);
		expect(visibleWidth(term.rows()[0]!)).toBe(12);
		const compactCloseCol = term.screen()[0]!.indexOf("[×]");
		expect(compactCloseCol).toBeGreaterThanOrEqual(0);
		term.mouse({ action: "press", row: 0, col: compactCloseCol + 1, button: "left", mods: [] });
		expect(closedCount).toBe(1);
		expect(term.screen()[0]).toBe("behind");
	});

	it("handles End/PgDn before the first paint and applies resize-before-key without relying on prior paint side effects", () => {
		const longCode = Array.from({ length: 30 }, (_, i) => `const line_${i} = ${i};`).join("\n");
		const surface = createSurface(() => ({
			main: <rows lines={["behind"]} />,
			layer: () => (
				<overlay role="omp.sheet.bare" size="full" modal>
					<BlockViewer
						title="Pre-paint Scroll"
						content={longCode}
						format="code"
						onCopy={() => {}}
						onClose={() => {}}
					/>
				</overlay>
			),
		}));
		const overlayRoot = surface.layer()[0]!;
		const viewerNode = overlayRoot.children()[0]!;
		surface.focus(viewerNode);
		term = createTestTerminal(() => ({}), { surface, columns: 50, rows: 10, screen: () => "fullscreen" });
		// Resize and scroll before calling a fresh render or after End without intermediate paint.
		term.press("end");
		expect(term.screen()[7]).toContain("const line_29");
		term.resize(50, 20);
		term.press("up");
		expect(term.screen()[2]).toContain("const line_13");
		term.press("home");
		term.press("pageDown");
		expect(term.screen()[2]).toContain("const line_14");
	});

	it("renders markdown format and retains focus under Overlays blockUnderlyingFocus", () => {
		const composer = new Composer({ shape: "box" });
		let closed = false;
		const overlays = new Overlays({
			focused: () => surface.focused(),
			focus: node => surface.focus(node),
			fallback: () => composer.field,
		});
		const surface = createSurface(() => ({
			main: <rows lines={["behind"]} />,
			dock: composer.node,
			layer: overlays.nodes,
		}));
		surface.focus(composer.field);
		const handle = overlays.show(
			() => (
				<overlay role="omp.sheet.bare" size="full" modal>
					<BlockViewer
						title="Assistant Reply"
						content={"# Heading\n\nParagraph **bold** text"}
						format="markdown"
						onCopy={() => {}}
						onClose={() => {
							closed = true;
							handle.close();
						}}
					/>
				</overlay>
			),
			{
				focus: root => root.children()[0] ?? root,
				blockUnderlyingFocus: true,
				mouse: "any",
			},
		);
		term = createTestTerminal(() => ({}), { surface, columns: 48, rows: 10, screen: () => "fullscreen" });
		expect(term.screen().join("\n")).toContain("Heading");
		expect(term.screen().join("\n")).toContain("Paragraph bold text");

		// Underlying focus attempt (e.g. stream end focusing composer) must not steal focus from BlockViewer.
		overlays.focusTerminal(composer.field);
		expect(surface.focused()).toBe(handle.node.children()[0]!);
		expect(overlays.mouse()).toBe("any");

		// Closing restores focus back to the deferred underlying composer.
		term.press("escape");
		expect(closed).toBe(true);
		expect(surface.focused()).toBe(composer.field);
	});

	it("strips terminal control sequences and tabs from BlockViewer title and both code and markdown bodies", () => {
		let copied = 0;
		let closed = 0;
		const format = signal<"code" | "markdown">("code");
		term = createTestTerminal(
			() => ({
				main: <rows lines={["behind"]} />,
				layer: () => (
					<overlay role="omp.sheet.bare" size="full" modal>
						{() => (
							<BlockViewer
								title={"Tool\t\x1b[31mTitle\x07\nSub"}
								content={
									format() === "code"
										? "normal\n\x1b]52;c;ZXZpbA==\x07\x1b[2Jdanger\x07\tok"
										: "hello \x1b]52;c;ZXZpbA==\x07\x1b[2Jworld\tcol"
								}
								format={format()}
								onCopy={() => copied++}
								onClose={() => closed++}
							/>
						)}
					</overlay>
				),
			}),
			{ columns: 50, rows: 10, screen: () => "fullscreen" },
		);

		const codeHeader = term.rows()[0]!;
		expect(codeHeader).not.toContain("\t");
		expect(codeHeader).not.toContain("\x07");
		expect(term.screen()[0]).toContain("Tool   Title Sub");
		expect(visibleWidth(codeHeader)).toBe(50);

		const codeRaw = term.rows().join("\n");
		expect(codeRaw).not.toContain("\x1b]52");
		expect(codeRaw).not.toContain("\x1b[2J");
		expect(codeRaw).not.toContain("\x07");
		expect(codeRaw).not.toContain("\t");
		expect(term.screen().join("\n")).toContain("normal");
		expect(term.screen().join("\n")).toContain("danger");

		// Clicking [Copy] and [Close] on the sanitized header hits exact rendered columns.
		term.mouse({ action: "press", row: 0, col: term.screen()[0]!.indexOf("[Copy]") + 1, button: "left", mods: [] });
		expect(copied).toBe(1);
		term.mouse({ action: "press", row: 0, col: term.screen()[0]!.indexOf("[Close]") + 1, button: "left", mods: [] });
		expect(closed).toBe(1);

		// Markdown mode also strips OSC 52, CSI, BEL, and raw tabs.
		format.set("markdown");
		term.render();
		const mdRaw = term.rows().join("\n");
		expect(mdRaw).not.toContain("\x1b]52");
		expect(mdRaw).not.toContain("\x1b[2J");
		expect(mdRaw).not.toContain("\x07");
		expect(mdRaw).not.toContain("\t");
		expect(term.screen().join("\n")).toContain("hello world");
	});
});

describe("readTextFromClipboard primary selection", () => {
	it("returns empty string on non-Linux, SSH, Termux, WSL, and headless sessions without spawning", async () => {
		for (const [platform, env] of [
			["darwin", { DISPLAY: ":0" }],
			["win32", { DISPLAY: ":0" }],
			["linux", { SSH_TTY: "/dev/pts/1", DISPLAY: ":0" }],
			["linux", { TERMUX_VERSION: "0.118", DISPLAY: ":0" }],
			["linux", { WSL_DISTRO_NAME: "Ubuntu", DISPLAY: ":0" }],
			["linux", {}],
		] as const) {
			setPlatform(platform);
			const spawn = spySpawn();
			expect(await readTextFromClipboard({ selection: "primary", env })).toBe("");
			expect(spawn.calls).toHaveLength(0);
		}
	});

	it("forwards custom env to isWsl and spawnCapture and traverses wl-paste -> xclip -> xsel fallback chain", async () => {
		setPlatform("linux");
		// Even if process.env indicates WSL, an explicit non-WSL custom env must be honored.
		process.env.WSL_DISTRO_NAME = "Ubuntu";

		const waylandEnv: NodeJS.ProcessEnv = { WAYLAND_DISPLAY: "wayland-9" };
		const s1 = spySpawn(() => fakeProcess("wayland-primary"));
		expect(await readTextFromClipboard({ selection: "primary", env: waylandEnv })).toBe("wayland-primary");
		expect(s1.cmds()).toEqual([["wl-paste", "--primary", "--type", "text", "--no-newline"]]);
		expect(s1.calls[0]!.options.env).toEqual(waylandEnv);
		vi.restoreAllMocks();

		// Mixed Wayland/X11: wl-paste fails -> falls back to xclip -> falls back to xsel with forwarded env.
		const mixedEnv: NodeJS.ProcessEnv = { WAYLAND_DISPLAY: "wayland-0", DISPLAY: ":99" };
		const s2 = spySpawn((_call, index) => (index < 2 ? fakeProcess("", 1, "missing") : fakeProcess("xsel-primary")));
		expect(await readTextFromClipboard({ selection: "primary", env: mixedEnv })).toBe("xsel-primary");
		expect(s2.cmds()).toEqual([
			["wl-paste", "--primary", "--type", "text", "--no-newline"],
			["xclip", "-selection", "primary", "-o"],
			["xsel", "--primary", "--output"],
		]);
		for (const call of s2.calls) expect(call.options.env).toEqual(mixedEnv);
		vi.restoreAllMocks();

		// All tools failing returns empty string silently.
		const s3 = spySpawn(() => fakeProcess("", 1, "unavailable"));
		expect(await readTextFromClipboard({ selection: "primary", env: { DISPLAY: ":0" } })).toBe("");
		expect(s3.cmds()).toEqual([
			["xclip", "-selection", "primary", "-o"],
			["xsel", "--primary", "--output"],
		]);
	});

	it("pastes PRIMARY selection into a mounted Composer when middle-clicked in fullscreen mode and preserves ApprovalDialog focus", async () => {
		const composer = new Composer({ shape: "box" });
		let pending = Promise.withResolvers<string>();
		let denied = false;
		const approvalOpen = signal(false);
		term = createTestTerminal(
			() => ({
				main: <rows lines={["hello transcript"]} />,
				dock: (
					<col key="composer">
						{() =>
							approvalOpen() ? (
								<ApprovalDialog
									prompt="Run bash command"
									onApprove={() => {}}
									onDeny={() => {
										denied = true;
									}}
									options={{
										draft: {
											hasDraft: () => composer.text().length > 0,
											handleInput: () => {},
											handlePaste: paste => {
												const path = pathTo([composer.node], composer.field);
												if (!bubblePaste(path, paste)) {
													widgetFor(composer.field)?.paste?.(
														composer.field,
														paste,
														widgetContext(path, {
															focus: node => term!.focus(node),
															pageRows: 8,
														}),
													);
												}
											},
										},
									}}
								/>
							) : undefined
						}
						{composer.node}
					</col>
				),
			}),
			{
				columns: 50,
				rows: 16,
				screen: () => "fullscreen",
				readPrimarySelection: () => {
					pending = Promise.withResolvers<string>();
					return pending.promise;
				},
			},
		);
		term.focus(composer.field);
		const composerRow = term.screen().length - 2;
		term.mouse({ action: "press", row: composerRow, col: 4, button: "middle", mods: [] });
		pending.resolve("pasted into composer");
		await Promise.resolve();
		term.render();
		expect(composer.text()).toBe("pasted into composer");

		// Open ApprovalDialog over Composer inside <col key="composer"> and focus it: middle-click routes via ApprovalDialog without stealing focus.
		composer.clearDraft();
		approvalOpen.set(true);
		term.render();
		const approvalNode = term.surface.dock()[0]!.children()[0]!;
		term.focus(approvalNode);
		term.mouse({ action: "press", row: term.screen().length - 2, col: 4, button: "middle", mods: [] });
		pending.resolve("via-approval");
		await Promise.resolve();
		term.render();
		expect(term.surface.focused()).toBe(approvalNode);
		expect(composer.text()).toBe("via-approval");
		term.press("escape");
		expect(denied).toBe(true);
	});
});
