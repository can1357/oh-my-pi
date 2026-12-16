import { beforeEach, describe, expect, it, vi } from "bun:test";
import type { ReviewDiffFile } from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/bundled/annotate/annotation-types";
import type { ExtensionRows } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/render-types";
import type { ExtensionCustomFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { resolveLocalUrlToPath } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { executeBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import type { SpotlightDetails, SpotlightOriginal } from "@oh-my-pi/pi-coding-agent/tools/details/spotlight";
import { createRoot, effect, type JSXNode, nativeRendering, signal } from "@oh-my-pi/pi-tui";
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
import type { TspNode } from "@oh-my-pi/pi-wire";
import { useModeHarness } from "../helpers/tcodingagen19";

const ESCAPE = "\x1b[27u";
const ENTER = "\r";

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

	async function openCustom(factory: ExtensionCustomFactory<void>, fullscreen = false) {
		const shown = harness.mode.showHookCustom<void>(factory, { overlay: true, fullscreen });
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

	it("mounts the interactive console as the full Console sheet and forwards keys to the program", async () => {
		await using ui = await nativeShell(mode.shell);
		const input: string[] = [];
		const kill = vi.fn();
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
				return sheetView(nativeRendering(), CONSOLE_SHEET, PtyConsole({ model }));
			}));
		});

		expectLayout(ui, "console", "full", "bottom", "Console");
		// The screen is fixed to the PTY grid, which leaves the sheet's padding free.
		expect(ui.node("ansi").p.cols).toBe(mode.shell.size().columns - 8);
		expect(ui.node("button", "kill").p).toMatchObject({ title: "Force kill  esc", actions: { click: "kill" } });

		ui.type("y");
		expect(input).toEqual(["y"]);
		ui.click("button", "kill");
		expect(kill).toHaveBeenCalledTimes(1);

		finish?.();
		await shown;
		closed();
	});

	it("takes input=<id> actions on the console node only while the program runs", async () => {
		await using ui = await nativeShell(mode.shell);
		const input: string[] = [];
		const open = async (ref: string) => {
			let finish: (() => void) | undefined;
			let shown: Promise<void> | undefined;
			let model: PtyConsoleModel | undefined;
			const closed = await overDraft(ui, async () => {
				({ shown } = await openCustom((host, _theme, _keybindings, done) => {
					finish = () => done();
					const size = host.size();
					model = new PtyConsoleModel("read x", PtyConsoleModel.gridFor(size.columns, size.rows), {
						onInput: data => void input.push(`${ref}:${data}`),
						onKill: () => {},
						onResize: () => {},
					});
					return sheetView(nativeRendering(), CONSOLE_SHEET, PtyConsole({ model, id: ref }));
				}));
			});
			// The console's body names its id in `ref`.
			const find = (node: TspNode): string | undefined =>
				node.k === "col" && node.p?.ref === ref ? node.id : node.c?.map(find).find(found => found !== undefined);
			const id = ui
				.surface()
				.layer.map(node => find(ui.tree(node.id)))
				.find(found => found !== undefined);
			if (id === undefined) throw new Error(`no console node with ref ${ref}`);
			if (model === undefined) throw new Error("the console sheet did not open");
			const close = async () => {
				finish?.();
				await shown;
				closed();
			};
			return { id, model, close };
		};
		const act = (id: string, name: string, value?: string) =>
			ui.send({ ev: "action", sf: ui.sf, id, act: name, ...(value === undefined ? {} : { value }) });

		const first = await open("console-7");
		act(first.id, "input=console-7", "overwrite\r");
		expect(input).toEqual(["console-7:overwrite\r"]);
		// Another console's id, an empty value or a missing one sends nothing.
		act(first.id, "input=console-8", "no\r");
		act(first.id, "input=console-7", "");
		act(first.id, "input=console-7");
		expect(input).toEqual(["console-7:overwrite\r"]);
		// A finished program takes no input.
		first.model.complete({ exitCode: 0, cancelled: false, timedOut: false });
		act(first.id, "input=console-7", "late\r");
		expect(input).toEqual(["console-7:overwrite\r"]);
		await first.close();

		// A late action for the closed console reaches neither the next console
		// (whose body may take the same node id) nor the composer.
		const second = await open("console-8");
		act(first.id, "input=console-7", "stale\r");
		act(second.id, "input=console-7", "stale\r");
		expect(input).toEqual(["console-7:overwrite\r"]);
		act(second.id, "input=console-8", "y\r");
		expect(input).toEqual(["console-7:overwrite\r", "console-8:y\r"]);
		await second.close();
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
