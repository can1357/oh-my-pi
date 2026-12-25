import { afterEach, describe, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentViewSession } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { RemoteAgentSession } from "@oh-my-pi/pi-coding-agent/thread/remote-agent-session";
import { RpcClosedError } from "@oh-my-pi/pi-coding-agent/thread/rpc";
import type { SpotlightDetails } from "@oh-my-pi/pi-coding-agent/tools/details/spotlight";
import type { TspEvent, TspPickerProps } from "@oh-my-pi/pi-wire";
import { assistantMessage, createAssistantMessage } from "../helpers/agent-session-setup";
import { setSymbolPreset, setTerminalSymbolPreset } from "../../src/ui/theme/service";
import { type NativeNode, type NativeSurface, nativeShell } from "../helpers/native-shell";
import { useModeHarness } from "../helpers/tcodingagen19";

/** What these tests use of a `nativeShell`. */
interface NativeUi {
	readonly sf: string;
	surface(): NativeSurface;
	node(kind: string, key?: string): NativeNode;
	send(event: TspEvent): void;
	type(data: string): void;
}

/** Wait until `done` holds (the originals' lookups and the sheets open after file reads). */
async function until(done: () => boolean): Promise<void> {
	for (const end = Date.now() + 10_000; !done(); await Bun.sleep(5))
		if (Date.now() > end) throw new Error(`never: ${done}`);
}

