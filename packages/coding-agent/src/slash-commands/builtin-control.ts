import { errorMessage } from "@oh-my-pi/pi-utils";
import { AgentRegistry } from "../registry/agent-registry";
import type { AgentSession } from "../session/agent-session";
import type { AgentSessionHandle } from "../session/agent-session-handle";
import { clearApprovalGrants } from "../tools/approval-cache";
import { VibeSessionRegistry } from "../vibe/runtime";
import {
	APPROVAL_MODE_CYCLE,
	APPROVAL_MODE_NOTES,
	guardDenialChoices,
	guardReply,
	permissionsReply,
} from "./helpers/guard";
import { clearSubmittedText } from "./helpers/draft";
import { clearThen, replyHandlers, subcommands } from "./helpers/spec-handlers";
import { shutdownHandlerTui } from "./builtin-lifecycle";
import { commandConsumed, usage } from "./helpers/parse";
import type { SlashCommandSpec } from "./types";
import { agentPauseGate } from "@oh-my-pi/pi-agent-core";
import { signal } from "@oh-my-pi/pi-tui";
import type { InteractiveModeContext } from "../modes/types";
import { formatCoarseDuration } from "../modes/view-model/chrome/format";
import type { PauseWorkStatus } from "../modes/view-model/overlays/pause-screen";
import { presentFullscreen } from "../ui/apps/fullscreen";
import { PAUSE_SHEET, PauseScreen } from "../ui/overlays/panels/pause-screen";

/** Advisors with review work they can still run (not parked, yielded, or quota-paused). */
function advisorUnsettledCount(session: AgentSessionHandle): number {
	return session
		.getAdvisorStatusOverview()
		.advisors.filter(advisor => advisor.backlog > 0 && !advisor.isPaused && !advisor.yielded).length;
}

function turnIsUnsettled(session: AgentSessionHandle): boolean {
	return !session.agent.isPaused && !VibeSessionRegistry.global().isBlockedOnPausedWorkers(session);
}

/**
 * Outstanding work for the `/pause` screen. A subagent counts as a turn only
 * while it is live and neither parked nor waiting solely on pause-gated vibe
 * workers. Its task job is deduplicated against that same live set, so a
 * pre-live or stale `running` ref still counts through its job. Advisors of the
 * root and every live subagent count.
 */
function pauseWorkStatus(root: AgentSession): PauseWorkStatus {
	const registry = AgentRegistry.global();
	const liveSubagents = registry.list().filter(ref => ref.kind === "sub" && registry.isRunning(ref));
	const liveSubagentIds = new Set(liveSubagents.map(ref => ref.id));
	let unsettledTurns = Number(root.isStreaming && turnIsUnsettled(root)) + advisorUnsettledCount(root);
	for (const ref of liveSubagents) {
		if (!ref.session) continue;
		if (turnIsUnsettled(ref.session)) unsettledTurns++;
		unsettledTurns += advisorUnsettledCount(ref.session);
	}
	const unfinishedJobs =
		root
			.getAsyncJobTree({ recentLimit: 0 })
			?.running.filter(job => job.type !== "task" || job.agentId === undefined || !liveSubagentIds.has(job.agentId))
			.length ?? 0;
	return { unsettledTurns, unfinishedJobs };
}

/** How often the pause screen re-reads outstanding work. */
const PAUSE_WORK_POLL_MS = 1_000;

/**
 * Engage the global pause gate and hold the fullscreen pause screen until the
 * user resumes. No-op when the gate is already engaged. Always releases the
 * gate on the way out (including teardown throws) — a leaked pause would
 * freeze every agent in the process with no UI left to release it.
 */
