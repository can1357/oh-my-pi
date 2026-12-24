import { beforeEach, describe, expect, it, vi } from "bun:test";
import type { ReviewDiffFile } from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/bundled/annotate/annotation-types";
import type { ExtensionRows } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/render-types";
import type { ExtensionCustomFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { resolveLocalUrlToPath } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { executeBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import type { SpotlightDetails, SpotlightOriginal } from "@oh-my-pi/pi-coding-agent/tools/details/spotlight";
import {
	createRoot,
	effect,
	type JSXNode,
	type KeyEvent,
	nativeRendering,
	signal,
	type TextEdit,
} from "@oh-my-pi/pi-tui";
import { jsx } from "@oh-my-pi/pi-tui/jsx-runtime";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { createDashboardController } from "../../src/autoresearch/dashboard";
import { createExperimentState } from "../../src/autoresearch/state";
import type { AutoresearchDashboardRuntime } from "../../src/ui/apps/autoresearch";
import { presentFullscreen } from "../../src/ui/apps/fullscreen";
import { GitHelp, gitHelpSheet } from "../../src/ui/apps/git";
import { AnnotationReview, annotationReviewSheet } from "../../src/ui/overlays/panels/annotation-review";
import { AnnotationReviewModel } from "../../src/ui/overlays/panels/annotation-review-model";
import { CodexResetFireworks, FIREWORKS_SHEET } from "../../src/ui/overlays/panels/codex-reset-fireworks";
import { PAUSE_SHEET, PauseScreen } from "../../src/ui/overlays/panels/pause-screen";
import { PLAN_SAVE_SHEET, PlanSave } from "../../src/ui/overlays/panels/plan-save";
import { CONSOLE_SHEET, PtyConsole, PtyConsoleModel } from "../../src/ui/overlays/panels/pty-console";
import { SpotlightSheet, spotlightOverlay } from "../../src/ui/overlays/panels/spotlight-sheet";
import { type SheetAttributes, sheetView, showSheet } from "../../src/ui/overlays/sheet";
import { type NativeNode, nativeShell } from "../helpers/native-shell";
import { useModeHarness } from "../helpers/tcodingagen19";

const ESCAPE = "\x1b[27u";
const ENTER = "\r";
const FORM = `<form><label><input type="radio" name="db" value="sqlite" checked> SQLite</label></form>`;

interface NativeUi {
	node(kind: string, key?: string): NativeNode;
	children(node: NativeNode): NativeNode[];
}

/** The sheet Tern holds in `layer`, and the screen inside it. */
function sheetOf(ui: NativeUi) {
	const overlay = ui.node("overlay");
	expect(overlay.parent).toBe("layer");
	const [screen, ...rest] = ui.children(overlay);
	expect(rest).toEqual([]);
	expect(overlay.p.modal).toBe(true);
	return { props: overlay.p, screen: screen! };
}

function expectLayout(
	ui: NativeUi,
	name: string | undefined,
	size: "sm" | "md" | "lg" | "full",
	anchor: "top" | "center" | "bottom",
	head?: unknown,
	screenRole?: string,
) {
	const { props, screen } = sheetOf(ui);
	expect(props).toEqual({
		...(name ? { role: `omp.overlay.${name}` } : {}),
		size,
		anchor,
		modal: true,
		...(head === undefined ? {} : { head }),
	});
	expect(screen.p.role).toBe(screenRole);
	return screen;
}

describe("sheets Tern draws", () => {
	const harness = useModeHarness();
	let mode: typeof harness.mode;
	beforeEach(() => {
		mode = harness.mode;
	});

	function showClosable(spec: SheetAttributes, render: (close: () => void) => JSXNode) {
		const handle = showSheet(mode.shell, spec, () => render(() => handle.close()));
	}

	/** Open a sheet over a draft; the returned check passes once it closed, the composer has the keys and the draft. */
	async function overDraft(ui: NativeUi, open: () => void | Promise<void>): Promise<() => void> {
		mode.composer.setText("unsent draft");
		const home = mode.shell.focused();
		await open();
		expect(mode.shell.overlays.open()).toBe(true);
		return () => {
			expect(mode.shell.overlays.open()).toBe(false);
			expect(mode.shell.focused()).toBe(home);
			expect(mode.composer.text()).toBe("unsent draft");
			expect(() => ui.node("overlay")).toThrow();
		};
	}

	async function openCustom(factory: ExtensionCustomFactory<void>, fullscreen = false, overlay = true) {
		const shown = harness.mode.showHookCustom<void>(factory, { overlay, fullscreen });
		await Promise.resolve();
		await Promise.resolve();
		return { shown };
	}

	it("mounts /session as the Session info sheet and closes it on Escape", async () => {
		await using ui = await nativeShell(mode.shell);
		const theme = currentTheme();
		const report = [
			`${theme.fg("dim", "File:")} /tmp/s.jsonl`,
			`${theme.fg("dim", "ID:")} 0193-abcd`,
			"",
			theme.style("strong", "Provider"),
			`${theme.fg("dim", "Name:")} parity`,
			"",
			theme.style("strong", "Messages"),
			`${theme.fg("dim", "User:")} 2`,
			"",
			theme.style("strong", "MCP Servers"),
			theme.fg("dim", "None connected"),
		].join("\n");
		const closed = await overDraft(ui, () => mode.showSessionInfo(report));

		const screen = expectLayout(ui, "sessionInfo", "md", "center", "Session info");
		expect(screen.k).toBe("col");
		// The id leads the identity fields.
		const [identity] = ui.children(screen);
		expect(ui.children(identity!).map(field => field.id.split("/").at(-1))).toEqual(["id", "file"]);
		expect(ui.node("kv").p).toMatchObject({
			role: "omp.info.kv",
			items: [{ k: "Name", v: [{ s: "mono", t: "parity" }] }],
		});
		// A line that is no `Key: value` pair is a note of its group.
		const servers = ui.children(screen).at(-2)!;
		expect(servers.p.head).toBe("MCP servers");
		expect(ui.children(servers).map(note => [note.k, note.p.role, note.p.spans])).toEqual([
			["text", "omp.info.note", [{ s: "dim", t: "None connected" }]],
		]);

		ui.type(ESCAPE);
		closed();
	});

	it("shows Fast and computer use together in the native /session info sheet", async () => {
		await using ui = await nativeShell(mode.shell);
		await executeBuiltinSlashCommand("/fast on", { ctx: mode });
		await executeBuiltinSlashCommand("/session info", { ctx: mode });

		const { screen } = sheetOf(ui);
		const modes = ui.children(screen).find(section => section.p.head === "Modes");
		if (!modes) throw new Error("Session info is missing its Modes section");
		const rows = ui.children(modes).find(row => row.k === "kv")?.p.items;
		expect(rows).toEqual(
			expect.arrayContaining([
				{ k: "Fast tier", v: [{ t: "Fast (priority)" }] },
				{ k: "Slow mode", v: [{ t: "off" }] },
				{ k: "Computer use", v: [{ t: "disabled" }] },
				{ k: "Computer prelude", v: [{ t: "inactive" }] },
			]),
		);
	});

	it("sends the native rocket icon with the Ultrafast completion", async () => {
		await using ui = await nativeShell(mode.shell);
		mode.composer.setText("/ult");
		await mode.refreshSlashCommandState(undefined, []);
		const ready = Promise.withResolvers<void>();
		const dispose = createRoot(stop => {
			effect(() => {
				if (mode.composer.completing()) ready.resolve();
			});
			return stop;
		});
		await withTimeout(ready.promise, 1000, "Ultrafast completion did not open").finally(dispose);
		expect(ui.node("item", "ultrafast").p.icon).toBe("rocket");
	});

	it("mounts the jobs sheet as Background jobs and closes it on Escape", async () => {
		const { session } = harness;
		await using ui = await nativeShell(mode.shell);
		vi.spyOn(session, "getAsyncJobTree").mockReturnValue({ running: [], recent: [], agents: [] });
		const closed = await overDraft(ui, () => mode.showJobsSheet());

		expect(sheetOf(ui).props).toEqual({
			role: "omp.overlay.jobs",
			size: "lg",
			anchor: "center",
			modal: true,
			aria: "Background jobs",
		});

		ui.type(ESCAPE);
		closed();
	});

	// Regression: the ask took the keys from under the modal sheet, so Esc cancelled the hidden ask and
	// left the sheet open with no key reaching it.
	it("leaves the keys with the jobs sheet while an ask arrives under it, then hands them to the ask", async () => {
		const { session } = harness;
		await using ui = await nativeShell(mode.shell);
		await mode.initHooksAndCustomTools();
		vi.spyOn(session, "getAsyncJobTree").mockReturnValue({ running: [], recent: [], agents: [] });
		mode.showJobsSheet();
		const sheet = mode.shell.focused();
		const abort = new AbortController();
		const form = mode.getToolUIContext()?.formDialog?.(FORM, { signal: abort.signal });
		if (!form) throw new Error("the interactive mode offers no form dialog");
		try {
			expect(mode.shell.focused()).toBe(sheet);

			ui.type(ESCAPE);
			expect(mode.shell.overlays.open()).toBe(false);
			expect(mode.shell.focused()?.props().role).toBe("omp.ask.card");
		} finally {
			abort.abort();
			await form;
		}
	});

	it("titles the plan review sheet by the plan's heading and cancels it on Escape", async () => {
		const { session } = harness;
		await using ui = await nativeShell(mode.shell);
		const planPath = resolveLocalUrlToPath("local://ship-plan.md", {
			getArtifactsDir: () => session.sessionManager.getArtifactsDir(),
			getSessionId: () => session.sessionManager.getSessionId(),
		});
		await Bun.write(planPath, "# Ship the sheets\n\n## Steps\n\nWrap them.\n");
		mode.planModeEnabled = true;
		const closed = await overDraft(ui, async () => {
			expect(await mode.openPlanReview()).toBe(true);
		});

		expectLayout(ui, "planReview", "lg", "center", "Ship the sheets");
		expect(ui.node("doc").p.text).toContain("## Steps");

		ui.type(ESCAPE);
		for (let turn = 0; turn < 50 && mode.shell.overlays.open(); turn++) await Bun.sleep(1);
		closed();
	});

	it("falls back to the default title for a plan without a title heading and picks with Enter", async () => {
		await using ui = await nativeShell(mode.shell);
		const choice = mode.showPlanReview("## One\n\nA.\n\n## Two\n\nB.\n", "Plan review", [
			{ id: "apply", label: "Approve" },
		]);
		expect(sheetOf(ui).props.head).toBe("Plan review");
		ui.type(ENTER);
		expect(await choice).toBe("apply");
	});

	it("asks for the plan path in a small bottom sheet whose field takes the keys", async () => {
		await using ui = await nativeShell(mode.shell);
		const results: ({ path: string } | undefined)[] = [];
		const closed = await overDraft(ui, () =>
			showClosable(PLAN_SAVE_SHEET, close =>
				PlanSave({
					suggestedPath: signal("plans/suggested.md"),
					onDone: result => {
						results.push(result);
						close();
					},
				}),
			),
		);

		expectLayout(ui, "planSave", "sm", "bottom", "Save plan");
		expect(ui.node("button", "cancel").p.title).toBe("Cancel  esc");

		const field = ui.node("input");
		ui.send({ ev: "edit", sf: ui.sf, id: field.id, from: 0, to: 0, len: 0, text: "notes/plan.md", cursor: 13 });
		expect(ui.node("input").p.text).toBe("notes/plan.md");
		ui.type(ENTER);
		expect(results).toEqual([{ path: "notes/plan.md" }]);
		closed();
	});

	it("mounts the spotlight sheet under its head line", async () => {
		await using ui = await nativeShell(mode.shell);
		const spotlight: SpotlightDetails & { original: SpotlightOriginal } = {
			tool: "bash",
			steps: ["window"],
			inChars: 48_800,
			outChars: 2_400,
			inTokens: 52_000,
			outTokens: 12_000,
			savedTokens: 40_000,
			original: {
				url: "local://7.log",
				lines: 3,
				start: 1,
				heat: "1-29",
				kept: [[1, 1]],
			},
		};
		const closed = await overDraft(ui, () =>
			showClosable(spotlightOverlay(spotlight), onClose =>
				SpotlightSheet({
					spotlight,
					original: "INFO boot\nINFO step\nERROR refused",
					reduced: "INFO boot\n… [2-3]",
					onClose,
				}),
			),
		);

		expectLayout(ui, "spotlight", "lg", "center", expect.stringMatching(/^⭐ Spotlight · bash · /));

		ui.type(ESCAPE);
		closed();
	});

	it("drops the fireworks sheet from the top edge without a title", async () => {
		await using ui = await nativeShell(mode.shell);
		const closed = await overDraft(ui, () =>
			showClosable(FIREWORKS_SHEET, onClose =>
				CodexResetFireworks({
					event: { kind: "unscheduled-weekly-reset" },
					startedAt: 0,
					onClose,
				}),
			),
		);

		expectLayout(ui, "fireworks", "md", "top");
		expect(ui.node("shimmer").p.text).toBe("OpenAI reset");

		ui.type(ESCAPE);
		closed();
	});

	it("pauses in a sheet over the session, not on a page, and resumes on Enter", async () => {
		await using ui = await nativeShell(mode.shell);
		const resumed = Promise.withResolvers<void>();
		let done: Promise<void> | undefined;
		const closed = await overDraft(ui, () => {
			done = presentFullscreen(mode.shell, () => ({
				view: () =>
					PauseScreen({
						since: () => 0,
						work: () => ({ unsettledTurns: 0, unfinishedJobs: 0 }),
						onResume: () => resumed.resolve(),
					}),
				sheet: PAUSE_SHEET,
				done: resumed.promise,
			}));
		});

		expectLayout(ui, "pause", "md", "center", "Paused");

		ui.type(ENTER);
		await done;
		closed();
	});

	it("updates the native pause sheet when outstanding work changes, settles, and resumes waiting", async () => {
		await using ui = await nativeShell(mode.shell);
		const work = signal({ unsettledTurns: 2, unfinishedJobs: 1 });
		const resumed = Promise.withResolvers<void>();
		let done: Promise<void> | undefined;
		const closed = await overDraft(ui, () => {
			done = presentFullscreen(mode.shell, () => ({
				view: () =>
					PauseScreen({
						since: () => 0,
						work,
						onResume: () => resumed.resolve(),
					}),
				sheet: PAUSE_SHEET,
				done: resumed.promise,
			}));
		});

		expect(ui.node("text", "settlement").p.spans).toEqual([
			{ s: "warning", t: "Pausing — waiting for work to settle" },
		]);
		expect(ui.node("text", "unsettled-turns").p.spans).toEqual([{ s: "muted", t: "Unsettled turns: 2" }]);
		expect(ui.node("text", "unfinished-jobs").p.spans).toEqual([{ s: "muted", t: "Unfinished jobs: 1" }]);

		work.set({ unsettledTurns: 1, unfinishedJobs: 0 });
		expect(ui.node("text", "settlement").p.spans).toEqual([
			{ s: "warning", t: "Pausing — waiting for work to settle" },
		]);
		expect(ui.node("text", "unsettled-turns").p.spans).toEqual([{ s: "muted", t: "Unsettled turns: 1" }]);
		expect(ui.node("text", "unfinished-jobs").p.spans).toEqual([{ s: "muted", t: "Unfinished jobs: 0" }]);

		work.set({ unsettledTurns: 0, unfinishedJobs: 0 });
		expect(ui.node("text", "settlement").p.spans).toEqual([{ s: "success", t: "Paused — ready to suspend" }]);
		expect(() => ui.node("text", "unsettled-turns")).toThrow();
		expect(() => ui.node("text", "unfinished-jobs")).toThrow();

		work.set({ unsettledTurns: 1, unfinishedJobs: 0 });
		expect(ui.node("text", "settlement").p.spans).toEqual([
			{ s: "warning", t: "Pausing — waiting for work to settle" },
		]);
		expect(ui.node("text", "unsettled-turns").p.spans).toEqual([{ s: "muted", t: "Unsettled turns: 1" }]);
		expect(ui.node("text", "unfinished-jobs").p.spans).toEqual([{ s: "muted", t: "Unfinished jobs: 0" }]);

		ui.type(ENTER);
		await done;
		closed();
	});

	it("gives an extension overlay a modal bottom sheet and its view the keys", async () => {
		await using ui = await nativeShell(mode.shell);
		const keys: string[] = [];
		let finish: (() => void) | undefined;
		let shown: Promise<void> | undefined;
		const closed = await overDraft(ui, async () => {
			({ shown } = await openCustom((_ui, _theme, _keybindings, done): ExtensionRows => {
				finish = () => done();
				return { render: () => ["Parity overlay"], handleInput: data => void keys.push(data) };
			}));
		});

		expect(expectLayout(ui, undefined, "lg", "bottom").k).toBe("rows");
		ui.type("q");
		expect(keys).toEqual(["q"]);

		finish?.();
		await shown;
		closed();
	});

	it.each([
		["a sheet", true],
		["a view in the composer's place", false],
	])("lets clicking a nested extension search field take focus from the shortcuts of %s", async (_where, overlay) => {
		await using ui = await nativeShell(mode.shell);
		const query = signal("");
		const shortcut = vi.fn();
		await openCustom(
			() =>
				jsx("col", {
					onKey: (key: KeyEvent) => {
						if (key.text !== "A" || mode.shell.focused()?.kind === "input") return false;
						shortcut();
						return true;
					},
					children: jsx("row", {
						children: jsx("input", {
							key: "search",
							text: query,
							onEdit: ({ from, to, text }: TextEdit) =>
								query.update(value => value.slice(0, from) + text + value.slice(to)),
						}),
					}),
				}),
			false,
			overlay,
		);

		const field = ui.node("input", "search");
		const initialFocus = ui.surface().focus;
		ui.type("A");
		// Tern only emits a focus event on a pointer click if its focused node changes.
		if (initialFocus !== field.id) ui.send({ ev: "focus", sf: ui.sf, id: field.id });
		ui.type("ADR-0001");

		expect(ui.node("input", "search").p.text).toBe("ADR-0001");
		expect(shortcut).toHaveBeenCalledTimes(1);
		expect(initialFocus).toBeNull();
		expect(ui.surface().focus).toBe(field.id);
	});

	it("opens a fullscreen extension overlay as a page of its own", async () => {
		await using ui = await nativeShell(mode.shell);
		let finish: (() => void) | undefined;
		const { shown } = await openCustom((_ui, _theme, _keybindings, done): ExtensionRows => {
			finish = () => done();
			return { render: () => ["Parity page"] };
		}, true);

		// The view is the page's `main`; no sheet wraps it.
		expect(ui.node("rows").parent).toBe("main");
		expect(() => ui.node("overlay")).toThrow();

		finish?.();
		await shown;
		expect(mode.shell.overlays.open()).toBe(false);
	});

	it("floats the interactive console at the pane's top and forwards keys to the program", async () => {
		await using ui = await nativeShell(mode.shell, { features: ["jobs"] });
		const input: string[] = [];
		const kill = vi.fn();
		const minimize = vi.fn();
		let finish: (() => void) | undefined;
		let shown: Promise<void> | undefined;
		const closed = await overDraft(ui, async () => {
			({ shown } = await openCustom((host, _theme, _keybindings, done) => {
				finish = () => done();
				const size = host.size();
				const model = new PtyConsoleModel("printf ready", PtyConsoleModel.gridFor(size.columns, size.rows), {
					onInput: data => void input.push(data),
					onKill: kill,
					onResize: () => {},
				});
				return sheetView(nativeRendering(), CONSOLE_SHEET, PtyConsole({ model, onMinimize: minimize }));
			}));
		});

		// Modal: nothing under the card may take the program's keys.
		expect(sheetOf(ui).props).toMatchObject({ role: "omp.overlay.console", anchor: "top", modal: true });
		// The card is as wide as the PTY grid, which leaves its margins free.
		const cols = Math.min(100, mode.shell.size().columns - 8);
		expect(ui.node("ansi").p).toMatchObject({ cols, min: { w: `${cols}ch` } });
		expect(ui.node("button", "kill").p).toMatchObject({ text: "Force kill", actions: { click: "kill" } });

		ui.type("y");
		ui.type(ESCAPE);
		expect(input).toEqual(["y", "\x1b"]);
		expect(mode.shell.overlays.open()).toBe(true);
		// The x is the minimize button: it neither ends the program nor asks to.
		expect(ui.node("button", "minimize").p.icon).toBe("x");
		ui.click("button", "minimize");
		expect(minimize).toHaveBeenCalledTimes(1);

		ui.click("button", "kill");
		expect(kill).not.toHaveBeenCalled();
		const question = () => JSON.stringify(ui.children(ui.node("row", "question"))[0]!.p.spans);
		expect(question()).toContain("keeps it running");
		ui.type("\x1b[C");
		expect(question()).toContain("keeps it running");
		ui.click("button", "kill-cancel");
		expect(() => ui.node("button", "kill-confirm")).toThrow();
		expect(kill).not.toHaveBeenCalled();
		ui.click("button", "kill");
		ui.click("button", "kill-confirm");
		expect(kill).toHaveBeenCalledTimes(1);
		expect(input).toEqual(["y", "\x1b"]);

		finish?.();
		await shown;
		closed();
	});

	it("offers no minimize where the host draws no job lines to come back from", async () => {
		await using ui = await nativeShell(mode.shell);
		const { shown } = await openCustom((_host, _theme, _keybindings, done) => {
			const model = new PtyConsoleModel(
				"vim",
				{ cols: 80, rows: 20 },
				{
					onInput: () => {},
					onKill: () => done(),
					onResize: () => {},
				},
			);
			return sheetView(nativeRendering(), CONSOLE_SHEET, PtyConsole({ model, onMinimize: () => {} }));
		});
		expect(() => ui.node("button", "minimize")).toThrow();
		ui.click("button", "kill");
		ui.click("button", "kill-confirm");
		await shown;
	});

	it("titles the autoresearch sheet by the experiment and closes it on q", async () => {
		await using ui = await nativeShell(mode.shell);
		const runtime: AutoresearchDashboardRuntime = {
			autoresearchMode: true,
			dashboardExpanded: false,
			state: { ...createExperimentState(), name: "Speed up the parser" },
			lastRunSummary: { runNumber: 1, passed: true, parsedPrimary: 120 },
			runningExperiment: { startedAt: Date.now(), command: "bun run bench" },
		};
		let shown: Promise<void> | undefined;
		const closed = await overDraft(ui, async () => {
			shown = createDashboardController().showOverlay(
				{
					hasUI: true,
					ui: { setWidget: () => {}, custom: (factory, options) => mode.showHookCustom(factory, options) },
				},
				runtime,
			);
			await Promise.resolve();
			await Promise.resolve();
		});

		expectLayout(
			ui,
			"autoresearch",
			"lg",
			"bottom",
			[{ t: "Speed up the parser" }, { s: "muted", t: " · Autoresearch" }],
			"omp.app.autoresearch",
		);

		ui.type("q");
		await shown;
		closed();
	});

	it("titles the annotation sheet by what is under review", async () => {
		await using ui = await nativeShell(mode.shell);
		const file: ReviewDiffFile = {
			path: "src/value.ts",
			oldPath: "src/value.ts",
			newPath: "src/value.ts",
			occurrence: 1,
			rawDiff: "diff --git a/src/value.ts b/src/value.ts\n@@ -1 +1 @@\n-a\n+b",
			rows: [
				{ kind: "hunk", raw: "@@ -1 +1 @@", hunkHeader: "@@ -1 +1 @@" },
				{ kind: "removed", raw: "-a", content: "a", oldLine: 1, hunkHeader: "@@ -1 +1 @@" },
				{ kind: "added", raw: "+b", content: "b", newLine: 1, hunkHeader: "@@ -1 +1 @@" },
			],
			linesAdded: 1,
			linesRemoved: 1,
			isBinary: false,
		};
		const results: unknown[] = [];
		let shown: Promise<void> | undefined;
		const closed = await overDraft(ui, async () => {
			({ shown } = await openCustom((host, _theme, _keybindings, done) => {
				const review = new AnnotationReviewModel(
					{ kind: "diff", files: [file], mode: "Uncommitted changes against `main`" },
					{
						onComplete: result => {
							results.push(result);
							done();
						},
					},
					{ theme: currentTheme, size: () => host.size() },
				);
				return sheetView(nativeRendering(), annotationReviewSheet(review), AnnotationReview({ model: review }));
			}, true));
		});

		expectLayout(ui, "codeReview", "full", "center", [
			{ t: "Code review" },
			{ s: "muted", t: "Uncommitted changes against " },
			{ s: "code", t: "main" },
		]);

		ui.type(ESCAPE);
		await shown;
		expect(results).toEqual([undefined]);
		closed();
	});

	it("names the git shortcuts sheet and closes it on q", async () => {
		await using ui = await nativeShell(mode.shell);
		const closed = await overDraft(ui, () => {
			const handle = mode.shell.overlays.show(
				() =>
					sheetView(
						true,
						gitHelpSheet(mode.shell.native(), () => mode.shell.size().columns),
						GitHelp({ onClose: () => handle.close() }),
					),
				{ focus: root => root.children()[0] ?? root },
			);
		});

		expectLayout(ui, "hotkeys", "full", "center", "Keyboard shortcuts", "omp.app.git.help");

		ui.type("q");
		closed();
	});
});