/** The chooser and the comparison a click on a work run's Spotlight total opens. */
describe("Spotlight results of a work run", () => {
	const harness = useModeHarness({ setToolUIContext: () => {}, terminal: { columns: 120, rows: 32 } });

	/** A trace saving `saved` tokens; `original` keeps its text in the session, else names a spill that is gone. */
	async function shaped(
		saved: number,
		original: string | null,
		extra: Partial<SpotlightDetails> = {},
		sessionManager: SessionManager = harness.session.sessionManager,
	) {
		const id = original === null ? "999" : await sessionManager.saveArtifact(original);
		const spotlight: SpotlightDetails = {
			tool: "bash",
			steps: ["window"],
			inChars: original?.length ?? 4_000,
			outChars: 400,
			inTokens: 1_000,
			outTokens: 1_000 - saved,
			savedTokens: saved,
			original: { url: `local://${id}.log`, lines: 2, start: 1, heat: "19", kept: [[1, 1]] },
			...extra,
		};
		return spotlight;
	}

	function call(
		name: string,
		id: string,
		args: Record<string, unknown>,
		spotlight: SpotlightDetails | undefined,
	): void {
		const card = harness.mode.presentToolCall({ name, args, tool: undefined, id, cwd: "/" });
		card.updateResult(
			{ content: [{ type: "text", text: `${id} reduced` }], details: spotlight ? { spotlight } : {} },
			false,
			id,
		);
		card.seal();
	}

	function reads(items: readonly (readonly [id: string, path: string, spotlight: SpotlightDetails])[]): void {
		const group = harness.mode.presentReadGroup();
		for (const [id, path] of items) group.updateArgs({ path }, id);
		for (const [id, , spotlight] of items)
			group.updateResult({ content: [{ type: "text", text: `${id} reduced` }], details: { spotlight } }, false, id);
		group.seal();
	}

	/** The run's notes as Tern holds them. */
	function notes(ui: NativeUi) {
		return ui.surface().main.filter(node => node.p.role === "omp.tool.spotlight");
	}

	/** Click the total of the run of `run`: Tern names its notes from the first one that takes the click. */
	function clickTotal(ui: NativeUi, run = notes(ui)): void {
		const act = (node: (typeof run)[number]) => (node.p.actions as { run?: string } | undefined)?.run;
		const from = run.find(node => act(node) !== undefined);
		if (!from) throw new Error("no note takes a click for its run");
		ui.send({
			ev: "action",
			sf: ui.sf,
			id: from.id,
			act: act(from)!,
			value: JSON.stringify(run.map(node => node.p.key)),
		});
	}

	const overlays = (ui: NativeUi) => ui.surface().layer.map(node => node.p.role ?? node.k);
	const shows = (ui: NativeUi, overlay: string) => until(() => overlays(ui).includes(overlay));
	const picker = (ui: NativeUi) => ui.node("picker").p as unknown as TspPickerProps;
	const rows = (ui: NativeUi) => (picker(ui).items ?? []).map(item => [item.label, item.detail]);

	/** Open the chooser's row `label`. */
	const pick = (ui: NativeUi, label: string) => {
		const item = picker(ui).items?.find(row => row.label === label)?.id;
		if (item === undefined) throw new Error(`no row ${label}`);
		ui.send({ ev: "activate", sf: ui.sf, id: ui.node("picker").id, item });
	};
	const selectedLabel = (ui: NativeUi) => picker(ui).items?.find(row => row.id === picker(ui).selected)?.label;

	/** Show a session that stores its spills in `sessionManager` instead of the main one. */
	function viewAnother(sessionManager: SessionManager): void {
		const viewed = new Proxy(harness.session, {
			get: (target, name) => {
				if (name === "sessionManager") return sessionManager;
				const value: unknown = Reflect.get(target, name, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		vi.spyOn(harness.mode, "viewSession", "get").mockReturnValue(viewed);
	}

	/** A saved session with one answered turn. */
	async function savedSession(name: string): Promise<SessionManager> {
		const sessionManager = SessionManager.create(harness.dir, `${harness.dir}/${name}`);
		sessionManager.appendMessage({ role: "user", content: name, timestamp: 1 });
		sessionManager.appendMessage(assistantMessage(`${name} answered`));
		await sessionManager.ensureOnDisk();
		return sessionManager;
	}

	/** Hold the next transcript rebuild before it starts: `reached` once it is asked for, `release` lets it run. */
	function holdRebuild() {
		const { mode } = harness;
		const reached = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const render = mode.renderInitialMessages.bind(mode);
		vi.spyOn(mode, "renderInitialMessages").mockImplementationOnce(async options => {
			reached.resolve();
			await gate.promise;
			await render(options);
		});
		return { reached: reached.promise, release: gate.resolve };
	}

	/** A spill lookup of a session whose worker is gone. */
	const dropped = async (): Promise<never> => {
		throw new RpcClosedError("worker link closed");
	};

	it("lists every tool's results in order under totals that add up, and returns to the one viewed", async () => {
		const { mode } = harness;
		call("bash", "c1", { command: "make test" }, await shaped(400, "one\ntwo"));
		reads([
			["r1", "src/a.ts:1-5;src/b.ts:1-5", await shaped(65, "a\nb", { tool: "read" })],
			["r2", "src/c.ts", await shaped(90, "c\nd", { tool: "read" })],
		]);
		call("grep", "c2", { pattern: "retry", path: "src" }, await shaped(-30, "x\ny", { tool: "grep" }));
		call("bash", "c3", { command: "ls" }, undefined);
		call("bash", "c4", { command: "make lint" }, await shaped(200, null));
		const held = await shaped(300, "p\nq");
		const wouldBe = await harness.session.sessionManager.saveArtifact("p");
		call(
			"bash",
			"c5",
			{ command: "make doc" },
			{
				...held,
				holdout: true,
				outChars: 1,
				original: { ...held.original!, shapedUrl: `local://${wouldBe}.log` },
			},
		);
		await using ui = await nativeShell(mode.shell);

		clickTotal(ui);
		await shows(ui, "picker");
		expect(rows(ui)).toEqual([
			["bash · make test", "saved 400 toks"],
			["src/a.ts:1-5;src/b.ts:1-5", "saved 65 toks"],
			["src/c.ts", "saved 90 toks"],
			["grep · retry · src", "reshaped, +30 toks"],
			["bash · make doc", "held out · would save 300 toks"],
		]);
		expect(picker(ui).subtitle).toBe(
			"saved 725 toks in all · 1 held back, would save 300 toks · 1 not listed, original gone (saved 200 toks)",
		);

		pick(ui, "src/c.ts");
		await shows(ui, "omp.overlay.spotlight");
		expect(overlays(ui)).toHaveLength(1);
		ui.type("\x1b");
		await shows(ui, "picker");
		expect(selectedLabel(ui)).toBe("src/c.ts");
		expect(rows(ui)).toHaveLength(5);
		ui.type("\x1b");
		await until(() => overlays(ui).length === 0);
	});

	it("names each note with its exact count, which Tern adds up", async () => {
		call("bash", "c1", { command: "make" }, await shaped(1_549, null));
		reads([
			["r1", "a.ts", await shaped(1_000, null)],
			["r2", "b.ts", await shaped(-2_234, null)],
		]);
		await using ui = await nativeShell(harness.mode.shell);
		expect(notes(ui).map(note => note.p.aria)).toEqual([
			"spotlight: saved 1,549 toks",
			"spotlight: reshaped, +1,234 toks",
		]);
	});

	it("opens the only result with an original at once", async () => {
		call("bash", "c1", { command: "make" }, await shaped(200, null));
		call("grep", "c2", { pattern: "x" }, await shaped(100, "one\ntwo", { tool: "grep" }));
		await using ui = await nativeShell(harness.mode.shell);
		clickTotal(ui);
		await shows(ui, "omp.overlay.spotlight");
		expect(overlays(ui)).toEqual(["omp.overlay.spotlight"]);
	});

	it("takes no click for the run when no original is left", async () => {
		call("bash", "c1", { command: "make" }, await shaped(200, null));
		const { original: _, ...bare } = await shaped(100, null);
		call("bash", "c2", { command: "ls" }, { ...bare, holdout: true });
		await using ui = await nativeShell(harness.mode.shell);
		expect(notes(ui)).toHaveLength(2);
		const offers = (note: { readonly p: Record<string, unknown> }) => "run" in ((note.p.actions as object) ?? {});
		await until(() => !notes(ui).some(offers));
	});

	it("keeps to the run clicked when another turn's call has the same id", async () => {
		call("bash", "c1", { command: "old" }, await shaped(500, "old\nrun"));
		call("bash", "c1", { command: "new" }, await shaped(100, "one\ntwo"));
		call("bash", "c2", { command: "next" }, await shaped(50, "three\nfour"));
		await using ui = await nativeShell(harness.mode.shell);
		clickTotal(ui, notes(ui).slice(1));
		await shows(ui, "picker");
		expect(rows(ui).map(([label]) => label)).toEqual(["bash · new", "bash · next"]);
	});

	it("lists and opens each of several results that share a call id in one run", async () => {
		for (const name of ["first", "second", "third"])
			call("bash", "c1", { command: name }, await shaped(100, `${name} original\nrest`));
		await using ui = await nativeShell(harness.mode.shell);
		clickTotal(ui);
		await shows(ui, "picker");
		expect(rows(ui).map(([label]) => label)).toEqual(["bash · first", "bash · second", "bash · third"]);
		for (const name of ["second", "third", "first"]) {
			pick(ui, `bash · ${name}`);
			await shows(ui, "omp.overlay.spotlight");
			expect(JSON.stringify(ui.node("code").p)).toContain(`${name} original`);
			ui.type("\x1b");
			await shows(ui, "picker");
			expect(selectedLabel(ui)).toBe(`bash · ${name}`);
		}
	});

	it("names a file with control characters or a long path on one short line", async () => {
		reads([
			["r1", "src/a\tb\nc.ts", await shaped(65, "a\nb", { tool: "read" })],
			["r2", `src/${"long/".repeat(80)}d.ts`, await shaped(90, "c\nd", { tool: "read" })],
		]);
		await using ui = await nativeShell(harness.mode.shell);
		clickTotal(ui);
		await shows(ui, "picker");
		const labels = rows(ui).map(([label]) => String(label));
		expect(labels).toHaveLength(2);
		for (const label of labels) {
			expect(label).not.toMatch(/[\t\r\n]/);
			expect(label.length).toBeLessThanOrEqual(120);
		}
	});

	it("closes the chooser when another agent comes into view, even after a repeated click", async () => {
		const { mode, dir } = harness;
		call("bash", "c1", { command: "one" }, await shaped(100, "main one\nrest"));
		call("bash", "c2", { command: "two" }, await shaped(50, "main two\nrest"));
		await using ui = await nativeShell(mode.shell);
		clickTotal(ui);
		await shows(ui, "picker");
		// The second click finds the composer's place taken once its lookups are done.
		const asked = vi.spyOn(mode, "editorAreaDialogOpen");
		clickTotal(ui);
		await until(() => asked.mock.calls.length > 0);
		expect(overlays(ui)).toEqual(["picker"]);
		viewAnother(SessionManager.create(dir, `${dir}/agent`));
		mode.clearTransientSessionUi({ viewOnly: true });
		await until(() => overlays(ui).length === 0);
	});

	describe("in a started session", () => {
		// A natively started frame switches the process to the nerd symbols.
		afterEach(async () => {
			await setTerminalSymbolPreset(undefined);
			await setSymbolPreset(undefined);
		});

		/** Start the session natively with one answered turn, and open the chooser over its run's two results. */
		async function openChooser() {
			const { mode, session, term } = harness;
			const { sessionManager } = session;
			sessionManager.appendMessage({ role: "user", content: "run both", timestamp: 1 });
			sessionManager.appendMessage(createAssistantMessage("both ran"));
			await sessionManager.ensureOnDisk();
			const start = term.frame.start.bind(term.frame);
			const ui = await nativeShell(mode.shell, {
				start: async driver => {
					vi.spyOn(term.frame, "start").mockImplementation(options => start({ ...options, driver, native: true }));
					await mode.init({ suppressWelcomeIntro: true });
				},
			});
			await mode.renderInitialMessages();
			call("bash", "c1", { command: "one" }, await shaped(100, "main one\nrest"));
			call("bash", "c2", { command: "two" }, await shaped(50, "main two\nrest"));
			clickTotal(ui);
			await shows(ui, "picker");
			return ui;
		}

		it.each([
			{
				change: "Fork from here",
				run: async (ui: NativeUi) => {
					const prompt = ui.surface().main.find(node => node.p.role === "omp.user");
					if (!prompt) throw new Error("no prompt to fork from");
					ui.send({ ev: "action", sf: ui.sf, id: prompt.id, act: "fork-turn" });
				},
			},
			{
				change: "Branch into chat",
				run: async () => {
					const { sessionManager } = harness.session;
					const answer = createAssistantMessage("because");
					const leaf = sessionManager.getLeafId()!;
					await harness.mode.handleBtwBranch("why?", answer, leaf, sessionManager.getSessionId());
				},
			},
			{ change: "a whole-session fork", run: async () => void (await harness.session.fork()) },
			{
				change: "a move off a session file replaced on disk",
				run: async () => {
					const { sessionManager } = harness.session;
					await Bun.write(sessionManager.getSessionFile()!, "not this session\n");
					await sessionManager.rewriteEntries();
				},
			},
		])("closes the chooser on $change and hands the keys back to the composer", async ({ run }) => {
			await using ui = await openChooser();
			const { sessionManager } = harness.session;
			const before = sessionManager.getSessionId();
			await run(ui);
			await until(() => sessionManager.getSessionId() !== before);
			await until(() => overlays(ui).length === 0);
			ui.type("next");
			expect(ui.node("editor").p.text).toBe("next");
		});

		it("closes the chooser when the viewed subagent's session moves off its replaced file", async () => {
			await using ui = await openChooser();
			ui.type("\x1b");
			await until(() => overlays(ui).length === 0);
			const agent = await savedSession("agent");
			viewAnother(agent);
			call("bash", "a1", { command: "a one" }, await shaped(100, "agent one\nrest", {}, agent));
			call("bash", "a2", { command: "a two" }, await shaped(50, "agent two\nrest", {}, agent));
			clickTotal(ui, notes(ui).slice(2));
			await shows(ui, "picker");
			const before = agent.getSessionId();
			await Bun.write(agent.getSessionFile()!, "not this session\n");
			await agent.rewriteEntries();
			expect(agent.getSessionId()).not.toBe(before);
			expect(overlays(ui)).toEqual([]);
			// The move took the originals along: the total opens them under the new id.
			clickTotal(ui, notes(ui).slice(2));
			await shows(ui, "picker");
			pick(ui, "bash · a two");
			await shows(ui, "omp.overlay.spotlight");
			expect(JSON.stringify(ui.node("code").p)).toContain("agent two");
			await agent.close();
		});

		it("closes the chooser when the viewed worker-homed session gets a new id", async () => {
			await using ui = await openChooser();
			ui.type("\x1b");
			await until(() => overlays(ui).length === 0);
			const remote = new RemoteAgentSession({
				key: "w1:1",
				home: "w1",
				agentId: "W1",
				host: { remote: { call: async () => "/still/there" } } as never,
				state: { sessionId: "first", pendingToolCalls: [] } as never,
				messages: [],
			});
			vi.spyOn(harness.mode, "viewSession", "get").mockReturnValue(remote as AgentViewSession);
			call("bash", "a1", { command: "a one" }, await shaped(100, null));
			call("bash", "a2", { command: "a two" }, await shaped(50, null));
			clickTotal(ui, notes(ui).slice(2));
			await shows(ui, "picker");
			remote.applyPatch({ cwd: "/elsewhere" });
			expect(overlays(ui)).toEqual(["picker"]);
			remote.applyPatch({ sessionId: "second" });
			expect(overlays(ui)).toEqual([]);
		});

		it("opens the run still shown after a fork, whose originals went along", async () => {
			await using ui = await openChooser();
			await harness.session.fork();
			await until(() => overlays(ui).length === 0);
			clickTotal(ui);
			await shows(ui, "picker");
			pick(ui, "bash · two");
			await shows(ui, "omp.overlay.spotlight");
			expect(JSON.stringify(ui.node("code").p)).toContain("main two");
		});

		it("opens nothing from the old transcript while a resumed session's is built", async () => {
			const { mode, session, authStorage } = harness;
			authStorage.keys.setRuntime("anthropic", "test-key");
			await using ui = await openChooser();
			// The saved session has spills of the same names.
			const saved = await savedSession("saved");
			await saved.saveArtifact("saved one\nrest");
			await saved.saveArtifact("saved two\nrest");
			const file = saved.getSessionFile()!;
			await saved.close();
			const rebuild = holdRebuild();
			const resumed = mode.handleResumeSession(file);
			await rebuild.reached;
			expect(session.sessionManager.getSessionFile()).toBe(file);
			expect(notes(ui)).toHaveLength(2);
			clickTotal(ui);
			// Long enough for the originals' lookups, after which the chooser would open.
			await Bun.sleep(100);
			expect(overlays(ui)).toEqual([]);
			rebuild.release();
			await resumed;
			expect(notes(ui)).toHaveLength(0);
			expect(overlays(ui)).toEqual([]);

			call("bash", "c1", { command: "three" }, await shaped(100, "saved three\nrest"));
			clickTotal(ui);
			await shows(ui, "omp.overlay.spotlight");
			expect(JSON.stringify(ui.node("code").p)).toContain("saved three");
		});

		it("opens nothing from the main transcript while a focused agent's is built, and again once back", async () => {
			const { mode, session, modelRegistry, model } = harness;
			await using ui = await openChooser();
			const sessionManager = await savedSession("agent");
			// As a subagent's does, it stores its spills beside its parent's.
			sessionManager.adoptArtifactManager(session.sessionManager.getArtifactManager());
			const agent = new AgentSession({
				agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
				sessionManager,
				settings: Settings.isolated(),
				modelRegistry,
			});
			const registry = AgentRegistry.global();
			registry.register({ id: "Viewed", displayName: "Viewed", kind: "sub", session: agent, status: "running" });
			const rebuild = holdRebuild();
			try {
				const focused = mode.focusAgentSession("Viewed");
				await rebuild.reached;
				expect(mode.viewSession).toBe(agent);
				clickTotal(ui);
				await Bun.sleep(100);
				expect(overlays(ui)).toEqual([]);
				rebuild.release();
				await focused;
				expect(overlays(ui)).toEqual([]);

				await mode.unfocusSession();
				call("bash", "c3", { command: "three" }, await shaped(50, "main three\nrest"));
				clickTotal(ui);
				await shows(ui, "picker");
			} finally {
				rebuild.release();
				await mode.unfocusSession();
				registry.unregister("Viewed");
				await agent.dispose();
			}
		});

		it("keeps the chooser through a rebuild of the same session's transcript", async () => {
			const { mode } = harness;
			await using ui = await openChooser();
			mode.rebuildChatFromMessages();
			await mode.renderInitialMessages({ clearTerminalHistory: true });
			expect(overlays(ui)).toEqual(["picker"]);
			pick(ui, "bash · two");
			await shows(ui, "omp.overlay.spotlight");
			expect(JSON.stringify(ui.node("code").p)).toContain("main two");
		});
	});

	/** Click the notice `note` itself. */
	function clickNote(ui: NativeUi, note: ReturnType<typeof notes>[number]): void {
		const act = (note.p.actions as { click?: string } | undefined)?.click;
		if (act === undefined) throw new Error("the note takes no click");
		ui.send({ ev: "action", sf: ui.sf, id: note.id, act });
	}

	it("says that a branched run's originals are gone once the branch saved its own, also when resumed", async () => {
		const { mode, session, authStorage } = harness;
		authStorage.keys.setRuntime("anthropic", "test-key");
		const { sessionManager } = session;
		const record = (id: string, spotlight: SpotlightDetails) => {
			sessionManager.appendMessage(
				assistantMessage([{ type: "toolCall", id, name: "bash", arguments: { command: id } }], {
					stopReason: "toolUse",
				}),
			);
			sessionManager.appendMessage({
				role: "toolResult",
				toolCallId: id,
				toolName: "bash",
				content: [{ type: "text", text: `${id} reduced` }],
				details: { spotlight },
				isError: false,
				timestamp: 1,
			});
		};
		sessionManager.appendMessage({ role: "user", content: "run both", timestamp: 1 });
		record("k1", await shaped(100, "kept one\nrest"));
		record("k2", await shaped(50, "kept two\nrest"));
		sessionManager.appendMessage(assistantMessage("both ran"));
		await sessionManager.ensureOnDisk();
		await using ui = await nativeShell(mode.shell);
		const answer = assistantMessage("because");
		await mode.handleBtwBranch("why?", answer, sessionManager.getLeafId()!, sessionManager.getSessionId());
		// Texts of the same size, which only their names tell apart.
		record("n1", await shaped(100, "newer 11\nrest"));
		record("n2", await shaped(50, "newer 22\nrest"));
		sessionManager.appendMessage(assistantMessage("two more ran"));
		await sessionManager.flush();
		const branched = sessionManager.getSessionFile()!;

		const check = async () => {
			expect(notes(ui)).toHaveLength(4);
			const takesRun = (note: ReturnType<typeof notes>[number]) =>
				"run" in ((note.p.actions as object | undefined) ?? {});
			await until(() => !notes(ui).slice(0, 2).some(takesRun));
			const warned = vi.spyOn(mode, "showWarning");
			clickNote(ui, notes(ui)[0]);
			await until(() => warned.mock.calls.length > 0);
			expect(warned.mock.calls).toEqual([["The original of this result is gone (local://0.log)."]]);
			expect(overlays(ui)).toEqual([]);
			warned.mockRestore();
			clickTotal(ui, notes(ui).slice(2));
			await shows(ui, "picker");
			pick(ui, "bash · n1");
			await shows(ui, "omp.overlay.spotlight");
			expect(JSON.stringify(ui.node("code").p)).toContain("newer 11");
			ui.type("\x1b");
			await shows(ui, "picker");
			ui.type("\x1b");
			await until(() => overlays(ui).length === 0);
		};
		await mode.renderInitialMessages({ clearTerminalHistory: true });
		await check();
		await session.newSession();
		await mode.handleResumeSession(branched);
		expect(sessionManager.getSessionFile()).toBe(branched);
		await check();
	});

	it("does not show another result's text left under the name by an older branch", async () => {
		const { mode, session } = harness;
		const { sessionManager } = session;
		const held = await shaped(100, "held one\nrest");
		const wouldBe = await sessionManager.saveArtifact("not the cut");
		call("bash", "c1", { command: "one" }, await shaped(100, "kept one\nrest"));
		call("read", "c2", { path: "a.ts" }, await shaped(100, "kept two\nrest", { tool: "read" }));
		call(
			"bash",
			"c3",
			{ command: "three" },
			{ ...held, holdout: true, original: { ...held.original!, shapedUrl: `local://${wouldBe}.log` } },
		);
		await Bun.write((await sessionManager.getArtifactPath("2"))!, "a longer text\nof another result");
		await Bun.write((await sessionManager.getArtifactPath("3"))!, "another\nresult\nof three lines");
		await using ui = await nativeShell(mode.shell);
		const warned = vi.spyOn(mode, "showWarning");
		for (const [i, warning] of [
			"The original of this result is gone (local://2.log).",
			"The original of this result is gone (local://3.log).",
			"The would-be text of this held-out result is gone (local://1.log).",
		].entries()) {
			clickNote(ui, notes(ui)[i]);
			await until(() => warned.mock.calls.length > i);
			expect(warned.mock.calls[i]).toEqual([warning]);
		}
		expect(overlays(ui)).toEqual([]);
	});

	it("opens a worker-homed agent's own original and not another text under its name", async () => {
		const { mode, dir } = harness;
		await Bun.write(`${dir}/own.log`, "agent one\nrest");
		await Bun.write(`${dir}/other.log`, "a longer text\nof another result");
		const remote = new RemoteAgentSession({
			key: "w1:1",
			home: "w1",
			agentId: "W1",
			host: {
				remote: {
					call: async (...args: unknown[]) =>
						`${dir}/${JSON.stringify(args).includes('"7"') ? "own" : "other"}.log`,
				},
			} as never,
			state: { sessionId: "first", pendingToolCalls: [] } as never,
			messages: [],
		});
		vi.spyOn(mode, "viewSession", "get").mockReturnValue(remote as AgentViewSession);
		const trace = await shaped(100, null, { inChars: "agent one\nrest".length });
		const named = (id: number) => ({ ...trace, original: { ...trace.original!, url: `local://${id}.log` } });
		call("bash", "a1", { command: "a one" }, named(7));
		call("bash", "a2", { command: "a two" }, named(8));
		await using ui = await nativeShell(mode.shell);
		const warned = vi.spyOn(mode, "showWarning");
		clickNote(ui, notes(ui)[1]);
		await until(() => warned.mock.calls.length > 0);
		expect(warned.mock.calls).toEqual([["The original of this result is gone (local://8.log)."]]);
		expect(overlays(ui)).toEqual([]);
		clickNote(ui, notes(ui)[0]);
		await shows(ui, "omp.overlay.spotlight");
		expect(JSON.stringify(ui.node("code").p)).toContain("agent one");
	});

	it("opens no original read for a session that has left the view", async () => {
		const { mode, session, dir } = harness;
		const other = SessionManager.create(dir, `${dir}/agent`);
		// Both sessions have a spill of the same name.
		const trace = await shaped(100, "main original\nrest");
		await other.saveArtifact("other original\nrest");
		call("bash", "c1", { command: "one" }, trace);
		await using ui = await nativeShell(mode.shell);
		const lookup = session.sessionManager.getArtifactPath.bind(session.sessionManager);
		const link = Promise.withResolvers<void>();
		const held = vi.spyOn(session.sessionManager, "getArtifactPath");
		held.mockImplementationOnce(lookup).mockImplementationOnce(async id => {
			await link.promise;
			return lookup(id);
		});
		clickTotal(ui);
		await until(() => held.mock.calls.length === 2);
		viewAnother(other);
		link.resolve();
		await Bun.sleep(100);
		expect(overlays(ui)).toEqual([]);
	});

	it("reads the originals of the subagent in view", async () => {
		const { mode, dir } = harness;
		const sessionManager = SessionManager.create(dir, `${dir}/agent`);
		viewAnother(sessionManager);
		const trace = await shaped(100, null);
		const own = async (text: string): Promise<SpotlightDetails> => ({
			...trace,
			original: { ...trace.original!, url: `local://${await sessionManager.saveArtifact(text)}.log` },
		});
		call("bash", "c1", { command: "one" }, await own("one\ntwo"));
		call("bash", "c2", { command: "two" }, await own("three\nfour"));
		await using ui = await nativeShell(mode.shell);
		clickTotal(ui);
		await shows(ui, "picker");
		expect(rows(ui).map(([label]) => label)).toEqual(["bash · one", "bash · two"]);
	});

	it("warns when the viewed session's connection drops during the lookup", async () => {
		const { mode, session } = harness;
		call("bash", "c1", { command: "one" }, await shaped(100, "one\ntwo"));
		call("bash", "c2", { command: "two" }, await shaped(50, "three\nfour"));
		await using ui = await nativeShell(mode.shell);
		const warned = vi.spyOn(mode, "showWarning");
		vi.spyOn(session.sessionManager, "getArtifactPath").mockImplementation(dropped);
		clickTotal(ui);
		await until(() => warned.mock.calls.length > 0);
		expect(warned.mock.calls).toEqual([["The originals of this run's results cannot be read: worker link closed"]]);
		expect(overlays(ui)).toEqual([]);
	});

	it("stays quiet when the connection drops after the view moved on", async () => {
		const { mode, session } = harness;
		call("bash", "c1", { command: "one" }, await shaped(100, "one\ntwo"));
		call("bash", "c2", { command: "two" }, await shaped(50, "three\nfour"));
		await using ui = await nativeShell(mode.shell);
		const warned = vi.spyOn(mode, "showWarning");
		const link = Promise.withResolvers<string | null>();
		const lookup = vi.spyOn(session.sessionManager, "getArtifactPath").mockImplementation(() => link.promise);
		clickTotal(ui);
		await until(() => lookup.mock.calls.length > 0);
		viewAnother(session.sessionManager);
		link.reject(new RpcClosedError("worker link closed"));
		// One event-loop turn: a rejection nothing handles surfaces in it and fails the test.
		const turn = Promise.withResolvers<void>();
		setImmediate(turn.resolve);
		await turn.promise;
		expect(warned).not.toHaveBeenCalled();
		expect(overlays(ui)).toEqual([]);
	});

	it("warns when the connection drops before the only result opens", async () => {
		const { mode, session } = harness;
		call("bash", "c1", { command: "one" }, await shaped(100, "one\ntwo"));
		await using ui = await nativeShell(mode.shell);
		const warned = vi.spyOn(mode, "showWarning");
		vi.spyOn(session.sessionManager, "getArtifactPath")
			.mockImplementation(dropped)
			.mockImplementationOnce(async () => "/still/there");
		clickTotal(ui);
		await until(() => warned.mock.calls.length > 0);
		expect(warned.mock.calls).toEqual([["The original of this result cannot be read: worker link closed"]]);
		expect(overlays(ui)).toEqual([]);
	});

	it("warns and returns to the list when the connection drops before the chosen result opens", async () => {
		const { mode, session } = harness;
		call("bash", "c1", { command: "one" }, await shaped(100, "one\ntwo"));
		call("bash", "c2", { command: "two" }, await shaped(50, "three\nfour"));
		await using ui = await nativeShell(mode.shell);
		clickTotal(ui);
		await shows(ui, "picker");
		const warned = vi.spyOn(mode, "showWarning");
		vi.spyOn(session.sessionManager, "getArtifactPath").mockImplementation(dropped);
		pick(ui, "bash · two");
		await until(() => warned.mock.calls.length > 0);
		expect(warned.mock.calls).toEqual([["The original of this result cannot be read: worker link closed"]]);
		await shows(ui, "picker");
		expect(selectedLabel(ui)).toBe("bash · two");
	});

	it("leaves a question in the composer's place alone", async () => {
		const { mode } = harness;
		call("bash", "c1", { command: "one" }, await shaped(500, "one\ntwo"));
		call("bash", "c2", { command: "two" }, await shaped(50, "three\nfour"));
		await using ui = await nativeShell(mode.shell);
		const answer = mode.showHookSelector("Continue?", ["Yes", "No"]);
		clickTotal(ui);
		// Long enough for the originals' lookups, after which the chooser would open.
		await Bun.sleep(100);
		expect(() => ui.node("picker")).toThrow("No picker");
		ui.type("\r");
		expect(await answer).toBe("Yes");
	});
});