async function runPauseScreen(ctx: InteractiveModeContext): Promise<void> {
	if (!agentPauseGate.pause()) return;
	try {
		const startedAt = Date.now();
		const work = signal(pauseWorkStatus(ctx.session), {
			equals: (a, b) => a.unsettledTurns === b.unsettledTurns && a.unfinishedJobs === b.unfinishedJobs,
		});
		const timer = setInterval(() => work.set(pauseWorkStatus(ctx.session)), PAUSE_WORK_POLL_MS);
		const resumed = Promise.withResolvers<void>();
		await presentFullscreen(ctx.shell, () => ({
			view: () =>
				PauseScreen({
					sessionName: ctx.sessionName,
					since: () => startedAt,
					work,
					onResume: () => resumed.resolve(),
				}),
			sheet: PAUSE_SHEET,
			done: resumed.promise,
			dispose: () => clearInterval(timer),
		}));
	} finally {
		const heldMs = agentPauseGate.resume();
		if (heldMs !== undefined) {
			ctx.showStatus(`Resumed after ${formatCoarseDuration(heldMs)} — agents are running again.`);
		}
	}
}

const permissionsInputHint = `[${APPROVAL_MODE_CYCLE.join("|")}]`;
const permissionsUsage = `Usage: /permissions ${permissionsInputHint}`;

const guardHandlers = replyHandlers("Usage: /guard [on|off|status|denials]", (args, session, _settings, tui) =>
	guardReply(args, session, tui),
);

/** TUI `/guard denials`: pick a recently blocked call to allow its identical retry once. */
async function pickGuardDenial(ctx: InteractiveModeContext): Promise<void> {
	const choices = guardDenialChoices(ctx.session);
	const answer = await ctx.showHookSelector(
		"Blocked by guard: choose a call to allow once",
		choices.map(({ label, description }) => ({ label, description })),
		undefined,
		{ kind: "user" },
	);
	const picked = choices.find(choice => choice.label === answer);
	if (picked && !ctx.session.guard.approveDenial(picked.id))
		ctx.showWarning("That call can no longer be allowed: it has left the recent denials.");
}

