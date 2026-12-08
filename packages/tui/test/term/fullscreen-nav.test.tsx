/** @jsxImportSource @oh-my-pi/pi-tui */
import { afterEach, describe, expect, it } from "bun:test";
import { For, settle, type Signal, signal, type UiNode } from "@oh-my-pi/pi-tui";
import type { MouseEvent } from "@oh-my-pi/pi-tui/driver/contract";
import { KITTY_PLACEHOLDER } from "@oh-my-pi/pi-tui/driver/images/kitty";
import { defineRolePainter } from "@oh-my-pi/pi-tui/term/paint";
import { setLinkSchemes } from "@oh-my-pi/pi-tui/term/painters/md";
import { extractTranscriptLink, type TranscriptLinkHit } from "@oh-my-pi/pi-tui/term/transcript-links";
import type { TranscriptBlockActionId, TranscriptBlockActionTarget } from "@oh-my-pi/pi-tui/term/transcript-pointer";
import { markdownLook, renderMarkdownFrame, setMarkdownLook } from "@oh-my-pi/pi-tui/text/markdown/index";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { createTestTerminal, type TestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";

let term: TestTerminal | undefined;

function mouse(
	action: MouseEvent["action"],
	row: number,
	col: number,
	button: MouseEvent["button"] = "left",
	mods: MouseEvent["mods"] = [],
): void {
	term!.mouse({ action, row, col, button, mods });
}

function click(row: number, col: number, mods: MouseEvent["mods"] = []): void {
	mouse("press", row, col, "left", mods);
	mouse("release", row, col, "left", mods);
}

afterEach(() => {
	setLinkSchemes([]);
	setMarkdownLook({ ...markdownLook(), codeFrame: false });
	term?.dispose();
	term = undefined;
});

describe("extractTranscriptLink", () => {
	it("extracts OSC 8 hyperlinks, plain URLs with balanced punctuation, and local paths with line suffixes", () => {
		const oscRow = "see \x1b]8;;https://omp.sh/docs\x1b\\docs\x1b]8;;\x1b\\ here";
		expect(extractTranscriptLink(oscRow, 5)).toEqual({
			target: "https://omp.sh/docs",
			kind: "osc8",
			label: "docs",
			startCol: 4,
			endCol: 8,
		});
		expect(extractTranscriptLink(oscRow, 1)).toBeUndefined();

		const urlRow = "check (https://en.wikipedia.org/wiki/Foo_(bar)).";
		expect(extractTranscriptLink(urlRow, 12)).toMatchObject({
			target: "https://en.wikipedia.org/wiki/Foo_(bar)",
			kind: "url",
		});

		const pathRow = "edited `packages/tui/src/term/backend.ts:42:7`, done";
		expect(extractTranscriptLink(pathRow, 15)).toMatchObject({
			target: "packages/tui/src/term/backend.ts:42:7",
			kind: "path",
		});

		const cjkRow = "文档 https://example.test/a";
		// "文档 " occupies 5 cells (2 + 2 + 1); URL starts at col 5.
		expect(extractTranscriptLink(cjkRow, 6)).toMatchObject({
			target: "https://example.test/a",
			kind: "url",
			startCol: 5,
		});
	});

	it("keeps exact OSC 8 columns across SGR-split graphemes, trims fullwidth punctuation, parses bracketed/CJK paths, and rejects empty scheme URIs", () => {
		// Combining accent split across SGR must occupy 1 cell, not 2.
		const splitCombining = "e\x1b[31m\u0301\x1b[0m \x1b]8;;https://omp.sh/c\x1b\\go\x1b]8;;\x1b\\";
		expect(extractTranscriptLink(splitCombining, 2)).toEqual({
			target: "https://omp.sh/c",
			kind: "osc8",
			label: "go",
			startCol: 2,
			endCol: 4,
		});
		// ZWJ emoji split across SGR must occupy 2 cells.
		const splitZwj = "👩\x1b[1m\u200d💻\x1b[0m \x1b]8;;https://omp.sh/z\x1b\\ok\x1b]8;;\x1b\\";
		expect(extractTranscriptLink(splitZwj, 3)).toEqual({
			target: "https://omp.sh/z",
			kind: "osc8",
			label: "ok",
			startCol: 3,
			endCol: 5,
		});

		// Fullwidth punctuation and brackets terminate plain URLs cleanly.
		expect(extractTranscriptLink("请看https://omp.sh/docs。", 8)?.target).toBe("https://omp.sh/docs");
		expect(extractTranscriptLink("（https://omp.sh/docs）", 6)?.target).toBe("https://omp.sh/docs");
		expect(extractTranscriptLink("https://omp.sh/docs，见下文", 6)?.target).toBe("https://omp.sh/docs");

		// Bracketed route paths and CJK paths resolve intact while outer wrappers strip off.
		expect(extractTranscriptLink("see (src/routes/[id]/page.tsx:10), ok", 16)).toMatchObject({
			target: "src/routes/[id]/page.tsx:10",
			kind: "path",
		});
		expect(extractTranscriptLink("open app/(auth)/login.tsx now", 12)).toMatchObject({
			target: "app/(auth)/login.tsx",
			kind: "path",
		});
		expect(extractTranscriptLink("（docs/设计.md:5）", 8)).toMatchObject({
			target: "docs/设计.md:5",
			kind: "path",
		});
		expect(extractTranscriptLink("[spec](docs/设计.md)", 10)).toMatchObject({
			target: "docs/设计.md",
			kind: "path",
		});

		// Empty scheme-only strings are rejected as neither URL nor path.
		expect(extractTranscriptLink("visit https:// or https:/// or mailto: now", 8)).toBeUndefined();
		expect(extractTranscriptLink("visit https:// or https:/// or mailto: now", 20)).toBeUndefined();
		expect(extractTranscriptLink("visit https:// or https:/// or mailto: now", 33)).toBeUndefined();
	});

	it("rejects double-slash and mixed-slash prefixes as local paths", () => {
		expect(extractTranscriptLink("//attacker/share/a.txt", 4)).toBeUndefined();
		expect(extractTranscriptLink("//cdn.example.com/app.js", 4)).toBeUndefined();
		expect(extractTranscriptLink("//src/index.ts", 4)).toBeUndefined();
		expect(extractTranscriptLink("/\\attacker\\share\\a.txt", 4)).toBeUndefined();
		expect(extractTranscriptLink("\\/attacker/share/a.txt", 4)).toBeUndefined();
	});
});

describe("fullscreen jump-to-bottom floating button", () => {
	it("renders a right-aligned Jump to bottom pill with live unread count, clicks back to tail, and keeps drag-copy clean", () => {
		const lines: Signal<readonly string[]> = signal(Array.from({ length: 20 }, (_, i) => `line ${i}`));
		const copied: string[] = [];
		term = createTestTerminal(
			() => ({
				main: <rows lines={lines} />,
				dock: <rows lines={["> draft"]} />,
			}),
			{
				columns: 45,
				rows: 7,
				screen: () => "fullscreen",
				copySelection: text => copied.push(text),
			},
		);

		// Following tail: no jump pill.
		expect(term.backend.following).toBe(true);
		expect(term.screen()[5]).not.toContain("Jump to bottom");

		// Scroll up: floating pill appears on bottom-right of transcript (row 5) without losing line text on the left.
		term.backend.scroll("page-up");
		term.render();
		expect(term.backend.following).toBe(false);
		expect(term.screen()[5]).toContain("↓ Jump to bottom");
		expect(term.screen()[5]).toStartWith("line ");

		// Clicking left of the pill does NOT jump to bottom.
		click(5, 1);
		expect(term.backend.following).toBe(false);

		// Dragging hides the jump pill while active and copies underlying text, never the pill.
		mouse("press", 5, 0);
		mouse("drag", 5, 6);
		expect(term.screen()[5]).not.toContain("Jump to bottom");
		mouse("release", 5, 6);
		expect(copied.at(-1)).toMatch(/^line \d+$/);

		// New output arriving while paused shows unread count.
		lines.set([...lines.peek(), "line 20", "line 21", "line 22"]);
		term.render();
		expect(term.screen()[5]).toContain("↓ Jump to bottom · +3 new");

		// Scrolling partially down sees line 20 (leaving 2 unread lines below).
		term.backend.scroll("end");
		term.backend.scroll(-2);
		term.render();
		expect(term.screen()[5]).toContain("↓ Jump to bottom · +2 new");

		// Clicking inside the floating pill immediately jumps to bottom and resumes auto-follow.
		const pillCol = term.screen()[5]!.indexOf("↓ Jump to bottom");
		expect(pillCol).toBeGreaterThan(0);
		click(5, pillCol + 2);
		expect(term.backend.following).toBe(true);
		expect(term.screen()[5]).toStartWith("line 22");
		expect(term.screen()[5]).not.toContain("Jump to bottom");
	});

	it("preserves unread watermark across fullscreen overlays, terminal width reflows, and settled block expansion", () => {
		const expanded = signal(false);
		const extra = signal<readonly string[]>([]);
		const viewerOpen = signal(false);
		let firstNode: UiNode | undefined;
		const longLines = Array.from({ length: 24 }, (_, i) => `row-${i} alpha beta gamma delta epsilon zeta eta theta`);
		term = createTestTerminal(
			() => ({
				main: [
					<rows
						ref={node => {
							firstNode = node;
						}}
						lines={() =>
							expanded() ? longLines.concat(["extra-a", "extra-b", "extra-c", "extra-d"]) : longLines
						}
					/>,
					<rows lines={extra} />,
				],
				dock: <rows lines={["> draft"]} />,
				layer: () =>
					viewerOpen() ? (
						<overlay size="full" modal>
							<rows lines={["Block Viewer"]} />
						</overlay>
					) : undefined,
			}),
			{ columns: 50, rows: 8, screen: () => "fullscreen" },
		);
		settle(firstNode!);
		term.render();

		// Scroll to top (0 unread).
		term.backend.scroll("start");
		term.render();
		expect(term.screen()[6]).toContain("↓ Jump to bottom");
		expect(term.screen()[6]).not.toContain("new");

		// Opening and closing a fullscreen overlay (e.g. BlockViewer) must not invent fake "+N new".
		viewerOpen.set(true);
		term.render();
		expect(term.screen().join("\n")).toContain("Block Viewer");
		viewerOpen.set(false);
		term.render();
		expect(term.screen()[6]).toContain("↓ Jump to bottom");
		expect(term.screen()[6]).not.toContain("new");

		// Expanding a settled history block (e.g. Ctrl+O) must not invent fake "+N new".
		expanded.set(true);
		term.render();
		expect(term.screen()[6]).not.toContain("new");

		// Resizing width to trigger reflow while paused must not invent fake "+N new".
		term.resize(34, 8);
		expect(term.screen()[6]).not.toContain("+");
		term.resize(50, 8);
		expect(term.screen()[6]).not.toContain("new");

		// Real new lines arriving while a fullscreen overlay is open ARE counted when returning.
		viewerOpen.set(true);
		term.render();
		extra.set(["new 1", "new 2", "new 3"]);
		viewerOpen.set(false);
		term.render();
		expect(term.screen()[6]).toContain("+4 new"); // 1 separator + 3 content lines
	});

	it("keeps unread counts when an unsettled streaming block grows and settles or a new block is appended", () => {
		const streamLines = signal(Array.from({ length: 12 }, (_, i) => `s${i}`));
		const blocks = signal<readonly { readonly id: string; readonly lines: Signal<readonly string[]> }[]>([
			{ id: "stream", lines: streamLines },
		]);
		const viewerOpen = signal(false);
		const nodes = new Map<string, UiNode>();
		term = createTestTerminal(
			() => ({
				main: (
					<For each={blocks}>
						{block => (
							<rows
								lines={block.lines}
								ref={node => {
									nodes.set(block.id, node);
								}}
							/>
						)}
					</For>
				),
				dock: <rows lines={["> draft"]} />,
				layer: () =>
					viewerOpen() ? (
						<overlay size="full" modal>
							<rows lines={["Viewer"]} />
						</overlay>
					) : undefined,
			}),
			{ columns: 48, rows: 8, screen: () => "fullscreen" },
		);

		// Pause above the tail while the trailing block is still unsettled (streaming).
		term.backend.scroll("start");
		term.render();
		expect(term.screen()[6]).toContain("↓ Jump to bottom");
		expect(term.screen()[6]).not.toContain("new");

		// Growing the unsettled streaming block AND settling it in the same frame preserves "+8 new".
		streamLines.set(Array.from({ length: 20 }, (_, i) => `s${i}`));
		settle(nodes.get("stream")!);
		term.render();
		expect(term.screen()[6]).toContain("+8 new");

		// Jump to bottom and start a fresh unsettled streaming block.
		term.backend.scroll("end");
		term.render();
		const stream2 = signal(Array.from({ length: 8 }, (_, i) => `t${i}`));
		blocks.set([...blocks.peek(), { id: "stream2", lines: stream2 }]);
		term.render();

		// Pause again, then grow stream2 AND append a new trailing block in the same frame.
		term.backend.scroll("start");
		term.render();
		expect(term.screen()[6]).not.toContain("new");
		stream2.set(Array.from({ length: 13 }, (_, i) => `t${i}`));
		blocks.set([...blocks.peek(), { id: "tool", lines: signal(["tool 1", "tool 2"]) }]);
		term.render();
		// 5 new lines in stream2 + 1 separator + 2 lines in tool = 8 unread rows.
		expect(term.screen()[6]).toContain("+8 new");

		// Returning from a fullscreen overlay after a newly appended streaming block grows and settles preserves "+4 new".
		term.backend.scroll("end");
		term.render();
		term.backend.scroll("start");
		term.render();
		expect(term.screen()[6]).not.toContain("new");
		const toolBlock = blocks.peek().find(block => block.id === "tool")!;
		viewerOpen.set(true);
		term.render();
		toolBlock.lines.set(["tool 1", "tool 2", "tool 3", "tool 4", "tool 5", "tool 6"]);
		settle(nodes.get("tool")!);
		viewerOpen.set(false);
		term.render();
		expect(term.screen()[6]).toContain("+4 new");

		// Once settled with no row growth on a frame, later expanding the settled block must not invent fake "+N new".
		term.backend.scroll("end");
		term.render();
		const collapsible = signal(["summary 1", "summary 2"]);
		blocks.set([...blocks.peek(), { id: "collapsible", lines: collapsible }]);
		term.render();
		term.backend.scroll("start");
		term.render();
		expect(term.screen()[6]).not.toContain("new");
		settle(nodes.get("collapsible")!);
		term.render();
		expect(term.screen()[6]).not.toContain("new");
		collapsible.set(["summary 1", "summary 2", "detail 1", "detail 2", "detail 3"]);
		term.render();
		expect(term.screen()[6]).not.toContain("new");
	});

	it("hides jump pill when selection covers pill columns, resets SGR before padding spaces, protects Kitty placeholders, and falls back to compact arrow on extreme unread counts", () => {
		const lines: Signal<readonly string[]> = signal(
			Array.from({ length: 12 }, (_, i) =>
				i === 4
					? `\x1b[4m中中中中中中中中\x1b[0m`
					: i === 5
						? `${KITTY_PLACEHOLDER}abcd`
						: `line ${i} wide content`,
			),
		);
		term = createTestTerminal(
			() => ({
				main: <rows lines={lines} />,
				dock: <rows lines={[">"]} />,
			}),
			{ columns: 22, rows: 6, screen: () => "fullscreen" },
		);
		term.backend.scroll("start");
		term.render();

		// Row 4 holds underlined wide CJK chars cut right before the pill: SGR reset must precede padding spaces.
		const rawBottom = term.rows()[4]!;
		expect(rawBottom).toContain("↓ Bottom");
		const resetAt = rawBottom.indexOf("\x1b[0m");
		expect(resetAt).toBeGreaterThan(-1);
		// No active underline SGR leaks into padding spaces before the pill.
		expect(rawBottom.slice(0, resetAt)).not.toMatch(/ +$/);

		// Selection extending into pill columns keeps the pill hidden after release.
		mouse("press", 4, 0);
		mouse("drag", 4, 18);
		mouse("release", 4, 18);
		expect(term.screen()[4]).not.toContain("↓");
		term.backend.extendSelection("clear");
		term.render();

		// When the bottom row holds a Kitty image placeholder, the pill must not overwrite it.
		term.backend.scroll(1);
		term.render();
		expect(term.rows()[4]).toContain(KITTY_PLACEHOLDER);
		expect(term.screen()[4]).not.toContain("↓");

		// Narrow width (11 cols -> 10 transcript cols) with 100,000+ unread still falls back to " ↓ " and jumps back.
		term.dispose();
		const big = signal(Array.from({ length: 10 }, (_, i) => `r${i}`));
		term = createTestTerminal(
			() => ({
				main: <rows lines={big} />,
				dock: <rows lines={[">"]} />,
			}),
			{ columns: 11, rows: 5, screen: () => "fullscreen" },
		);
		term.backend.scroll("start");
		term.render();
		big.set(Array.from({ length: 100010 }, (_, i) => `r${i}`));
		term.render();
		expect(term.screen()[3]).toContain("↓");
		expect(term.screen()[3]).toEndWith("│");
		const arrowCol = term.screen()[3]!.indexOf("↓");
		click(3, arrowCol);
		expect(term.backend.following).toBe(true);
	});

	it("adapts the jump pill label cleanly on narrow terminals without overwriting the scrollbar", () => {
		const lines: Signal<readonly string[]> = signal(Array.from({ length: 15 }, (_, i) => `r${i}`));
		term = createTestTerminal(
			() => ({
				main: <rows lines={lines} />,
				dock: <rows lines={[">"]} />,
			}),
			{ columns: 18, rows: 6, screen: () => "fullscreen" },
		);
		term.backend.scroll("start");
		term.render();
		expect(term.screen()[4]).toContain("↓ Bottom");
		expect(term.screen()[4]).toEndWith("│");
		lines.set([...lines.peek(), "r15", "r16"]);
		term.render();
		expect(term.screen()[4]).toContain("↓ +2");
		expect(term.screen()[4]).toEndWith("│");
	});
});

describe("fullscreen floating control priority and Escape handling", () => {
	it("gives floating jump and block action pills priority over underlying main hits and blocks Ctrl/Alt+Click bleed-through while yielding to nonmodal overlays", () => {
		setLinkSchemes(["ext"]);
		const extSelected: string[] = [];
		const linksOpened: TranscriptLinkHit[] = [];
		const actionsRun: TranscriptBlockActionId[] = [];
		const showToast = signal(false);
		const actionable = new Set<UiNode>();
		const padding = " ".repeat(22);
		const mdLines = Array.from(
			{ length: 12 },
			(_, i) => `${padding}[link-${i}](ext://item/${i}) https://omp.sh/${i}`,
		);
		term = createTestTerminal(
			() => ({
				main: (
					<md
						text={mdLines.join("\n\n")}
						ref={node => actionable.add(node)}
						onSelect={item => extSelected.push(item)}
					/>
				),
				dock: <rows lines={["> draft"]} />,
				layer: () =>
					showToast() ? (
						<overlay modal={false} anchor="top" term={{ width: "full" }}>
							<button text="Toast" onAction={() => extSelected.push("toast-clicked")} />
						</overlay>
					) : undefined,
			}),
			{
				columns: 52,
				rows: 8,
				screen: () => "fullscreen",
				openLink: link => {
					linksOpened.push(link);
				},
				blockActions: node =>
					actionable.has(node)
						? [
								{ id: "copy", label: "Copy" },
								{ id: "view", label: "View" },
							]
						: undefined,
				onBlockAction: (_node, action) => actionsRun.push(action),
			},
		);

		// Scroll up so row 6 has an underlying extension-link hit AND the floating Jump to bottom pill.
		term.backend.scroll("start");
		term.render();
		const pillCol = term.screen()[6]!.indexOf("↓ Jump to bottom");
		expect(pillCol).toBeGreaterThan(0);

		// Ctrl+Click over the floating jump pill must NOT bleed through to open the underlying link.
		mouse("press", 6, pillCol + 2, "left", ["ctrl"]);
		expect(linksOpened).toEqual([]);
		expect(extSelected).toEqual([]);

		// Hovering the block reveals [Copy] [View] on row 0 over the underlying extension link; clicking [Copy] wins.
		mouse("move", 0, 2, "none");
		const copyCol = term.screen()[0]!.indexOf("[Copy]");
		expect(copyCol).toBeGreaterThan(0);

		// Hovering over [Copy] clears any underlying main hover instead of highlighting the hidden link.
		mouse("move", 0, copyCol + 1, "none");
		expect(term.backend.environment.hover?.()).toBeNull();

		// Ctrl+Click over [Copy] must not bleed through to underlying link.
		mouse("press", 0, copyCol + 1, "left", ["ctrl"]);
		expect(linksOpened).toEqual([]);
		expect(extSelected).toEqual([]);

		// Left-click on [Copy] runs block action and never triggers the underlying main hit.
		click(0, copyCol + 1);
		expect(actionsRun).toEqual(["copy"]);
		expect(extSelected).toEqual([]);

		// Nonmodal overlay at top takes priority over floating block actions underneath it.
		mouse("move", 0, 2, "none");
		expect(term.screen()[0]).toContain("[Copy]");
		showToast.set(true);
		term.render();
		const toastRow = term.screen().findIndex(line => line.includes("Toast"));
		expect(toastRow).toBeGreaterThanOrEqual(0);
		click(toastRow, term.screen()[toastRow]!.indexOf("Toast") + 1);
		expect(extSelected).toEqual(["toast-clicked"]);
		// Clicking row 0 (top border of nonmodal overlay over the old [Copy] position) must not bleed through to [Copy].
		click(0, copyCol + 1);
		expect(actionsRun).toEqual(["copy"]);
		showToast.set(false);
		term.render();

		// Clicking Jump to bottom over an underlying main hit jumps back without activating the underlying link.
		const jumpCol2 = term.screen()[6]!.indexOf("↓ Jump to bottom");
		click(6, jumpCol2 + 2);
		expect(term.backend.following).toBe(true);
		expect(extSelected).toEqual(["toast-clicked"]);
	});

	it("resets main hit boundaries cleanly when a modal overlay opens over transcript hits", () => {
		setLinkSchemes(["ext"]);
		const events: string[] = [];
		const modalOpen = signal(false);
		term = createTestTerminal(
			() => ({
				main: (
					<md
						text={Array.from({ length: 10 }, (_, i) => `[item-${i}](ext://item/${i})`).join("\n\n")}
						onSelect={item => events.push(`main:${item}`)}
					/>
				),
				dock: <rows lines={["> draft"]} />,
				layer: () =>
					modalOpen() ? (
						<overlay modal size="sm">
							<button text="Confirm" onAction={() => events.push("modal:confirm")} />
						</overlay>
					) : undefined,
			}),
			{ columns: 44, rows: 8, screen: () => "fullscreen" },
		);

		term.backend.scroll("start");
		term.render();
		// Confirm the underlying main hit works before opening the modal.
		click(0, 2);
		expect(events).toEqual(["main:ext://item/0"]);

		// Open modal overlay: margins/background clicks must not hit stale main hits while modal button clicks work.
		modalOpen.set(true);
		term.render();
		click(0, 2);
		expect(events).toEqual(["main:ext://item/0"]);
		const confirmRow = term.screen().findIndex(line => line.includes("Confirm"));
		expect(confirmRow).toBeGreaterThanOrEqual(0);
		click(confirmRow, term.screen()[confirmRow]!.indexOf("Confirm") + 1);
		expect(events).toEqual(["main:ext://item/0", "modal:confirm"]);

		// After closing modal, main hits work again.
		modalOpen.set(false);
		term.render();
		click(0, 2);
		expect(events).toEqual(["main:ext://item/0", "modal:confirm", "main:ext://item/0"]);
	});

	it("clears pinned block selection on Escape without swallowing the key (yielding to covering popups) and drops stale action rects before the next frame", () => {
		defineRolePainter("rows", "test.coveringPopup", () => ({ rows: ["/model"], covering: 1 }));
		const focusedEscapes: string[] = [];
		const actionsRun: TranscriptBlockActionId[] = [];
		const actionable = new Set<UiNode>();
		const popupOpen = signal(false);
		let dockEditor: UiNode | undefined;
		term = createTestTerminal(
			() => ({
				main: <rows lines={["assistant line 1", "assistant line 2"]} ref={node => actionable.add(node)} />,
				dock: (
					<col
						onKey={key => {
							if (key.id === "escape") {
								if (popupOpen.peek()) {
									popupOpen.set(false);
									focusedEscapes.push("popup");
								} else {
									focusedEscapes.push("interrupt");
								}
								return true;
							}
							return false;
						}}
					>
						<editor
							ref={node => {
								dockEditor = node;
							}}
							text=""
							cursor={0}
						/>
						{() => (popupOpen() ? <rows role="test.coveringPopup" lines={["/model"]} /> : undefined)}
					</col>
				),
			}),
			{
				columns: 44,
				rows: 6,
				screen: () => "fullscreen",
				blockActions: node =>
					actionable.has(node)
						? [
								{ id: "copy", label: "Copy" },
								{ id: "view", label: "View" },
							]
						: undefined,
				onBlockAction: (_node, action) => actionsRun.push(action),
			},
		);

		term.focus(dockEditor!);

		// Pure hover (no pinned click): Escape is NOT consumed so focused composer/interrupt receives it.
		mouse("move", 0, 2, "none");
		expect(term.screen()[0]).toContain("[Copy]");
		term.press("escape");
		expect(focusedEscapes).toEqual(["interrupt"]);

		// Pinned click selection: Escape clears the bar AND passes through immediately so single Escape triggers interrupt.
		click(0, 2);
		const copyCol = term.screen()[0]!.indexOf("[Copy]");
		expect(copyCol).toBeGreaterThan(0);
		term.press("escape");
		expect(term.screen()[0]).not.toContain("[Copy]");
		expect(focusedEscapes).toEqual(["interrupt", "interrupt"]);

		// Covering popup (e.g. completion menu) takes Escape first without clearing the pinned block underneath.
		click(0, 2);
		expect(term.screen()[0]).toContain("[Copy]");
		popupOpen.set(true);
		term.render();
		term.press("escape");
		expect(focusedEscapes).toEqual(["interrupt", "interrupt", "popup"]);
		expect(popupOpen()).toBe(false);
		expect(term.screen()[0]).toContain("[Copy]");
		// Next Escape (popup now closed) clears the pinned block and still passes through to interrupt.
		term.press("escape");
		expect(term.screen()[0]).not.toContain("[Copy]");
		expect(focusedEscapes).toEqual(["interrupt", "interrupt", "popup", "interrupt"]);

		// Within a single frame interval (before renderNow), rapid double-click on [Copy] must fire only once.
		click(0, 2);
		const copyCol2 = term.screen()[0]!.indexOf("[Copy]");
		term.backend.dispatch({
			type: "mouse",
			mouse: { action: "press", row: 0, col: copyCol2 + 1, button: "left", mods: [] },
		});
		term.backend.dispatch({
			type: "mouse",
			mouse: { action: "press", row: 0, col: copyCol2 + 1, button: "left", mods: [] },
		});
		term.render();
		expect(actionsRun).toEqual(["copy"]);

		// Same-frame Escape followed immediately by a click at the old [Copy] coordinates must not ghost-fire.
		click(0, 2);
		const copyCol3 = term.screen()[0]!.indexOf("[Copy]");
		term.backend.dispatch({ type: "key", key: { id: "escape", kind: "press", raw: "\x1b" } });
		term.backend.dispatch({
			type: "mouse",
			mouse: { action: "press", row: 0, col: copyCol3 + 1, button: "left", mods: [] },
		});
		term.render();
		expect(actionsRun).toEqual(["copy"]);
	});
});

describe("fullscreen transcript link clicks", () => {
	it("opens OSC 8 links, plain URLs, and paths on Ctrl/Alt+Click without opening on unmodified click or breaking drag, double-click, or triple-click row selection", () => {
		const opened: TranscriptLinkHit[] = [];
		const copied: string[] = [];
		term = createTestTerminal(
			() => ({
				main: (
					<rows
						lines={[
							"visit \x1b]8;;https://omp.sh\x1b\\omp\x1b]8;;\x1b\\ now",
							"see https://example.test/ref and src/app.ts:12",
						]}
					/>
				),
				dock: <rows lines={["> draft"]} />,
			}),
			{
				columns: 60,
				rows: 6,
				screen: () => "fullscreen",
				openLink: link => {
					opened.push(link);
				},
				copySelection: text => copied.push(text),
			},
		);

		// Dragging across an OSC 8 link selects & copies text without opening the link.
		mouse("press", 0, 6);
		mouse("drag", 0, 8);
		mouse("release", 0, 8);
		expect(copied).toEqual(["omp"]);
		expect(opened).toEqual([]);

		// Stationary unmodified click on an OSC 8 link must NOT open it.
		click(0, 7);
		expect(opened).toEqual([]);

		// Unmodified click -> double-click selects word -> triple-click selects entire row.
		click(1, 36);
		expect(opened).toEqual([]);
		click(1, 36);
		expect(copied.at(-1)).toBe("src/app.ts");
		click(1, 36);
		expect(copied.at(-1)).toBe("see https://example.test/ref and src/app.ts:12");
		expect(opened).toEqual([]);

		// Ctrl+Click opens OSC 8 link and plain URL; Alt+Click opens plain local path with line number.
		mouse("press", 0, 7, "left", ["ctrl"]);
		mouse("press", 1, 8, "left", ["ctrl"]);
		mouse("press", 1, 36, "left", ["alt"]);
		expect(opened.map(link => [link.kind, link.target])).toEqual([
			["osc8", "https://omp.sh"],
			["url", "https://example.test/ref"],
			["path", "src/app.ts:12"],
		]);
	});
});

describe("fullscreen block quick actions", () => {
	it("shows floating [Copy] [View] on stationary block click or hover, dispatches clicks, and skips Kitty placeholder rows", () => {
		const items = signal([
			{ id: "notice", actionable: false, lines: ["static notice"] },
			{ id: "reply", actionable: true, lines: ["assistant line 1", "assistant line 2"] },
			{ id: "img", actionable: true, lines: [`${KITTY_PLACEHOLDER}img`] },
		]);
		const actionsRun: { node: UiNode; action: TranscriptBlockActionId }[] = [];
		const actionableNodes = new Set<UiNode>();
		term = createTestTerminal(
			() => ({
				main: (
					<For each={items}>
						{item => (
							<rows
								lines={item.lines}
								ref={node => {
									if (item.actionable) actionableNodes.add(node);
								}}
							/>
						)}
					</For>
				),
				dock: <rows lines={["> draft"]} />,
			}),
			{
				columns: 44,
				rows: 8,
				screen: () => "fullscreen",
				blockActions: node =>
					actionableNodes.has(node)
						? [
								{ id: "copy", label: "Copy" },
								{ id: "view", label: "View" },
							]
						: undefined,
				onBlockAction: (node, action) => actionsRun.push({ node, action }),
			},
		);

		// Clicking a non-actionable block never renders [Copy] [View].
		click(0, 2);
		expect(term.screen().join("\n")).not.toContain("[Copy]");

		// Clicking the actionable block reveals [Copy] [View] on its first visible row (row 2 after separator).
		click(2, 2);
		const barRow = term.screen()[2]!;
		expect(barRow).toContain("[Copy]");
		expect(barRow).toContain("[View]");

		// Clicking [Copy] fires onBlockAction("copy") and dismisses the bar.
		click(2, barRow.indexOf("[Copy]") + 1);
		expect(actionsRun).toHaveLength(1);
		expect(actionsRun[0]!.action).toBe("copy");
		expect(term.screen()[2]).not.toContain("[Copy]");

		// Clicking the block again and clicking [View] fires onBlockAction("view").
		click(3, 2);
		const barRow2 = term.screen()[2]!;
		click(2, barRow2.indexOf("[View]") + 1);
		expect(actionsRun).toHaveLength(2);
		expect(actionsRun[1]!.action).toBe("view");

		// Hovering a Kitty placeholder block never overwrites the placeholder cells.
		mouse("move", 5, 1, "none");
		expect(term.rows()[5]).toContain(KITTY_PLACEHOLDER);
		expect(term.screen()[5]).not.toContain("[Copy]");

		// Hover motion over an actionable text block reveals [Copy] [View], and leaving clears it.
		mouse("move", 2, 2, "none");
		expect(term.screen()[2]).toContain("[Copy]");
		mouse("move", 0, 2, "none");
		expect(term.screen()[2]).not.toContain("[Copy]");
	});

	it("anchors [Copy] [View] independently on Markdown fenced code blocks across backticks, tildes, bare fences, nested lists/quotes, soft-wrapped lines, tabs, codeFrame, and scrolled viewports", () => {
		const tsCode = [
			"export interface TuiSelectionCheck {",
			"\treadonly longUrl: string;",
			"}",
			'export const fixture = "https://example.invalid/codeblock/soft-wrap-unwrap-check/abcdefghijklmnopqrstuvwxyz0123456789/end";',
		].join("\n");
		const bareCode = "plain line one\nplain line two";
		const tildeCode = "def greet(name):\n    return f'hi {name}'";
		const listCode = "echo inside-list";
		const nestedFenceCode = "```ts\nconst inner = 1;\n```";

		const markdown = [
			"### 1. Intro section",
			"",
			"Intro paragraph line A",
			"Intro paragraph line B",
			"Intro paragraph line C",
			"",
			"### 2. Multiple fences",
			"",
			"```",
			bareCode,
			"```",
			"",
			"~~~python",
			tildeCode,
			"~~~",
			"",
			"- Item with nested fence:",
			"",
			"  ```bash",
			`  ${listCode}`,
			"  ```",
			"",
			"> ````markdown",
			`> ${nestedFenceCode.split("\n").join("\n> ")}`,
			"> ````",
			"",
			"### 3. 带 [Copy] / [View] 的代码块（含超长单行 + 多行硬换行）",
			"",
			"```typescript",
			tsCode,
			"```",
			"",
			"### 4. Trailing section",
			"",
			"Footer paragraph line 1",
			"Footer paragraph line 2",
			"Footer paragraph line 3",
			"Footer paragraph line 4",
			"Footer paragraph line 5",
			"Footer paragraph line 6",
			"Footer paragraph line 7",
			"Footer paragraph line 8",
		].join("\n");

		const actionsRun: { action: TranscriptBlockActionId; target: TranscriptBlockActionTarget | undefined }[] = [];
		const copiedSelections: string[] = [];
		const actionable = new Set<UiNode>();
		term = createTestTerminal(
			() => ({
				main: <md text={markdown} ref={node => actionable.add(node)} />,
				dock: <rows lines={["> draft"]} />,
			}),
			{
				columns: 64,
				rows: 14,
				screen: () => "fullscreen",
				copySelection: text => copiedSelections.push(text),
				blockActions: node =>
					actionable.has(node)
						? [
								{ id: "copy", label: "Copy" },
								{ id: "view", label: "View" },
							]
						: undefined,
				onBlockAction: (_node, action, target) => actionsRun.push({ action, target }),
			},
		);

		// Scroll so Section 3 and the ```typescript opening fence sit in the middle of the viewport (message top is scrolled above).
		term.backend.scroll("start");
		term.render();
		while (!term.screen().some(line => line.includes("```typescript"))) {
			term.backend.scroll(3);
			term.render();
		}
		// Center ```typescript away from row 0 so we prove it attaches to the fence row rather than viewport row 0.
		while (term.screen().findIndex(line => line.includes("```typescript")) < 2) {
			term.backend.scroll(-1);
			term.render();
		}
		const tsFenceRow = term.screen().findIndex(line => line.includes("```typescript"));
		expect(tsFenceRow).toBeGreaterThanOrEqual(2);
		expect(term.screen()[0]).not.toContain("Intro section");

		// Hover inside the TypeScript code body: [Copy] [View] renders on the ```typescript row, NOT row 0.
		mouse("move", tsFenceRow + 2, 4, "none");
		expect(term.screen()[tsFenceRow]).toContain("[Copy]");
		expect(term.screen()[tsFenceRow]).toContain("[View]");
		expect(term.screen()[0]).not.toContain("[Copy]");

		// Move onto [Copy] and click: receives exact clean TypeScript code (preserving tab & unwrapped long URL, no fences).
		const copyCol = term.screen()[tsFenceRow]!.indexOf("[Copy]");
		mouse("move", tsFenceRow, copyCol + 1, "none");
		click(tsFenceRow, copyCol + 1);
		expect(actionsRun).toHaveLength(1);
		expect(actionsRun[0]).toEqual({
			action: "copy",
			target: { kind: "code", language: "typescript", code: tsCode },
		});

		// Stationary click on the code block body clears any stale hover on another row and pins [Copy] [View] on the fence row.
		mouse("move", 0, 2, "none");
		expect(term.screen()[0]).toContain("[Copy]");
		click(tsFenceRow + 1, 4);
		expect(term.screen()[tsFenceRow]).toContain("[View]");
		expect(term.screen()[0]).not.toContain("[Copy]");
		const viewCol = term.screen()[tsFenceRow]!.indexOf("[View]");
		click(tsFenceRow, viewCol + 1);
		expect(actionsRun).toHaveLength(2);
		expect(actionsRun[1]).toEqual({
			action: "view",
			target: { kind: "code", language: "typescript", code: tsCode },
		});

		// Scroll further down so ```typescript scrolls ABOVE row 0 while its code body remains visible:
		// clicking the visible body attaches [Copy] [View] to viewport row 0 (first visible row of the code block).
		term.backend.scroll(tsFenceRow + 1);
		term.render();
		expect(term.screen().some(line => line.includes("```typescript"))).toBe(false);
		expect(term.screen()[0]).toContain("export");
		click(1, 4);
		expect(term.screen()[0]).toContain("[Copy]");
		click(0, term.screen()[0]!.indexOf("[Copy]") + 1);
		expect(actionsRun.at(-1)).toEqual({
			action: "copy",
			target: { kind: "code", language: "typescript", code: tsCode },
		});

		// Clicking non-code prose (### 4. Trailing section) attaches [Copy] [View] to viewport row 0 with target kind "block",
		// and hovering onto row 0's [Copy] (whose underlying row 0 is inside the TS code block!) keeps target kind "block".
		const footerRow = term.screen().findIndex(line => line.includes("Footer paragraph"));
		expect(footerRow).toBeGreaterThan(0);
		click(footerRow, 4);
		expect(term.screen()[0]).toContain("[Copy]");
		const proseCopyCol = term.screen()[0]!.indexOf("[Copy]");
		mouse("move", 0, proseCopyCol + 1, "none");
		click(0, proseCopyCol + 1);
		expect(actionsRun.at(-1)).toEqual({
			action: "copy",
			target: { kind: "block" },
		});

		// Drag-selecting inside the code block hides [Copy] [View] and copies only selected cells without running block actions.
		const beforeCount = actionsRun.length;
		mouse("press", 0, 2);
		mouse("drag", 0, 10);
		expect(term.screen()[0]).not.toContain("[Copy]");
		mouse("release", 0, 10);
		expect(actionsRun).toHaveLength(beforeCount);
		expect(copiedSelections.length).toBeGreaterThan(0);
		term.backend.extendSelection("clear");
		term.render();

		const scrollToLine = (needle: string): number => {
			term!.backend.scroll("start");
			term!.render();
			for (let step = 0; step < 30; step++) {
				const found = term!.screen().findIndex(line => line.includes(needle));
				if (found >= 1 && found <= 8) return found;
				term!.backend.scroll(2);
				term!.render();
			}
			return term!.screen().findIndex(line => line.includes(needle));
		};

		const bareRow = scrollToLine("plain line one");
		expect(bareRow).toBeGreaterThanOrEqual(1);
		click(bareRow, 4);
		const bareFenceRow = term.screen().findIndex(line => line.includes("[Copy]"));
		expect(bareFenceRow).toBeGreaterThanOrEqual(0);
		click(bareFenceRow, term.screen()[bareFenceRow]!.indexOf("[Copy]") + 1);
		expect(actionsRun.at(-1)).toEqual({
			action: "copy",
			target: { kind: "code", code: bareCode },
		});

		const pyRow = scrollToLine("def greet");
		expect(pyRow).toBeGreaterThanOrEqual(1);
		click(pyRow, 4);
		const pyFenceRow = term.screen().findIndex(line => line.includes("[Copy]"));
		expect(pyFenceRow).toBeGreaterThanOrEqual(0);
		click(pyFenceRow, term.screen()[pyFenceRow]!.indexOf("[Copy]") + 1);
		expect(actionsRun.at(-1)).toEqual({
			action: "copy",
			target: { kind: "code", language: "python", code: tildeCode },
		});

		const listCodeRow = scrollToLine("echo inside-list");
		expect(listCodeRow).toBeGreaterThanOrEqual(1);
		click(listCodeRow, 4);
		const listFenceRow = term.screen().findIndex(line => line.includes("[Copy]"));
		expect(listFenceRow).toBeGreaterThanOrEqual(0);
		click(listFenceRow, term.screen()[listFenceRow]!.indexOf("[Copy]") + 1);
		expect(actionsRun.at(-1)).toEqual({
			action: "copy",
			target: { kind: "code", language: "bash", code: listCode },
		});

		const nestedRow = scrollToLine("const inner = 1;");
		expect(nestedRow).toBeGreaterThanOrEqual(1);
		click(nestedRow, 4);
		const nestedFenceRow = term.screen().findIndex(line => line.includes("[Copy]"));
		expect(nestedFenceRow).toBeGreaterThanOrEqual(0);
		click(nestedFenceRow, term.screen()[nestedFenceRow]!.indexOf("[Copy]") + 1);
		expect(actionsRun.at(-1)).toEqual({
			action: "copy",
			target: { kind: "code", language: "markdown", code: nestedFenceCode },
		});

		// With tui.codeFrame enabled (dashed hairlines instead of backticks), code block actions still anchor & copy cleanly.
		setMarkdownLook({ ...markdownLook(), codeFrame: true });
		term.render();
		const framedRow = scrollToLine("const inner = 1;");
		expect(framedRow).toBeGreaterThanOrEqual(1);
		click(framedRow, 4);
		const framedBarRow = term.screen().findIndex(line => line.includes("[Copy]"));
		expect(framedBarRow).toBeGreaterThanOrEqual(0);
		click(framedBarRow, term.screen()[framedBarRow]!.indexOf("[Copy]") + 1);
		expect(actionsRun.at(-1)).toEqual({
			action: "copy",
			target: { kind: "code", language: "markdown", code: nestedFenceCode },
		});
	});

	it("preserves exact tabs per fence without cross-fence misattribution when fences share trailing lines", () => {
		const theme = currentTheme();
		const first = "if (a) {\n\treturn 1;\n}";
		const second = "if (b) {\n   return 1;\n}";
		const doc = ["Intro\tcolumn", "", "```ts", first, "```", "", "```ts", second, "```"].join("\n");
		const staticFrame = renderMarkdownFrame(doc, 60, { theme, stream: false });
		expect(staticFrame.rows[0]?.trimEnd()).toBe("Intro   column");
		expect(staticFrame.codeBlocks?.map(block => block.code)).toEqual([first, second]);

		const streamFrame = renderMarkdownFrame(doc, 60, { theme, stream: true });
		expect(streamFrame.codeBlocks?.map(block => block.code)).toEqual([first, second]);
		for (const row of streamFrame.rows) expect(row).not.toContain("\t");
	});
});

describe("middle-click PRIMARY selection paste", () => {
	it("pastes PRIMARY selection into the dock editor and fullscreen search bar while blocking modals and transcript clicks", async () => {
		const draft = signal("");
		const cursor = signal(0);
		const modal = signal(false);
		let primaryValue = "from-primary";
		term = createTestTerminal(
			() => ({
				main: <rows lines={["transcript row 0", "transcript row 1"]} />,
				dock: (
					<editor
						text={draft}
						cursor={cursor}
						onEdit={edit => {
							const text = draft.peek();
							draft.set(text.slice(0, edit.from) + edit.text + text.slice(edit.to));
							cursor.set(edit.cursor);
						}}
					/>
				),
				layer: () =>
					modal() ? (
						<overlay modal>
							<rows lines={["modal"]} />
						</overlay>
					) : undefined,
			}),
			{
				columns: 30,
				rows: 5,
				screen: () => "fullscreen",
				readPrimarySelection: () => Promise.resolve(primaryValue),
			},
		);

		// Middle-click on transcript does not paste into the editor.
		mouse("press", 0, 2, "middle");
		await Bun.sleep(5);
		term.render();
		expect(draft()).toBe("");

		// Middle-click on dock editor (row 4) pastes PRIMARY text.
		mouse("press", 4, 2, "middle");
		await Bun.sleep(5);
		term.render();
		expect(draft()).toBe("from-primary");

		// Middle-click while modal is open must not paste into the hidden dock editor.
		primaryValue = "should-not-paste";
		modal.set(true);
		term.render();
		mouse("press", 4, 2, "middle");
		await Bun.sleep(5);
		term.render();
		expect(draft()).toBe("from-primary");

		// Middle-click on fullscreen search bar pastes PRIMARY into the search input.
		modal.set(false);
		primaryValue = "row 1";
		term.render();
		expect(term.backend.openSearch()).toBe(true);
		term.render();
		mouse("press", 4, 8, "middle");
		await Bun.sleep(5);
		term.render();
		expect(term.screen()[4]).toContain("Find: row 1");
	});

	it("drops stale async PRIMARY pastes when target becomes readonly/hidden/disposed, focus moves, search/modal opens, backend suspends, or read rejects", async () => {
		const draft = signal("");
		const cursor = signal(0);
		const readonly = signal(false);
		const hidden = signal(false);
		const mounted = signal(true);
		const modal = signal(false);
		let otherNode: UiNode | undefined;
		let editorNode: UiNode | undefined;
		let pending = Promise.withResolvers<string>();

		term = createTestTerminal(
			() => ({
				main: <rows lines={["transcript line 0", "transcript line 1"]} />,
				dock: (
					<col hidden={hidden}>
						<rows
							lines={["dock-other"]}
							ref={node => {
								otherNode = node;
							}}
						/>
						{() =>
							mounted() ? (
								<editor
									ref={node => {
										editorNode = node;
									}}
									readonly={readonly}
									text={draft}
									cursor={cursor}
									onEdit={edit => {
										const text = draft.peek();
										draft.set(text.slice(0, edit.from) + edit.text + text.slice(edit.to));
										cursor.set(edit.cursor);
									}}
								/>
							) : undefined
						}
					</col>
				),
				layer: () =>
					modal() ? (
						<overlay modal>
							<rows lines={["modal"]} />
						</overlay>
					) : undefined,
			}),
			{
				columns: 30,
				rows: 6,
				screen: () => "fullscreen",
				readPrimarySelection: () => {
					pending = Promise.withResolvers<string>();
					return pending.promise;
				},
			},
		);

		term.focus(editorNode!);
		const editorRow = 5;

		// 1. Target switches to readonly before PRIMARY resolves.
		mouse("press", editorRow, 2, "middle");
		readonly.set(true);
		term.render();
		pending.resolve("readonly-race");
		await Promise.resolve();
		expect(draft()).toBe("");
		readonly.set(false);
		term.render();

		// 2. Ancestor becomes hidden before PRIMARY resolves.
		mouse("press", editorRow, 2, "middle");
		hidden.set(true);
		term.render();
		pending.resolve("hidden-race");
		await Promise.resolve();
		expect(draft()).toBe("");
		hidden.set(false);
		term.render();

		// 3. Fullscreen search opens while dock paste is in flight.
		mouse("press", editorRow, 2, "middle");
		expect(term.backend.openSearch()).toBe(true);
		term.render();
		pending.resolve("search-race");
		await Promise.resolve();
		expect(draft()).toBe("");
		term.press("escape");

		// 4. Focus moves to another dock widget while dock paste is in flight.
		mouse("press", editorRow, 2, "middle");
		term.focus(otherNode!);
		pending.resolve("focus-race");
		await Promise.resolve();
		expect(draft()).toBe("");
		expect(term.surface.focused()).toBe(otherNode!);
		term.focus(editorNode!);

		// 5. Backend stops and restarts (suspend/resume) while paste is in flight.
		mouse("press", editorRow, 2, "middle");
		term.backend.stop();
		term.backend.start();
		pending.resolve("suspend-race");
		await Promise.resolve();
		expect(draft()).toBe("");

		// 6. Search bar paste dropped if a modal opens before PRIMARY resolves.
		expect(term.backend.openSearch()).toBe(true);
		term.render();
		mouse("press", 5, 8, "middle");
		modal.set(true); // Layer changes before next frame closes search.
		pending.resolve("search-modal-race");
		await Promise.resolve();
		modal.set(false);
		term.render();
		expect(term.screen()[5]).not.toContain("search-modal-race");

		// 7. Target node disposed before PRIMARY resolves.
		mouse("press", editorRow, 2, "middle");
		mounted.set(false);
		term.render();
		pending.resolve("disposed-race");
		await Promise.resolve();
		expect(draft()).toBe("");
		mounted.set(true);
		term.render();

		// 8. Rejected PRIMARY read is ignored cleanly without throwing.
		mouse("press", editorRow, 2, "middle");
		pending.reject(new Error("clipboard daemon failed"));
		await Promise.resolve();
		expect(draft()).toBe("");
	});

	it("never steals focus from focused dock dialogs on middle-click and routes paste through focused dock paste handlers without moving focus", async () => {
		const draft = signal("");
		const cursor = signal(0);
		const approvalOpen = signal(false);
		const askOpen = signal(true);
		const approvalPastes: string[] = [];
		let askNode: UiNode | undefined;
		let otherSiblingNode: UiNode | undefined;
		let editorNode: UiNode | undefined;
		let pending = Promise.withResolvers<string>();
		let primaryReads = 0;

		term = createTestTerminal(
			() => ({
				main: <rows lines={["transcript 0", "transcript 1"]} />,
				dock: [
					() =>
						askOpen() ? (
							<rows
								lines={["Ask: pick one"]}
								ref={node => {
									askNode = node;
								}}
							/>
						) : undefined,
					<col key="composer">
						{() =>
							approvalOpen() ? (
								<col
									onPaste={paste => {
										approvalPastes.push(paste.text);
										draft.set(draft.peek() + paste.text);
										cursor.set(draft.peek().length);
										return true;
									}}
								>
									<rows lines={["Approval: allow bash?"]} />
								</col>
							) : (
								<rows
									lines={["status"]}
									ref={node => {
										otherSiblingNode = node;
									}}
								/>
							)
						}
						<editor
							ref={node => {
								editorNode = node;
							}}
							text={draft}
							cursor={cursor}
							onEdit={edit => {
								const text = draft.peek();
								draft.set(text.slice(0, edit.from) + edit.text + text.slice(edit.to));
								cursor.set(edit.cursor);
							}}
						/>
					</col>,
				],
			}),
			{
				columns: 36,
				rows: 8,
				screen: () => "fullscreen",
				readPrimarySelection: () => {
					primaryReads++;
					pending = Promise.withResolvers<string>();
					return pending.promise;
				},
			},
		);

		// 1. AskDialog in another dock slot holds focus: middle-click on composer must NOT steal focus or inject text.
		term.focus(askNode!);
		term.render();
		const editorRow = term.screen().length - 1;
		mouse("press", editorRow, 2, "middle");
		await Promise.resolve();
		expect(term.surface.focused()).toBe(askNode!);
		expect(draft()).toBe("");
		expect(primaryReads).toBe(0);

		// 2. Non-paste sibling inside the same dock container holds focus: must NOT steal focus or inject into editor.
		askOpen.set(false);
		term.render();
		term.focus(otherSiblingNode!);
		mouse("press", editorRow, 2, "middle");
		await Promise.resolve();
		expect(term.surface.focused()).toBe(otherSiblingNode!);
		expect(draft()).toBe("");
		expect(primaryReads).toBe(0);

		// 3. ApprovalDialog inside composer dock holds focus with onPaste: keeps focus on approval and delivers via onPaste.
		approvalOpen.set(true);
		term.render();
		const approvalNode = term.surface.dock().at(-1)!.children()[0]!;
		term.focus(approvalNode);
		mouse("press", editorRow, 2, "middle");
		expect(primaryReads).toBe(1);
		pending.resolve("steer-draft");
		await Promise.resolve();
		term.render();
		expect(term.surface.focused()).toBe(approvalNode);
		expect(approvalPastes).toEqual(["steer-draft"]);
		expect(draft()).toBe("steer-draft");

		// 4. Stale async paste for ApprovalDialog is dropped if focus leaves approvalNode before PRIMARY resolves.
		mouse("press", editorRow, 2, "middle");
		expect(primaryReads).toBe(2);
		term.focus(editorNode!);
		pending.resolve("stale-approval");
		await Promise.resolve();
		expect(approvalPastes).toEqual(["steer-draft"]);
		expect(draft()).toBe("steer-draft");
	});
});
