import { describe, expect, it, vi } from "bun:test";
import { Effort } from "@oh-my-pi/pi-ai";
import * as autoThinkingClassifier from "@oh-my-pi/pi-coding-agent/auto-thinking/classifier";
import { applyModelPreset } from "@oh-my-pi/pi-coding-agent/config/model-presets";
import { cfgModelPresets } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import type { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { RpcModelPicker } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-model-picker";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { executeAcpBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/acp-builtins";
import type { SlashCommandRuntime } from "@oh-my-pi/pi-coding-agent/slash-commands/types";
import { AUTO_THINKING } from "@oh-my-pi/pi-coding-agent/thinking/levels";
import {
	bundled,
	type FallbackSetup,
	GPT4O,
	SONNET,
	sel,
	turn,
	useRetryFallbackHarness,
} from "./helpers/retry-fallback-harness";

/** Ladder ends at `high`. */
const HIGH_ONLY = "anthropic/claude-sonnet-4-6";
/** Ladder ends at `max`. */
const OPUS = "anthropic/claude-opus-5-6";
const GPT = "openai/gpt-5.5";
const OVERLOADED = { throw: "overloaded_error: provider returned error 503" };

describe("effort carried across model switches", () => {
	const h = useRetryFallbackHarness();

	it("asks a third model for the requested level after a model with a shorter ladder", async () => {
		const { session, agent } = h.fallback({ model: GPT, session: { thinkingLevel: Effort.XHigh } });

		await session.setModelTemporary(bundled(HIGH_ONLY));
		expect(agent.state.thinkingLevel).toBe(Effort.High);

		await session.setModelTemporary(bundled(OPUS));
		expect(agent.state.thinkingLevel).toBe(Effort.XHigh);
		expect(session.configuredThinkingLevel()).toBe(Effort.XHigh);
	});

	it("keeps the requested level through a model without reasoning", async () => {
		const { session, agent } = h.fallback({ model: OPUS, session: { thinkingLevel: Effort.Max } });

		await session.setModel(bundled(GPT4O));
		expect(agent.state.thinkingLevel).toBeUndefined();

		await session.setModel(bundled(OPUS));
		expect(agent.state.thinkingLevel).toBe(Effort.Max);
	});

	it("carries a level chosen on the shorter ladder instead of the older request", async () => {
		const { session, agent } = h.fallback({ model: OPUS, session: { thinkingLevel: Effort.Max } });

		await session.setModelTemporary(bundled(HIGH_ONLY));
		session.pickThinkingLevel(Effort.Low);
		await session.setModelTemporary(bundled(OPUS));

		expect(agent.state.thinkingLevel).toBe(Effort.Low);
	});

	for (const requested of [Effort.High, AUTO_THINKING] as const) {
		it(`returns to ${requested}, not the fallback's own level, when switching away from a retry fallback`, async () => {
			const { session, requested: calls } = h.fallback({
				chains: [`${GPT}:low`],
				session: { thinkingLevel: requested },
				respond: { [SONNET]: OVERLOADED },
			});
			await turn(session, "Fall back");
			expect(calls.at(-1)).toBe(GPT);
			expect(session.configuredThinkingLevel()).toBe(Effort.Low);

			await session.setModelTemporary(bundled(SONNET));

			expect(sel(session.model!)).toBe(SONNET);
			expect(session.configuredThinkingLevel()).toBe(requested);
		});
	}

	it.each([
		{ fallback: HIGH_ONLY, asked: Effort.Max, runs: Effort.High },
		{ fallback: GPT4O, asked: Effort.High, runs: undefined },
		// Choosing the level the fallback already runs at is still the user's choice.
		{ fallback: HIGH_ONLY, asked: Effort.Max, runs: Effort.High, chosen: Effort.High },
	])("returns to the primary from $fallback at $asked, or at the level chosen there ($chosen)", async row => {
		const { fallback, asked, runs, chosen } = row;
		const { session, requested: calls } = h.fallback({
			model: OPUS,
			chains: [fallback],
			session: { thinkingLevel: asked },
			respond: { [OPUS]: [{ throw: "rate limit exceeded retry-after-ms=200" }] },
		});
		let now = Date.now();
		vi.spyOn(Date, "now").mockImplementation(() => now);
		await turn(session, "Fall back");
		expect([calls.at(-1), session.configuredThinkingLevel()]).toEqual([fallback, runs]);
		if (chosen) session.pickThinkingLevel(chosen);

		now += 60_000;
		await turn(session, "Return");
		expect([calls.at(-1), session.configuredThinkingLevel()]).toEqual([OPUS, chosen ?? asked]);
	});

	it.each([
		{ start: SONNET, asked: Effort.High, through: GPT4O, runs: Effort.High },
		{ start: SONNET, asked: Effort.High, through: `${GPT}:low`, runs: Effort.High },
		{ start: SONNET, asked: AUTO_THINKING, through: `${GPT}:low`, runs: AUTO_THINKING },
		{ start: SONNET, asked: undefined, through: `${GPT}:low`, runs: undefined },
		{ start: HIGH_ONLY, asked: Effort.Max, through: undefined, runs: Effort.Max },
	])("falls back from $start at $asked through $through to a model run at $runs", async row => {
		const { start, asked, through, runs } = row;
		const { session, requested: calls } = h.fallback({
			model: start,
			chains: through ? [through, OPUS] : [OPUS],
			session: { thinkingLevel: asked },
			respond: { [start]: OVERLOADED, [GPT4O]: OVERLOADED, [GPT]: OVERLOADED },
		});
		await turn(session, "Fall back");

		expect([...new Set(calls)]).toEqual([start, ...(through ? [through.split(":")[0]] : []), OPUS]);
		expect(session.configuredThinkingLevel()).toBe(runs);
	});

	it.each([
		{ asked: Effort.Max, runs: Effort.Low },
		{ asked: AUTO_THINKING, runs: Effort.Low },
		// Below the fallback's floor: chillax never raises.
		{ asked: Effort.Minimal, runs: Effort.Minimal },
	])("switches at $runs after chillax on a retry fallback already at its floor, asked for $asked", async row => {
		const { asked, runs } = row;
		const { session, requested: calls } = h.fallback({
			chains: [`${OPUS}:low`],
			session: { thinkingLevel: asked },
			respond: { [SONNET]: OVERLOADED },
		});
		await turn(session, "Fall back");
		await turn(session, "chillax, wrap it up");
		expect([calls.at(-1), session.configuredThinkingLevel()]).toEqual([OPUS, Effort.Low]);

		await session.setModelTemporary(bundled("anthropic/claude-haiku-4-5"));

		expect(session.thinkingLevel).toBe(runs);
		expect(session.requestedThinkingLevel()).toBe(asked === AUTO_THINKING ? asked : runs);
	});

	interface LevelMove {
		name: string;
		/** The user names the level, so it runs at once; any other stays under chillax until the next task. */
		pick: boolean;
		run(session: AgentSession, settings: Settings): Promise<unknown>;
	}
	const slash = (text: string, pick: boolean): LevelMove => ({
		name: text,
		pick,
		run: async (session, settings) => {
			const runtime = { session, sessionManager: session.sessionManager, settings, output: () => {} };
			const result = await executeAcpBuiltinSlashCommand(text, runtime as unknown as SlashCommandRuntime);
			expect(result).toEqual({ consumed: true });
		},
	});
	const kind = (change: { patterns: string[]; thinkingLevel?: Effort; defaultThinkingLevel?: Effort }) => {
		return (session: AgentSession) => session.applyAgentModelChange({ kind: "task", ...change });
	};
	it.each(["/model @smol", "/switch @smol"])("keeps the user request after ACP %s", async command => {
		const { session, settings } = h.fallback({ model: OPUS, roles: { default: OPUS, smol: `${HIGH_ONLY}:low` } });
		session.pickThinkingLevel(Effort.XHigh);
		await slash(command, false).run(session, settings);
		expect(session.configuredThinkingLevel()).toBe(Effort.Low);
		await session.setModel(bundled(OPUS));
		expect(session.configuredThinkingLevel()).toBe(Effort.XHigh);
	});

	const levelMoves: LevelMove[] = [
		{ name: "cycling to a role", pick: false, run: session => session.cycleRoleModels(["default", "smol"]) },
		{ name: "cycling to a scope entry", pick: false, run: session => session.cycleModel() },
		{
			name: "a model preset",
			pick: false,
			run: async (session, settings) => {
				cfgModelPresets.setEntry(settings, "p", { modelRoles: { default: `${HIGH_ONLY}:high` } });
				expect((await applyModelPreset(settings, session, "p")).kind).toBe("switched");
			},
		},
		{ name: "an agent kind's model level", pick: false, run: kind({ patterns: [`${HIGH_ONLY}:high`] }) },
		{
			name: "an agent kind's default level",
			pick: false,
			run: kind({ patterns: [HIGH_ONLY], defaultThinkingLevel: Effort.High }),
		},
		{
			name: "a level an agent writes after an agent kind",
			pick: false,
			run: kind({ patterns: [HIGH_ONLY], thinkingLevel: Effort.High }),
		},
		slash("/switch @smol", false),
		slash("/model @smol", false),
		slash("/switch @smol:high", true),
		slash(`/switch ${HIGH_ONLY}:high`, true),
		slash(`/model ${HIGH_ONLY}:high`, true),
	];
	it.each(levelMoves)("chillax ends in its task only for a level the user names: $name", async ({ pick, run }) => {
		const { session, settings, agent } = h.fallback({
			model: OPUS,
			roles: { default: OPUS, smol: `${HIGH_ONLY}:high` },
			session: {
				thinkingLevel: Effort.Max,
				scopedModels: [{ model: bundled(OPUS) }, { model: bundled(HIGH_ONLY), thinkingLevel: Effort.High }],
			},
		});
		await turn(session, "chillax, wrap it up");
		expect(agent.state.thinkingLevel).toBe(Effort.Low);

		await run(session, settings);
		expect([sel(session.model!), agent.state.thinkingLevel]).toEqual([HIGH_ONLY, pick ? Effort.High : Effort.Low]);

		await turn(session, "The next task");
		expect(agent.state.thinkingLevel).toBe(Effort.High);
	});

	/** Each model row's level, then the level picking it without one runs. */
	async function previewAndPick(session: AgentSession, selector: string) {
		const row = new RpcModelPicker(session).query(selector, 100).rows.find(entry => sel(entry) === selector);
		await session.setModel(bundled(selector));
		return [row?.thinkingLevel, session.configuredThinkingLevel()];
	}

	it("lists the level a picked model runs at after a shorter ladder", async () => {
		const { session } = h.fallback({ model: OPUS, session: { thinkingLevel: Effort.Max } });
		await session.setModelTemporary(bundled(HIGH_ONLY));

		expect(await previewAndPick(session, HIGH_ONLY)).toEqual([Effort.High, Effort.High]);
		expect(await previewAndPick(session, OPUS)).toEqual([Effort.Max, Effort.Max]);
	});

	it("lists the level a picked model runs at on a retry fallback", async () => {
		const { session } = h.fallback({
			chains: [`${GPT}:low`],
			session: { thinkingLevel: Effort.High },
			respond: { [SONNET]: OVERLOADED },
		});
		await turn(session, "Fall back");

		// Picking the fallback itself keeps what it runs at; any other model starts from the request.
		expect(await previewAndPick(session, GPT)).toEqual([Effort.Low, Effort.Low]);
		expect(await previewAndPick(session, OPUS)).toEqual([Effort.High, Effort.High]);
	});

	it("lists the capped level for a session with an effort ceiling", async () => {
		const { session } = h.fallback({
			model: HIGH_ONLY,
			session: {
				thinkingLevel: Effort.High,
				requestedThinkingLevel: Effort.Max,
				thinkingLevelCeiling: Effort.XHigh,
			},
		});

		expect(await previewAndPick(session, OPUS)).toEqual([Effort.XHigh, Effort.XHigh]);
	});

	it.each([
		{ to: "anthropic/claude-sonnet-4-5", classified: false, runs: Effort.High },
		{ to: "anthropic/claude-sonnet-4-5", classified: true, runs: Effort.High },
		// Naming the model in use again starts auto over as well.
		{ to: OPUS, classified: true, runs: Effort.Medium },
	])(
		"starts auto at the provisional level of $to when a switch names it (classified before: $classified)",
		async row => {
			const { session, agent } = h.fallback({ model: OPUS, session: { thinkingLevel: AUTO_THINKING } });
			if (row.classified) {
				vi.spyOn(agent, "prompt").mockResolvedValue(undefined);
				vi.spyOn(autoThinkingClassifier, "classifyDifficulty").mockResolvedValue(Effort.Max);
				await session.prompt("Implement a focused parser fix");
			}
			expect([session.autoResolvedThinkingLevel(), agent.state.thinkingLevel]).toEqual(
				row.classified ? [Effort.Max, Effort.Max] : [undefined, Effort.Medium],
			);

			await session.setModelTemporary(bundled(row.to), AUTO_THINKING);

			expect(session.configuredThinkingLevel()).toBe(AUTO_THINKING);
			expect([session.autoResolvedThinkingLevel(), agent.state.thinkingLevel]).toEqual([undefined, row.runs]);
		},
	);

	const ASTRA = "openai-codex/gpt-6.3-astra";
	const PERSISTENT_MOVES: [string, (session: AgentSession) => unknown][] = [
		["the user picks", session => session.pickThinkingLevel(Effort.Persistent)],
		["an agent writes", session => session.applyAgentModelChange({ effort: Effort.Persistent })],
	];
	it.each(PERSISTENT_MOVES)("ends persistent effort %s on a model without it", async (_who, set) => {
		const { session } = h.fallback({ model: OPUS, session: { thinkingLevel: Effort.Low } });
		session.modelRegistry.authStorage.keys.setRuntime("openai-codex", "test-key");
		await set(session);
		expect(session.configuredThinkingLevel()).toBe(Effort.Medium);

		await session.setModelTemporary(bundled(ASTRA));
		expect([session.configuredThinkingLevel(), session.requestedThinkingLevel()]).toEqual([
			Effort.Medium,
			Effort.Medium,
		]);
	});

	it("ends persistent effort picked on a retry fallback without it, also for a primary that has it", async () => {
		let now = Date.now();
		vi.spyOn(Date, "now").mockImplementation(() => now);
		const { session } = h.fallback({
			model: ASTRA,
			chains: [OPUS],
			session: { thinkingLevel: Effort.High },
			respond: { [ASTRA]: [{ throw: "rate limit exceeded retry-after-ms=200" }] },
		});
		session.modelRegistry.authStorage.keys.setRuntime("openai-codex", "test-key");
		await turn(session, "Fall back");
		expect(sel(session.model!)).toBe(OPUS);
		session.pickThinkingLevel(Effort.Persistent);

		now += 60_000;
		await turn(session, "Return");
		expect([sel(session.model!), session.configuredThinkingLevel()]).toEqual([ASTRA, Effort.Medium]);
	});

	describe("under an effort ceiling", () => {
		const capped = (options: FallbackSetup = {}) =>
			h.fallback({
				model: SONNET,
				...options,
				session: { thinkingLevel: Effort.Low, thinkingLevelCeiling: Effort.Medium, ...options.session },
			});

		it("carries the user's pick above it to the models they switch to, not to those an agent picks", async () => {
			const { session } = capped();
			session.pickThinkingLevel(Effort.High);
			expect(session.configuredThinkingLevel()).toBe(Effort.High);

			await session.applyAgentModelChange({ kind: "task", patterns: [HIGH_ONLY] });
			expect(session.configuredThinkingLevel()).toBe(Effort.Medium);
			expect(await previewAndPick(session, OPUS)).toEqual([Effort.High, Effort.High]);

			await session.applyAgentModelChange({ kind: "task", patterns: [OPUS] });
			expect(session.configuredThinkingLevel()).toBe(Effort.Medium);
		});

		it("holds a level an agent wrote to it on the user's next model too", async () => {
			const { session } = capped();
			session.pickThinkingLevel(Effort.High);
			await session.applyAgentModelChange({ effort: Effort.High });
			expect(session.configuredThinkingLevel()).toBe(Effort.Medium);
			expect(await previewAndPick(session, OPUS)).toEqual([Effort.Medium, Effort.Medium]);
		});

		it.each(["before", "on"])(
			"holds a retry fallback to it and returns to the level picked %s the fallback",
			async when => {
				let now = Date.now();
				vi.spyOn(Date, "now").mockImplementation(() => now);
				const { session } = capped({
					chains: [GPT],
					respond: { [SONNET]: [{ throw: "rate limit exceeded retry-after-ms=200" }] },
				});
				if (when === "before") session.pickThinkingLevel(Effort.High);
				await turn(session, "Fall back");
				expect([sel(session.model!), session.configuredThinkingLevel()]).toEqual([
					GPT,
					when === "before" ? Effort.Medium : Effort.Low,
				]);
				if (when === "on") session.pickThinkingLevel(Effort.High);

				now += 60_000;
				await turn(session, "Return");
				expect([sel(session.model!), session.configuredThinkingLevel()]).toEqual([SONNET, Effort.High]);
			},
		);

		it("keeps extension changes within chillax and the effort cap, without recording a user pick", async () => {
			const { session, agent } = capped({ model: OPUS });
			await turn(session, "chillax, wrap it up");
			const user = session.userThinkingLevel;
			session.setThinkingLevel(Effort.High);
			expect(agent.state.thinkingLevel).toBe(Effort.Low);
			expect(session.userThinkingLevel).toBe(user);
			const last = session.sessionManager.getBranchView().findLast(e => e.type === "thinking_level_change");
			expect(last?.picked).not.toBe(true);
			await turn(session, "The next task");
			expect(agent.state.thinkingLevel).toBe(Effort.Medium);
		});

		it("keeps chillax over an agent's write until the user picks", async () => {
			const { session, agent } = capped({ model: OPUS });
			await turn(session, "chillax, wrap it up");
			await session.applyAgentModelChange({ effort: Effort.High });
			expect(agent.state.thinkingLevel).toBe(Effort.Low);
			session.pickThinkingLevel(Effort.High);
			expect(agent.state.thinkingLevel).toBe(Effort.High);
		});
	});

	it("restores the requested level when switching to a session saved on a shorter ladder", async () => {
		const dir = h.tempDir.path();
		const saved = h.fallback({
			model: OPUS,
			session: { thinkingLevel: Effort.Max, sessionManager: SessionManager.create(dir, dir) },
		});
		await saved.session.setModelTemporary(bundled(HIGH_ONLY));
		await turn(saved.session, "Save this");
		await saved.sessionManager.flush();
		const { session } = h.fallback({
			model: SONNET,
			session: { thinkingLevel: Effort.Low, sessionManager: SessionManager.create(dir, dir) },
		});

		expect(await session.switchSession(saved.session.sessionFile!)).toBe(true);
		expect(sel(session.model!)).toBe(HIGH_ONLY);
		expect(session.configuredThinkingLevel()).toBe(Effort.High);

		await session.setModelTemporary(bundled(OPUS));
		expect(session.configuredThinkingLevel()).toBe(Effort.Max);
	});
});