export const BUILTIN_CONTROL_SLASH_COMMANDS: ReadonlyArray<SlashCommandSpec> = [
	{
		name: "force",
		icon: "hammer",
		description: "Force next turn to use a specific tool",
		aliases: ["force:"],
		inlineHint: "<tool-name> [prompt]",
		allowArgs: true,
		getTuiAutocompleteDescription: runtime => {
			const count = runtime.ctx.session.getActiveToolNames().length;
			return count === 0 ? "Force: no active tools" : `Force: ${count} active tools`;
		},
		handle: async (command, runtime) => {
			const spaceIdx = command.args.indexOf(" ");
			const toolName = spaceIdx === -1 ? command.args : command.args.slice(0, spaceIdx);
			const prompt = spaceIdx === -1 ? "" : command.args.slice(spaceIdx + 1).trim();
			if (!toolName) return usage("Usage: /force:<tool-name> [prompt]", runtime);
			try {
				runtime.session.setForcedToolChoice(toolName);
			} catch (err) {
				return usage(errorMessage(err), runtime);
			}
			await runtime.output(`Next turn forced to use ${toolName}.`);
			return prompt ? { prompt } : commandConsumed();
		},
		handleTui: (command, runtime) => {
			const spaceIdx = command.args.indexOf(" ");
			const toolName = spaceIdx === -1 ? command.args : command.args.slice(0, spaceIdx);
			const prompt = spaceIdx === -1 ? "" : command.args.slice(spaceIdx + 1).trim();

			if (!toolName) {
				runtime.ctx.showError("Usage: /force:<tool-name> [prompt]");
				clearSubmittedText(runtime);
				return;
			}

			try {
				runtime.ctx.session.setForcedToolChoice(toolName);
				runtime.ctx.showStatus(`Next turn forced to use ${toolName}.`);
			} catch (error) {
				runtime.ctx.showError(errorMessage(error));
				clearSubmittedText(runtime);
				return;
			}

			clearSubmittedText(runtime);

			// If a prompt was provided, pass it through as input
			if (prompt) return { prompt };
		},
	},
	{
		name: "live",
		icon: "voice",
		description: "Start realtime voice mode (Codex or Stencil Cloud)",
		handleTui: async (_command, runtime) => {
			clearSubmittedText(runtime);
			await runtime.ctx.handleLiveCommand();
		},
	},
	{
		name: "record",
		icon: "export",
		description: "Start or stop recording this screen to a replayable file (omp play)",
		handleTui: async (_command, runtime) => {
			clearSubmittedText(runtime);
			await runtime.ctx.toggleRecording();
		},
	},
	{
		name: "pause",
		icon: "pause",
		description: "Freeze all agents (main, subagents, advisor) until resumed",
		handleTui: async (_command, runtime) => {
			clearSubmittedText(runtime);
			await runPauseScreen(runtime.ctx);
		},
	},
	{
		name: "forget-approvals",
		icon: "trash",
		description: "Forget every file and folder approval Ask and remember has recorded",
		handle: async (_command, runtime) => {
			clearApprovalGrants(runtime.settings.getAgentDir());
			await runtime.output("Remembered approvals forgotten; the next read or write asks again.");
			return commandConsumed();
		},
	},
	{
		name: "permissions",
		icon: "shield",
		description: "Show or change the approval mode for this session",
		acpInputHint: permissionsInputHint,
		subcommands: APPROVAL_MODE_CYCLE.map(name => ({ name, description: APPROVAL_MODE_NOTES[name] })),
		subcommandOptional: true,
		allowArgs: true,
		handle: async (command, runtime) => {
			const reply = permissionsReply(command.args, runtime.session, false);
			if (reply === undefined) return usage(permissionsUsage, runtime);
			await runtime.output(command.args.trim() ? reply : `${reply}\n${permissionsUsage}`);
		},
		handleTui: clearThen(async (ctx, command) => {
			const session = ctx.commandSession();
			if (!session) return;
			let { args } = command;
			if (!args.trim() && !session.approvalModePinned) {
				const current = session.approvalMode;
				const choice = await ctx.showHookSelector(
					"Choose an approval mode for this session",
					APPROVAL_MODE_CYCLE.map(mode => ({
						label: mode,
						description: `${mode === current ? "Current: " : ""}${APPROVAL_MODE_NOTES[mode]}`,
					})),
					{ initialIndex: APPROVAL_MODE_CYCLE.indexOf(current) },
					{ kind: "user" },
				);
				if (choice === undefined) return;
				args = choice;
			}

			const reply = permissionsReply(args, session, true);
			ctx.statusLine.refresh();
			if (reply === undefined) ctx.showWarning(permissionsUsage);
			else ctx.showStatus(reply, { key: "approval-mode" });
		}),
	},
	{
		name: "guard",
		icon: "shield",
		description: "Toggle guard: a second model checks risky tool calls and blocks serious harm",
		acpDescription: "Toggle guard",
		acpInputHint: "[on|off|status|denials]",
		subcommands: subcommands({
			on: "Have a second model approve or block risky tool calls for this session",
			off: "Return to the approval mode guard replaced",
			status: "Show the reviewer model and this session's review counts",
			denials: "List recently blocked calls; pick one to allow its retry once",
		}),
		subcommandOptional: true,
		allowArgs: true,
		getTuiAutocompleteDescription: runtime => `Guard: ${runtime.ctx.session.approvalMode === "guard" ? "on" : "off"}`,
		handle: guardHandlers.handle,
		handleTui: async (command, runtime) => {
			const { ctx } = runtime;
			if (command.args.trim().toLowerCase() !== "denials" || ctx.session.guard.recentDenials.length === 0) {
				await guardHandlers.handleTui!(command, runtime);
				return;
			}
			clearSubmittedText(runtime);
			await pickGuardDenial(ctx);
		},
	},
	{
		name: "quit",
		aliases: ["q"],
		icon: "power",
		description: "Quit the application",
		handleTui: shutdownHandlerTui,
	},
];
