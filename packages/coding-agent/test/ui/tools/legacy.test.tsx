/** @jsxImportSource @oh-my-pi/pi-tui */
import { describe, expect, it, vi } from "bun:test";
import { createRoot, isUiNode, type UiNode } from "@oh-my-pi/pi-tui";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import "../../../src/ui/styles/tools";
import "../../../src/ui/tools";
import type { ExtensionTheme } from "../../../src/extensibility/extensions/render-types";
import type { ToolViewState } from "../../../src/ui/tools/contract";
import { defaultPresenter } from "../../../src/ui/tools/default";
import { type LegacyToolRenderer, legacyParts, legacyPresenter } from "../../../src/ui/tools/legacy";
import { ToolBlock, ToolCall } from "../../../src/ui/transcript/tool-block";

const STATE: ToolViewState = { expanded: false, isPartial: false, argsComplete: true, executionStarted: true };
const RESULT = { content: [{ type: "text", text: "done" }] };

function blockTerminal(renderer: LegacyToolRenderer) {
	const call = new ToolCall({
		id: "call1",
		name: "ext_tool",
		args: { q: "needle" },
		presenter: legacyPresenter(renderer, defaultPresenter),
	});
	call.setArgsComplete();
	call.setExecutionStarted();
	call.updateResult(RESULT, false);
	return createTestTerminal(() => ({ main: <ToolBlock call={call} /> }), { columns: 40, rows: 12 });
}

/** The plain screen of a tool block for `renderer`, after its result. */
function blockScreen(renderer: LegacyToolRenderer): string[] {
	const term = blockTerminal(renderer);
	try {
		return term.screen().filter(row => row.trim() !== "");
	} finally {
		term.dispose();
	}
}

describe("extension tool render hooks", () => {
	it("draws a rows object in the terminal only, keeping the base view for Tern", () => {
		createRoot(() => {
			const presenter = legacyPresenter({ renderCall: () => ({ render: () => ["call rows"] }) }, defaultPresenter);
			const view = presenter.call?.({ q: "x" }, STATE);
			const base = defaultPresenter.call?.({ q: "x" }, STATE);
			expect(view?.term?.look).toBe("legacy");
			expect(view?.body).toEqual(base?.body);
		});
	});

	it("puts node output in the view's body so both backends draw it", () => {
		createRoot(() => {
			const presenter = legacyPresenter({ renderCall: () => <text text="call node" /> }, defaultPresenter);
			const view = presenter.call?.({ q: "x" }, STATE);
			const body = view?.body as readonly UiNode[];
			expect(body).toHaveLength(1);
			expect(isUiNode(body[0]) && body[0].kind).toBe("text");
			expect(view?.term).toMatchObject({ parts: body });
		});
	});

	it("paints rows and nodes in order inside the custom-tool box", () => {
		const screen = blockScreen({
			renderCall: (args: never) => <text text={`call ${(args as { q: string }).q}`} />,
			renderResult: () => ({ render: () => ["result rows"] }),
		});
		expect(screen.map(row => row.trim())).toEqual(["call needle", "result rows"]);
	});

	it("routes clicks to a mounted tool's button inside the bash card that ran it", () => {
		const actions: string[] = [];
		const legacy: LegacyToolRenderer = {
			renderCall: () => ({ render: () => ["Header"] }),
			renderResult: () => (
				<button text="Open" actions={{ click: "open" }} onAction={act => void actions.push(act)} />
			),
		};
		const call = new ToolCall({
			id: "call1",
			name: "bash",
			args: { command: "ext_tool && ext_tool" },
			resolveToolCommand: () => ({ legacy }),
		});
		call.setArgsComplete();
		call.setExecutionStarted();
		const dispatch = { tool: "ext_tool", mode: "execute", exitCode: 0, args: {} };
		call.updateResult({ ...RESULT, details: { toolCommands: [dispatch, dispatch] } }, false);
		const term = createTestTerminal(() => ({ main: <ToolBlock call={call} /> }), { columns: 40, rows: 20 });
		try {
			const screen = term.screen();
			const row = screen.findLastIndex(line => line.includes("Open"));
			const col = screen[row]!.indexOf("[");
			const click = (y: number, x: number) => {
				term.mouse({ row: y, col: x, button: "left", action: "press", mods: [] });
				term.mouse({ row: y, col: x, button: "left", action: "release", mods: [] });
			};
			click(row - 1, col);
			click(row, col - 1);
			expect(actions).toEqual([]);
			click(row, col);
			expect(actions).toEqual(["open"]);
		} finally {
			term.dispose();
		}
	});

	it("routes clicks to the result button after call rows, but not to the box padding", () => {
		const actions: string[] = [];
		const term = blockTerminal({
			renderCall: () => ({ render: () => ["Header", "Details"] }),
			renderResult: () => (
				<button text="Open" actions={{ click: "open" }} onAction={act => void actions.push(act)} />
			),
		});
		try {
			const screen = term.screen();
			const row = screen.findIndex(line => line.includes("Open"));
			expect(row).toBeGreaterThan(0);
			const col = screen[row]!.indexOf("[");
			expect(col).toBeGreaterThan(0);
			const click = (y: number, x: number) => {
				term.mouse({ row: y, col: x, button: "left", action: "press", mods: [] });
				term.mouse({ row: y, col: x, button: "left", action: "release", mods: [] });
			};
			click(row - 1, col);
			click(row, col - 1);
			expect(actions).toEqual([]);
			click(row, col);
			expect(actions).toEqual(["open"]);
		} finally {
			term.dispose();
		}
	});

	it("hands renderers the extension theme", () => {
		const renderCall = vi.fn((_args: never, _options: unknown, theme: ExtensionTheme) => ({
			render: () => [theme.bold("x")],
		}));
		createRoot(() => legacyParts({ renderCall }, {}, STATE));
		expect(typeof renderCall.mock.calls[0]?.[2].bold).toBe("function");
	});

	it("reports a throwing hook and falls back to the base view when nothing drew", () => {
		const onRenderError = vi.fn();
		createRoot(() => {
			const presenter = legacyPresenter(
				{
					renderCall: () => {
						throw new Error("boom");
					},
					onRenderError,
				},
				defaultPresenter,
			);
			const view = presenter.call?.({ q: "x" }, STATE);
			expect(view?.term?.look).not.toBe("legacy");
		});
		expect(onRenderError).toHaveBeenCalledWith(expect.any(Error), "call");
		// The terminal shows the generic card instead of an empty block.
		expect(
			blockScreen({
				renderCall: () => {
					throw new Error("boom");
				},
			}).length,
		).toBeGreaterThan(0);
	});

	it("draws nothing for a phase whose hook returns undefined", () => {
		const drawing = createRoot(() =>
			legacyParts({ renderCall: () => undefined, renderResult: () => ({ render: () => ["r"] }) }, {}, STATE, RESULT),
		);
		expect(drawing.failed).toBe(false);
		expect(drawing.parts).toHaveLength(1);
	});
});
