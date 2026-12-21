import { describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import type { PanelRunOptions, PanelRunResult, PanelSettings, PanelTaskMode } from "@oh-my-pi/pi-coding-agent/panel";
import { executeAcpBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/acp-builtins";
import {
	buildAvailableSlashCommands,
	toAcpAvailableCommands,
} from "@oh-my-pi/pi-coding-agent/slash-commands/available-commands";
import { executeBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import type { SlashCommandRuntime } from "@oh-my-pi/pi-coding-agent/slash-commands/types";

function panelistResult(status: "completed" | "failed" | "aborted", overrides?: Record<string, unknown>) {
	return {
		member: {
			index: 0,
			model: "anthropic/claude-opus-4-5",
			selector: "anthropic/claude-opus-4-5",
			modelId: "claude-opus-4-5",
			family: "claude",
		},
		status,
		output: status === "completed" ? "member output" : "",
		error: status === "completed" ? undefined : "member failed",
		truncated: false,
		durationMs: 100,
		tokens: 10,
		requests: 1,
		cost: 0,
		...overrides,
	};
}

function acpRuntime(overrides?: { runPanel?: (options: unknown) => Promise<unknown> }) {
	const runPanel = vi.fn(
		overrides?.runPanel ??
			(async () => ({
				results: [panelistResult("completed"), panelistResult("completed")],
				cancelled: false,
				usage: { tokens: 20, requests: 2, cost: 0.1 },
				synthesisInput: "synthesis prompt",
			})),
	);
	const output = vi.fn();
	const role = SAVED_ROLE_PANEL_SETTINGS.roles.saved;
	const preparePanelRun = vi.fn(({ taskMode, request, requestedRole }: Omit<PanelRunOptions, "session">) => ({
		taskMode,
		request,
		preview: {
			role: { roleId: requestedRole ?? "saved", role },
			members: role.members.map(({ model }, index) => ({ index, selector: model })),
			lineupHash: "sha256:reviewed",
		},
	}));
	const runtime = { session: { preparePanelRun, runPanel }, output } as unknown as SlashCommandRuntime;
	return { preparePanelRun, runPanel, output, runtime };
}

const SAVED_ROLE_PANEL_SETTINGS = {
	defaultRole: "saved",
	roles: {
		saved: {
			strategy: "independent",
			members: [{ model: "anthropic/claude-opus-4-5" }, { model: "openai/gpt-5.4" }],
		},
	},
	personas: {},
};

interface TuiRuntimeOverrides {
	readonly panelSettings?: unknown;
	readonly runPanel?: (options: unknown) => Promise<unknown>;
	readonly runPanelWithConfirmation?: (options: unknown) => Promise<PanelRunResult | undefined>;
	readonly showPanelRolePicker?: (settings: PanelSettings) => Promise<string | undefined>;
	readonly showPanelLineupBuilder?: (taskMode: PanelTaskMode, request: string) => Promise<PanelRunResult | undefined>;
}

function tuiRuntime(overrides: TuiRuntimeOverrides = {}) {
	const runPanel = vi.fn(
		overrides.runPanel ??
			(async () => ({
				results: [panelistResult("completed"), panelistResult("completed")],
				cancelled: false,
				usage: { tokens: 20, requests: 2, cost: 0.1 },
				synthesisInput: "tui synthesis prompt",
			})),
	);
	const runPanelWithConfirmation = vi.fn(
		overrides.runPanelWithConfirmation ??
			(async () =>
				({
					results: [panelistResult("completed"), panelistResult("completed")],
					cancelled: false,
					usage: { tokens: 20, requests: 2, cost: 0.1 },
					synthesisInput: "tui synthesis prompt",
				}) as unknown as PanelRunResult),
	);
	const showStatus = vi.fn();
	const clearDraft = vi.fn();
	const showPanelRolePicker = vi.fn(overrides.showPanelRolePicker ?? (async () => undefined));
	const showPanelLineupBuilder = vi.fn(overrides.showPanelLineupBuilder ?? (async () => undefined));
	const panelSettings = overrides.panelSettings ?? SAVED_ROLE_PANEL_SETTINGS;
	const runtime = {
		ctx: {
			session: { runPanel },
			sessionManager: { getCwd: () => "/tmp" },
			settings: Settings.isolated({ panel: panelSettings }),
			showStatus,
			composer: { clearDraft },
			showPanelRolePicker,
			runPanelWithConfirmation,
			showPanelLineupBuilder,
			refreshSlashCommandState: vi.fn(),
			refreshSkillState: vi.fn(),
		} as unknown as InteractiveModeContext,
	};
	return {
		runPanel,
		runPanelWithConfirmation,
		showStatus,
		clearDraft,
		showPanelRolePicker,
		showPanelLineupBuilder,
		runtime,
	};
}

describe("/panel slash command", () => {
	it("previews the default lineup and requires confirmation before charging for an answer", async () => {
		const h = acpRuntime();
		const result = await executeAcpBuiltinSlashCommand("/panel answer what is the plan?", h.runtime);

		expect(result).toEqual({ consumed: true, failed: true });
		expect(h.runPanel).not.toHaveBeenCalled();
		const preview = h.output.mock.calls[0]?.[0];
		expect(preview).toContain("anthropic/claude-opus-4-5");
		expect(preview).toContain("openai/gpt-5.4");
		expect(preview).toContain("--confirm sha256:reviewed");
	});

	it("refuses stale confirmation and shows the new lineup hash", async () => {
		const h = acpRuntime();
		const result = await executeAcpBuiltinSlashCommand("/panel --confirm sha256:old plan ship it", h.runtime);

		expect(result).toEqual({ consumed: true, failed: true });
		expect(h.runPanel).not.toHaveBeenCalled();
		expect(h.output.mock.calls[0]?.[0]).toContain("--confirm sha256:reviewed");
	});

	it("resolves a plan invocation with a named @role", async () => {
		const h = acpRuntime();
		const command = "/panel --confirm sha256:reviewed plan @frontier ship the feature";
		const result = await executeAcpBuiltinSlashCommand(command, h.runtime);

		expect(h.runPanel).toHaveBeenCalledWith({
			taskMode: "plan",
			request: "ship the feature",
			requestedRole: "frontier",
			plan: h.preparePanelRun.mock.results[0]?.value,
			signal: undefined,
		});
		expect(result).toEqual({ prompt: "synthesis prompt" });
	});

	it("preserves request whitespace after a named role", async () => {
		const h = acpRuntime();
		const command = "/panel --confirm sha256:reviewed plan @frontier  retain   this\tspacing";
		await executeAcpBuiltinSlashCommand(command, h.runtime);

		expect(h.preparePanelRun).toHaveBeenCalledWith({
			taskMode: "plan",
			request: " retain   this\tspacing",
			requestedRole: "frontier",
		});
	});

	it("rejects an unknown mode without invoking the runner", async () => {
		const h = acpRuntime();
		const result = await executeAcpBuiltinSlashCommand("/panel debate what now?", h.runtime);

		expect(h.runPanel).not.toHaveBeenCalled();
		expect(result).toEqual({ consumed: true, failed: true });
		expect((h.output.mock.calls[0]?.[0] as string) ?? "").toContain("Usage: /panel");
	});

	it("rejects a missing request without invoking the runner", async () => {
		const h = acpRuntime();
		const result = await executeAcpBuiltinSlashCommand("/panel answer", h.runtime);

		expect(h.runPanel).not.toHaveBeenCalled();
		expect(result).toEqual({ consumed: true, failed: true });
		expect((h.output.mock.calls[0]?.[0] as string) ?? "").toContain("Usage: /panel");
	});

	it("rejects a role marker with no trailing request text", async () => {
		const h = acpRuntime();
		const result = await executeAcpBuiltinSlashCommand("/panel answer @frontier", h.runtime);

		expect(h.runPanel).not.toHaveBeenCalled();
		expect(result).toEqual({ consumed: true, failed: true });
	});

	it("propagates errors thrown by the runner", async () => {
		const h = acpRuntime({
			runPanel: async () => {
				throw new Error("no available models for role");
			},
		});

		const command = "/panel --confirm sha256:reviewed answer anything?";
		await expect(executeAcpBuiltinSlashCommand(command, h.runtime)).rejects.toThrow("no available models for role");
	});

	it("withholds partial synthesis in ACP because it cannot obtain a confirmation", async () => {
		const h = acpRuntime({
			runPanel: async () => ({
				results: [panelistResult("completed"), panelistResult("failed"), panelistResult("aborted")],
				cancelled: true,
				usage: { tokens: 30, requests: 3, cost: 0.125 },
				synthesisInput: "combined synthesis",
			}),
		});

		const result = await executeAcpBuiltinSlashCommand("/panel --confirm sha256:reviewed plan build it", h.runtime);

		expect(h.output).toHaveBeenCalledWith(
			"Panel: 1 completed, 1 failed, 1 aborted. Usage: 30 tokens, 3 requests, $0.1250. Partial synthesis requires confirmation in the interactive TUI.",
		);
		expect(result).not.toEqual({ prompt: "combined synthesis" });
	});

	it("skips synthesis when every ACP panel member is aborted", async () => {
		const h = acpRuntime({
			runPanel: async () => ({
				results: [panelistResult("aborted"), panelistResult("aborted")],
				cancelled: true,
				usage: { tokens: 0, requests: 0, cost: 0 },
				synthesisInput: "must not be returned",
			}),
		});

		const result = await executeAcpBuiltinSlashCommand("/panel --confirm sha256:reviewed answer build it", h.runtime);

		expect(h.output).toHaveBeenCalledWith(
			"Panel: 0 completed, 0 failed, 2 aborted. Usage: 0 tokens, 0 requests, $0.0000. No member completed; synthesis was skipped.",
		);
		expect(result).not.toEqual({ prompt: "must not be returned" });
	});

	it("synthesizes ACP results with member-only aborts", async () => {
		const h = acpRuntime({
			runPanel: async () => ({
				results: [panelistResult("completed"), panelistResult("aborted")],
				cancelled: false,
				usage: { tokens: 10, requests: 1, cost: 0.1 },
				synthesisInput: "timeout synthesis",
			}),
		});

		const result = await executeAcpBuiltinSlashCommand("/panel --confirm sha256:reviewed answer build it", h.runtime);

		expect(h.output).toHaveBeenCalledWith(
			"Panel: 1 completed, 0 failed, 1 aborted. Usage: 10 tokens, 1 request, $0.1000.",
		);
		expect(result).toEqual({ prompt: "timeout synthesis" });
	});

	it("consumes lineup and personas in ACP with a TUI-required status", async () => {
		for (const subcommand of ["lineup", "personas"] as const) {
			const h = acpRuntime();
			const result = await executeAcpBuiltinSlashCommand(`/panel ${subcommand} answer one-off request`, h.runtime);

			expect(result).toEqual({ consumed: true, failed: true });
			expect(h.runPanel).not.toHaveBeenCalled();
			expect(h.output).toHaveBeenCalledWith(`/panel ${subcommand} requires the interactive TUI.`);
		}
	});

	it("advertises the panel invocation hint to ACP clients", async () => {
		const commands = await buildAvailableSlashCommands(
			{
				customCommands: [],
				skills: [],
				isSpotlightCompactionAvailable: () => false,
				sessionManager: { getCwd: () => process.cwd() },
				setSlashCommands: () => {},
			},
			{ plan: true, loop: false, goal: false },
			async () => [],
		);
		const advertised = toAcpAvailableCommands(commands).find(command => command.name === "panel");
		expect(advertised?.input?.hint).toBe("[--confirm <lineup-hash>] <answer|plan> [@role] <request>");
	});
});

describe("/panel slash command (TUI adapter over shared handle)", () => {
	it("routes a saved-role answer through the TUI confirmation workflow and clears the editor", async () => {
		const h = tuiRuntime();
		const promptText = await executeBuiltinSlashCommand("/panel answer what now?", h.runtime);

		expect(h.runPanelWithConfirmation).toHaveBeenCalledWith({ taskMode: "answer", request: "what now?" });
		expect(h.runPanel).not.toHaveBeenCalled();
		expect(promptText).toBe("tui synthesis prompt");
		expect(h.clearDraft).toHaveBeenCalledWith({ recall: false });
	});

	it("awaits role selection before forwarding an exact request and returned synthesis prompt", async () => {
		const picker = Promise.withResolvers<string | undefined>();
		const h = tuiRuntime({
			panelSettings: {
				roles: {
					chosen: {
						strategy: "independent",
						members: [{ model: "anthropic/claude-opus-4-5" }, { model: "openai/gpt-5.4" }],
					},
				},
				personas: {},
			},
			showPanelRolePicker: () => picker.promise,
		});

		const handled = executeBuiltinSlashCommand("/panel plan  retain   this\tspacing", h.runtime);
		expect(h.showPanelRolePicker).toHaveBeenCalledTimes(1);
		expect(h.runPanelWithConfirmation).not.toHaveBeenCalled();

		picker.resolve("chosen");
		await expect(handled).resolves.toBe("tui synthesis prompt");
		expect(h.runPanelWithConfirmation).toHaveBeenCalledWith({
			taskMode: "plan",
			request: " retain   this\tspacing",
			requestedRole: "chosen",
		});
		expect(h.clearDraft).toHaveBeenCalledWith({ recall: false });
	});

	it("does not run a panel when the role picker is cancelled", async () => {
		const h = tuiRuntime({
			panelSettings: {
				roles: {
					available: {
						strategy: "independent",
						members: [{ model: "anthropic/claude-opus-4-5" }, { model: "openai/gpt-5.4" }],
					},
				},
				personas: {},
			},
			showPanelRolePicker: async () => undefined,
		});
		await expect(executeBuiltinSlashCommand("/panel answer what now?", h.runtime)).resolves.toBe(true);

		expect(h.runPanelWithConfirmation).not.toHaveBeenCalled();
		expect(h.showStatus).not.toHaveBeenCalled();
		expect(h.clearDraft).toHaveBeenCalledWith({ recall: false });
	});

	it("delegates a lineup to the TUI builder and forwards its synthesis prompt", async () => {
		const lineupResult = {
			results: [panelistResult("completed"), panelistResult("completed")],
			synthesisInput: "lineup synthesis prompt",
		} as unknown as PanelRunResult;
		const h = tuiRuntime({
			showPanelLineupBuilder: async () => lineupResult,
		});

		const prompt = await executeBuiltinSlashCommand("/panel lineup answer  retain   this\tspacing", h.runtime);

		expect(h.showPanelLineupBuilder).toHaveBeenCalledWith("answer", " retain   this\tspacing");
		expect(h.runPanel).not.toHaveBeenCalled();
		expect(h.clearDraft).toHaveBeenCalledWith({ recall: false });
		expect(prompt).toBe("lineup synthesis prompt");
	});

	it("shows the usage message via showStatus for a missing request", async () => {
		const h = tuiRuntime();
		const handled = await executeBuiltinSlashCommand("/panel plan", h.runtime);

		expect(h.runPanel).not.toHaveBeenCalled();
		expect(handled).toBe(true);
		expect(h.showStatus).toHaveBeenCalledWith(expect.stringContaining("Usage: /panel"));
	});
});
