import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionFactory, TurnCancelledEvent } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { existsSync } from "node:fs";

/** Real session, real InteractiveMode, real extension runner: only the model is a mock. */
describe("turn_cancelled reaches extensions when Esc cancels a pending submission", () => {
	let registry: ModelRegistry;
	const cleanups: Array<() => Promise<void> | void> = [];

	beforeAll(() => {
		initTheme();
		registry = new ModelRegistry(createInMemoryAuthStorage());
		registry.authStorage.keys.setRuntime("openai", "test-key");
	});
	beforeEach(() => {
		resetSettingsForTest();
		vi.spyOn(process.stdout, "write").mockReturnValue(true);
		vi.spyOn(process.stdin, "resume").mockReturnValue(process.stdin);
		vi.spyOn(process.stdin, "pause").mockReturnValue(process.stdin);
		vi.spyOn(process.stdin, "setEncoding").mockReturnValue(process.stdin);
		if (typeof process.stdin.setRawMode === "function") {
			vi.spyOn(process.stdin, "setRawMode").mockReturnValue(process.stdin);
		}
	});
	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
		vi.restoreAllMocks();
		resetSettingsForTest();
	});
	afterAll(() => registry.authStorage.close());

	async function tui(extension: ExtensionFactory) {
		const dir = TempDir.createSync("omp-turn-cancelled-");
		cleanups.push(() => dir.removeSync());
		await Settings.init({ inMemory: true, cwd: dir.path() });
		const { session } = await createAgentSession({
			cwd: dir.path(),
			agentDir: dir.path(),
			modelRegistry: registry,
			model: getBundledModel("openai", "gpt-4o-mini"),
			sessionManager: SessionManager.create(dir.path(), dir.path()),
			settings: Settings.isolated({ "compaction.enabled": false }),
			disableExtensionDiscovery: true,
			extensions: [extension],
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			rules: [],
			enableMCP: false,
			enableLsp: false,
			cacheWarming: "off",
			workspaceTree: { rootPath: dir.path(), rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
		});
		cleanups.push(() => session.dispose());
		session.agent.streamFn = createMockModel({ handler: () => ({ content: ["done"] }) }).stream;
		const mode = new InteractiveMode(session, "test");
		vi.spyOn(mode.statusLine, "watchBranch").mockImplementation(() => {});
		cleanups.push(() => mode.stop());
		await mode.init();
		return { session, mode };
	}

	it("the Esc key on a pending submission restores the composer, then delivers the event synchronously to the handler", async () => {
		const seen: Array<{ event: TurnCancelledEvent; composer: string }> = [];
		let composerNow: () => string = () => "";
		const { mode } = await tui(pi => {
			pi.on("turn_cancelled", event => {
				seen.push({ event, composer: composerNow() });
			});
		});
		composerNow = () => mode.editor.getExpandedText();

		mode.startPendingSubmission({ text: "ship the release" });
		expect(mode.editor.getExpandedText()).toBe("");
		expect(mode.loadingAnimation).toBeDefined();

		// The real key path: no agent_start was emitted, so no agent_end can follow.
		mode.editor.onEscape?.();
		// The handler ran before Esc returned its turn to the event loop.
		await Promise.resolve();

		expect(mode.editor.getExpandedText()).toBe("ship the release");
		expect(seen).toHaveLength(1);
		expect(seen[0]?.event).toEqual({ type: "turn_cancelled", reason: "escape", recoveredText: "ship the release" });
		// Emitted after restoration: the handler saw the recovered composer.
		expect(seen[0]?.composer).toBe("ship the release");
	});

	it("loop-mode Esc delivers the event with reason loop_escape and the recovered text", async () => {
		const events: TurnCancelledEvent[] = [];
		const { mode } = await tui(pi => {
			pi.on("turn_cancelled", event => {
				events.push(event);
			});
		});
		mode.loopModeEnabled = true;
		mode.startPendingSubmission({ text: "loop body" });
		mode.editor.onEscape?.();
		await Promise.resolve();
		expect(mode.loopModeEnabled).toBe(true);
		expect(mode.editor.getExpandedText()).toBe("loop body");
		expect(events).toEqual([{ type: "turn_cancelled", reason: "loop_escape", recoveredText: "loop body" }]);
	});

	it("keeps text typed after Enter in the payload and in the composer", async () => {
		const events: TurnCancelledEvent[] = [];
		const { mode } = await tui(pi => {
			pi.on("turn_cancelled", event => {
				events.push(event);
			});
		});
		mode.startPendingSubmission({ text: "first" });
		mode.editor.setText("later");
		expect(mode.cancelPendingSubmission()).toBe(true);
		await Promise.resolve();
		expect(mode.editor.getExpandedText()).toBe("first\nlater");
		expect(events.map(event => event.recoveredText)).toEqual(["first\nlater"]);
	});

	it("emits nothing when there is no pending submission to cancel", async () => {
		const events: TurnCancelledEvent[] = [];
		const { mode } = await tui(pi => {
			pi.on("turn_cancelled", event => {
				events.push(event);
			});
		});
		expect(mode.cancelPendingSubmission()).toBe(false);
		await Promise.resolve();
		expect(events).toEqual([]);
	});

	// The real auto-goal extension (a profile file, not part of this repo) inside the real TUI: Esc on a pending
	// submission must fence it from the event alone, with no agent_start/agent_end ever arriving.
	const autoGoalPath = `${process.env.HOME}/.omp/agent/extensions/auto-goal/index.ts`;
	it.skipIf(!existsSync(autoGoalPath))(
		"Esc on a pending submission restores the composer and synchronously fences the real auto-goal extension",
		async () => {
			const { default: autoGoal } = (await import(autoGoalPath)) as { default: (pi: unknown, options?: unknown) => void };
			const records: Array<Record<string, unknown>> = [];
			const { mode } = await tui(pi => {
				autoGoal(pi, { log: (record: Record<string, unknown>) => void records.push(record), env: { ...process.env, AUTOGOAL: "off" } });
			});
			mode.startPendingSubmission({ text: "finish the migration" });
			mode.editor.onEscape?.();
			await Promise.resolve();
			expect(mode.editor.getExpandedText()).toBe("finish the migration");
			const names = records.map(record => record.event);
			expect(names).toContain("turn_cancelled");
			expect(names).toContain("interrupted");
			expect(names.indexOf("turn_cancelled")).toBeLessThan(names.indexOf("interrupted"));
			expect(names).not.toContain("agent_end");
		},
	);
});
