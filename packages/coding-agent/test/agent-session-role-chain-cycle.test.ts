import { describe, expect, it, vi } from "bun:test";
import { Effort } from "@oh-my-pi/pi-ai";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { RoleModelChainCycleResult } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { AUTO_THINKING } from "@oh-my-pi/pi-coding-agent/thinking/levels";
import {
	bundled,
	GPT4O,
	HAIKU,
	MINI,
	SONNET,
	sel,
	turn,
	useRetryFallbackHarness,
} from "./helpers/retry-fallback-harness";
import { beginSettingsTest, restoreSettingsTestState } from "./helpers/settings-test-state";
import { createInputContext } from "./helpers/tcodingagen16";

const RATE_LIMITED = { throw: "429 rate_limit_error: Too Many Requests" };
const OVERLOADED = { throw: "503 overloaded_error: provider overloaded" };
const COOLDOWN_REVERT = { "retry.fallbackRevertPolicy": "cooldown-expiry" };
const OPUS = "anthropic/claude-opus-4-5";

function frozenClock(start = 1_700_000_000_000): (seconds: number) => void {
	let now = start;
	vi.spyOn(Date, "now").mockImplementation(() => now);
	return seconds => {
		now += seconds * 1_000;
	};
}

describe("AgentSession.cycleRoleChainModels", () => {
	const h = useRetryFallbackHarness();

	it("steps forward and backward through the current role's primary and chain, wrapping around without writing config, and preserves the role for Ctrl+P", async () => {
		const { session, settings } = h.fallback({
			model: SONNET,
			roles: {
				smol: HAIKU,
				default: `${SONNET}:high`,
				slow: `${OPUS}:high`,
			},
			chains: {
				default: [`${OPUS}:low`, `${GPT4O}`],
			},
		});
		const cycleOrder = ["smol", "default", "slow"];
		const setRoleSpy = vi.spyOn(settings, "setModelRole");

		// Forward: primary -> first backup -> second backup -> wraps back to primary.
		const first = await session.cycleRoleChainModels(cycleOrder, "forward");
		expect(first).toMatchObject({
			role: "default",
			model: { id: "claude-opus-4-5" },
			thinkingLevel: Effort.Low,
			index: 1,
		});
		expect(sel(session.model!)).toBe(OPUS);
		expect(session.thinkingLevel).toBe(Effort.Low);

		const second = await session.cycleRoleChainModels(cycleOrder, "forward");
		expect(second).toMatchObject({ role: "default", model: { id: "gpt-4o" }, index: 2 });
		expect(sel(session.model!)).toBe(GPT4O);

		const wrapped = await session.cycleRoleChainModels(cycleOrder, "forward");
		expect(wrapped).toMatchObject({
			role: "default",
			model: { id: "claude-sonnet-4-5" },
			thinkingLevel: Effort.High,
			index: 0,
		});
		expect(sel(session.model!)).toBe(SONNET);
		expect(session.thinkingLevel).toBe(Effort.High);

		// Backward wraps from primary to the end of the chain.
		const back = await session.cycleRoleChainModels(cycleOrder, "backward");
		expect(back).toMatchObject({ role: "default", model: { id: "gpt-4o" }, index: 2 });
		expect(sel(session.model!)).toBe(GPT4O);

		// Step onto Opus (which is ALSO slow's primary), then press Ctrl+P:
		// role must still be "default", so Ctrl+P moves on to "slow" (not "smol").
		await session.cycleRoleChainModels(cycleOrder, "backward");
		expect(sel(session.model!)).toBe(OPUS);
		expect(session.sessionManager.getLastModelChangeRole()).toBe("default");

		const nextRole = await session.cycleRoleModels(cycleOrder, "forward");
		expect(nextRole?.role).toBe("slow");
		expect(sel(session.model!)).toBe(OPUS);

		// Session-only: never persisted or wrote modelRoles config.
		expect(setRoleSpy).not.toHaveBeenCalled();
		expect(settings.getModelRole("default")).toBe(`${SONNET}:high`);
	});

	it("applies explicit thinking suffixes including :auto and :off and supports effort-only steps on the same model", async () => {
		const { session } = h.fallback({
			model: SONNET,
			roles: { default: `${SONNET}:high` },
			chains: { default: [`${SONNET}:low`, `${OPUS}:auto`, `${OPUS}:off`] },
			session: { thinkingLevel: Effort.High },
		});

		const lowStep = await session.cycleRoleChainModels(["default"], "forward");
		expect(lowStep).toMatchObject({ model: { id: "claude-sonnet-4-5" }, thinkingLevel: Effort.Low, index: 1 });
		expect(session.thinkingLevel).toBe(Effort.Low);

		const autoStep = await session.cycleRoleChainModels(["default"], "forward");
		expect(autoStep).toMatchObject({ model: { id: "claude-opus-4-5" }, index: 2 });
		expect(session.configuredThinkingLevel()).toBe(AUTO_THINKING);

		const offStep = await session.cycleRoleChainModels(["default"], "forward");
		expect(offStep).toMatchObject({ model: { id: "claude-opus-4-5" }, thinkingLevel: "off", index: 3 });
		expect(session.thinkingLevel).toBe("off");

		const backToPrimary = await session.cycleRoleChainModels(["default"], "forward");
		expect(backToPrimary).toMatchObject({ model: { id: "claude-sonnet-4-5" }, thinkingLevel: Effort.High, index: 0 });
		expect(session.thinkingLevel).toBe(Effort.High);
	});

	it("skips disabled-provider, unauthenticated, and unknown entries", async () => {
		const { session } = h.fallback({
			model: SONNET,
			roles: { default: SONNET },
			chains: {
				default: [
					"openai/gpt-4o", // disabled provider
					"mistral/mistral-large-latest", // unauthenticated provider (no credential)
					"anthropic/nonexistent-model-xyz", // unknown model
					HAIKU,
				],
			},
			settings: { disabledProviders: ["openai"] },
		});

		const next = await session.cycleRoleChainModels(["default"], "forward");
		expect(next?.changed).toBe(true);
		expect(next?.models.map(entry => sel(entry.model))).toEqual([SONNET, HAIKU]);
		expect(sel(next!.model)).toBe(HAIKU);
		expect(sel(session.model!)).toBe(HAIKU);

		const wrapped = await session.cycleRoleChainModels(["default"], "forward");
		expect(sel(wrapped!.model)).toBe(SONNET);
	});

	it("returns changed: false without switching when the active role has only one usable model", async () => {
		const { session } = h.fallback({
			model: SONNET,
			roles: { default: SONNET },
			chains: { default: ["openai/gpt-4o", "anthropic/does-not-exist"] },
			settings: { disabledProviders: ["openai"] },
		});

		const beforeChanges = session.sessionManager.getBranch().filter(entry => entry.type === "model_change").length;
		const res = await session.cycleRoleChainModels(["default"], "forward");
		expect(res).toMatchObject({ role: "default", changed: false, index: 0 });
		expect(res?.models.map(entry => sel(entry.model))).toEqual([SONNET]);
		expect(sel(session.model!)).toBe(SONNET);
		expect(session.sessionManager.getBranch().filter(entry => entry.type === "model_change").length).toBe(
			beforeChanges,
		);
	});

	it("does not let cooldown expiry undo a manual step, and still falls back sensibly on a later failure", async () => {
		const { session, requested } = h.fallback({
			model: SONNET,
			roles: { default: `${SONNET}:high` },
			chains: { default: [`${MINI}`, `${GPT4O}`] },
			settings: COOLDOWN_REVERT,
			session: { thinkingLevel: Effort.High },
			respond: {
				[SONNET]: [RATE_LIMITED, { content: ["ok:sonnet"] }],
				[MINI]: [{ content: ["ok:mini"] }],
				[GPT4O]: [{ content: ["ok:gpt4o"] }, OVERLOADED],
			},
		});
		const advance = frozenClock();

		// Turn 1: primary SONNET rate-limits and automatically falls back to MINI with a cooldown.
		await turn(session, "First prompt triggers automatic fallback");
		expect(requested).toEqual([SONNET, MINI]);
		expect(sel(session.model!)).toBe(MINI);

		// User manually steps forward to GPT4O while SONNET's cooldown is still active.
		const manual = await session.cycleRoleChainModels(["default"], "forward");
		expect(manual?.role).toBe("default");
		expect(sel(session.model!)).toBe(GPT4O);

		// Advance past cooldown expiry: automatic restore must NOT undo the user's choice.
		advance(240);
		await turn(session, "Second prompt after cooldown expiry keeps manual model");
		expect(requested).toEqual([SONNET, MINI, GPT4O]);
		expect(sel(session.model!)).toBe(GPT4O);

		// Later failure on GPT4O (last entry in default's chain) still falls back sensibly
		// by wrapping around to healthy SONNET.
		await turn(session, "Third prompt fails on GPT4O and falls back");
		expect(requested).toEqual([SONNET, MINI, GPT4O, GPT4O, SONNET]);
		expect(sel(session.model!)).toBe(SONNET);
	});

	it("returns undefined when the active model was picked temporarily (Alt+P) or belongs to no role", async () => {
		const { session } = h.fallback({
			model: SONNET,
			roles: { default: SONNET },
			chains: { default: [MINI] },
		});

		await session.setModelTemporary(bundled(MINI));
		expect(await session.cycleRoleChainModels(["default"], "forward")).toBeUndefined();
		expect(sel(session.model!)).toBe(MINI);

		// Cold session started on a model that belongs to no configured role.
		const offRole = h.fallback({
			model: GPT4O,
			roles: { default: SONNET, slow: OPUS },
			chains: { default: [MINI], slow: [HAIKU] },
		});
		expect(await offRole.session.cycleRoleChainModels(["slow", "default"], "forward")).toBeUndefined();
		expect(sel(offRole.session.model!)).toBe(GPT4O);
	});

	it("uses only the role's chain, ignoring exact-model, provider/*, and inherited default chains", async () => {
		const { session } = h.fallback({
			model: SONNET,
			roles: { default: SONNET, smol: HAIKU },
			chains: {
				default: [MINI],
				[SONNET]: [GPT4O],
				"anthropic/*": [OPUS],
			},
		});

		// On default: walks [SONNET, MINI], NOT [SONNET, GPT4O] or [SONNET, OPUS].
		const step = await session.cycleRoleChainModels(["default", "smol"], "forward");
		expect(step?.models.map(entry => sel(entry.model))).toEqual([SONNET, MINI]);
		expect(sel(step!.model)).toBe(MINI);

		// Switch to smol (which has no chain of its own): does NOT inherit default's chain.
		await session.cycleRoleModels(["default", "smol"], "forward");
		expect(sel(session.model!)).toBe(HAIKU);
		const smolRes = await session.cycleRoleChainModels(["default", "smol"], "forward");
		expect(smolRes).toMatchObject({ role: "smol", changed: false });
		expect(smolRes?.models.map(entry => sel(entry.model))).toEqual([HAIKU]);
	});

	it("walks ordered candidate lists in modelRoles.<role> followed by retry.fallbackChains.<role> and recovers cleanly after failure", async () => {
		const { session, requested } = h.fallback({
			model: SONNET,
			roles: { default: `${SONNET}:high, ${OPUS}:low` },
			chains: { default: [GPT4O, `${OPUS}:low`] },
			respond: {
				[OPUS]: [OVERLOADED],
				[GPT4O]: [OVERLOADED],
			},
		});

		// Candidate list entries come first, then fallback chain entries, deduplicated.
		const first = await session.cycleRoleChainModels(["default"], "forward");
		expect(first?.models.map(entry => sel(entry.model))).toEqual([SONNET, OPUS, GPT4O]);
		expect(first?.thinkingLevel).toBe(Effort.Low);
		expect(sel(session.model!)).toBe(OPUS);

		// Failing on manually chosen OPUS walks to GPT4O, then wraps to healthy SONNET with :high.
		await turn(session, "Recover across comma-separated primary list and fallback chain");
		expect(requested).toEqual([OPUS, GPT4O, SONNET]);
		expect(sel(session.model!)).toBe(SONNET);
		expect(session.thinkingLevel).toBe(Effort.High);
	});

	it("keeps the starting model when cycling an unset default role with a fallback chain", async () => {
		const { session } = h.fallback({
			model: SONNET,
			roles: {},
			chains: { default: [MINI, GPT4O] },
		});

		expect(sel((await session.cycleRoleChainModels(["default"], "forward"))!.model)).toBe(MINI);
		expect(sel((await session.cycleRoleChainModels(["default"], "forward"))!.model)).toBe(GPT4O);
		// Wrapping must return to the original starting model (SONNET), not drop it.
		expect(sel((await session.cycleRoleChainModels(["default"], "forward"))!.model)).toBe(SONNET);
	});

	it("wraps to the healthy primary across multiple hops after manually stepping to a middle entry", async () => {
		const { session, requested } = h.fallback({
			model: SONNET,
			roles: { default: SONNET },
			chains: { default: [MINI, GPT4O] },
			respond: { [MINI]: [OVERLOADED], [GPT4O]: [OVERLOADED] },
		});
		await session.cycleRoleChainModels(["default"], "forward");
		expect(sel(session.model!)).toBe(MINI);
		await turn(session, "Middle entry fails, then last entry fails");
		expect(requested).toEqual([MINI, GPT4O, SONNET]);
		expect(sel(session.model!)).toBe(SONNET);
	});

	it("does not wrap Alt+P temporary picks of the last fallback entry back to the role primary", async () => {
		const { session, requested } = h.fallback({
			model: SONNET,
			roles: { default: SONNET },
			chains: { default: [MINI, GPT4O] },
			settings: { "retry.maxRetries": 0 },
			respond: { [GPT4O]: [OVERLOADED] },
		});
		await session.setModelTemporary(bundled(GPT4O));
		await turn(session, "Alt+P last entry fails without wrapping");
		expect(requested).toEqual([GPT4O]);
		expect(sel(session.model!)).toBe(GPT4O);
	});

	it("preserves cross-role automatic fallback handoff when a fallback target is another role's primary", async () => {
		const { session, requested } = h.fallback({
			model: SONNET,
			roles: { default: SONNET, slow: MINI },
			chains: { default: [MINI], slow: [GPT4O] },
			respond: { [SONNET]: [OVERLOADED], [MINI]: [OVERLOADED] },
		});
		// Record an explicit default role change so #liveRetryRoleHint sees lastRole === "default".
		await session.setModel(bundled(SONNET), "default");
		await turn(session, "Automatic fallback hops from default chain to slow chain");
		expect(requested).toEqual([SONNET, MINI, GPT4O]);
		expect(sel(session.model!)).toBe(GPT4O);
	});

	it("deduplicates bare and explicit-effort entries symmetrically so forward and backward never trap", async () => {
		const { session } = h.fallback({
			model: SONNET,
			roles: { default: SONNET },
			chains: { default: [`${SONNET}:high`, MINI] },
			session: { thinkingLevel: Effort.High },
		});

		const back = await session.cycleRoleChainModels(["default"], "backward");
		expect(back?.models.map(entry => sel(entry.model))).toEqual([SONNET, MINI]);
		expect(sel(back!.model)).toBe(MINI);

		const fwd = await session.cycleRoleChainModels(["default"], "forward");
		expect(sel(fwd!.model)).toBe(SONNET);
		expect(session.thinkingLevel).toBe(Effort.High);
	});

	it("keeps Ctrl+P advancing from the active role even when that role's primary is unavailable", async () => {
		const { session } = h.fallback({
			model: SONNET,
			roles: { smol: HAIKU, default: "google/gemini-2.5-pro", slow: OPUS },
			chains: { default: [SONNET, MINI] },
			settings: { disabledProviders: ["google"] },
		});
		const cycleOrder = ["smol", "default", "slow"];

		// Step onto default's second usable backup MINI; primary google/gemini-2.5-pro is disabled.
		await session.cycleRoleChainModels(cycleOrder, "forward");
		expect(sel(session.model!)).toBe(MINI);
		expect(session.sessionManager.getLastModelChangeRole()).toBe("default");

		// Ctrl+P forward from default must advance to slow (not restart at smol).
		const nextRole = await session.cycleRoleModels(cycleOrder, "forward");
		expect(nextRole?.role).toBe("slow");
		expect(sel(session.model!)).toBe(OPUS);
	});
});

describe("InputController in-role model cycling keybindings", () => {
	it("dispatches Ctrl+Alt+P and Ctrl+Alt+Shift+P to cycleRoleChainModels and renders track or status messages", async () => {
		const settingsState = beginSettingsTest();
		try {
			await Settings.init({ inMemory: true });
			const sonnet = bundled(SONNET);
			const opus = bundled(OPUS);
			const cycleRoleChainModels = vi.fn(
				async (
					_order?: readonly string[],
					direction?: "forward" | "backward",
				): Promise<RoleModelChainCycleResult | undefined> => ({
					model: direction === "backward" ? sonnet : opus,
					thinkingLevel: Effort.High,
					role: "default",
					models: [
						{ role: "default", model: sonnet, thinkingLevel: Effort.High, explicitThinkingLevel: true },
						{ role: "default", model: opus, thinkingLevel: Effort.High, explicitThinkingLevel: true },
					],
					index: direction === "backward" ? 0 : 1,
					changed: true,
				}),
			);
			const statusLine = { refresh: vi.fn() };
			const showModelCycleTrack = vi.fn();
			const updateEditorBorderColor = vi.fn();
			const t = createInputContext({
				session: { cycleRoleChainModels } as unknown as Record<string, unknown>,
				ctx: { statusLine, showModelCycleTrack, updateEditorBorderColor } as unknown as Record<string, unknown>,
			});
			const controller = new InputController(t.ctx);
			controller.setupKeyHandlers();

			// Ctrl+Alt+P -> forward, Ctrl+Alt+Shift+P -> backward (order ensures Ctrl+Alt+Shift+P is not swallowed as Ctrl+Alt+P).
			expect(t.press("ctrl+alt+p")).toBe("composer");
			await Promise.resolve();
			expect(cycleRoleChainModels).toHaveBeenLastCalledWith(expect.any(Array), "forward");
			expect(showModelCycleTrack).toHaveBeenLastCalledWith(
				[{ label: sonnet.name.replace(/^Claude /, "") }, { label: opus.name.replace(/^Claude /, "") }],
				1,
			);

			expect(t.press("ctrl+alt+shift+p")).toBe("composer");
			await Promise.resolve();
			expect(cycleRoleChainModels).toHaveBeenLastCalledWith(expect.any(Array), "backward");
			expect(showModelCycleTrack).toHaveBeenLastCalledWith(
				[{ label: sonnet.name.replace(/^Claude /, "") }, { label: opus.name.replace(/^Claude /, "") }],
				0,
			);

			// Single-model role status vs non-role status.
			cycleRoleChainModels.mockResolvedValueOnce({
				model: sonnet,
				thinkingLevel: undefined,
				role: "default",
				models: [{ role: "default", model: sonnet, thinkingLevel: undefined, explicitThinkingLevel: false }],
				index: 0,
				changed: false,
			});
			await controller.cycleRoleChainModel("forward");
			expect(t.ctx.showStatus).toHaveBeenLastCalledWith("Only one model available in default role");

			cycleRoleChainModels.mockResolvedValueOnce(undefined);
			await controller.cycleRoleChainModel("forward");
			expect(t.ctx.showStatus).toHaveBeenLastCalledWith("Current model is not in a role");
		} finally {
			restoreSettingsTestState(settingsState);
		}
	});
});
