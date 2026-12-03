import { clearSubmittedText, refuseImages, restoreDetachedDraft } from "./helpers/draft";
import { reportTextView } from "../modes/controllers/command-views";
import {
	formatScheduledConfirmation,
	formatScheduledList,
	parseScheduleCommand,
	type PromptScheduler,
	resolveScheduleWhen,
} from "../session/scheduled-prompts";
import { getOAuthProviders } from "@oh-my-pi/pi-ai/oauth";
import {
	getChangelogPath,
	parseChangelog,
	parseChangelogView,
	renderChangelogEntries,
	selectChangelogEntries,
} from "../utils/changelog";
import { buildContextReportText } from "./helpers/context-report";
import { errorMessage } from "@oh-my-pi/pi-utils";
import { handleMcpAcp } from "./helpers/mcp";
import { openLocalFileInEditor } from "../modes/local-file-editor";
import { sessionModeRows } from "./helpers/session-modes";
import { commandConsumed, parseSubcommand, usage } from "./helpers/parse";
import { jobsKillReply, renderJobsText } from "./helpers/jobs-text";
import { usageResetReply } from "./helpers/reset-usage";
import { deleteCurrentSession } from "./helpers/session-delete";
import { sessionPinReply } from "./helpers/session-pin";
import { clearThen, subcommands, thenClear } from "./helpers/spec-handlers";
import { launchSessionStats, parseStatsDashboardArgs } from "./helpers/stats-dashboard";
import { handleTodoAcp } from "./helpers/todo";
import { buildUsageReportText } from "./helpers/usage-report";
import type { ParsedSlashCommand, SlashCommandRuntime, SlashCommandSpec, TuiSlashCommandRuntime } from "./types";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { StatsNotice } from "../ui/overlays/panels/stats-notice";

const SESSION_INPUT_HINT = "[info|delete|pin [account]]";
const SESSION_USAGE = `Usage: /session ${SESSION_INPUT_HINT}`;
const JOBS_USAGE = "Usage: /jobs [full|kill <id>|kill all]";
const USAGE_USAGE = "Usage: /usage [show|reset [provider/credential-id|provider/active]]";
const SCHEDULE_INPUT_HINT = "<2h30m|14:05|reset> <prompt>";
const SCHEDULE_USAGE = `Usage: /schedule ${SCHEDULE_INPUT_HINT}, /schedule [list] or /schedule cancel <id>|all`;
/** Longest `/schedule reset` waits on a usage refresh before answering from what it already knows. */
const SCHEDULE_RESET_LOOKUP_MS = 10_000;

/** `/schedule cancel <id>|all`. */
function scheduleCancelReply(target: string, scheduler: PromptScheduler): string {
	if (target === "all") {
		const count = scheduler.cancelAll();
		return count === 0
			? "No scheduled prompts to cancel."
			: `Cancelled ${count} scheduled prompt${count === 1 ? "" : "s"}.`;
	}
	const id = Number(target.replace(/^#/, ""));
	if (!target || !Number.isSafeInteger(id)) return "Usage: /schedule cancel <id>|all";
	return scheduler.cancel(id)
		? `Cancelled scheduled prompt #${id}.`
		: `No scheduled prompt #${id}; /schedule lists them.`;
}

/**
 * `/schedule`: list, cancel, or schedule the prompt written after the time. A prompt that
 * cannot be scheduled stays in the editor so a long draft is never lost to a typo in the time.
 */
async function handleScheduleTui(command: ParsedSlashCommand, runtime: TuiSlashCommandRuntime): Promise<void> {
	const { ctx } = runtime;
	const scheduler = ctx.session.scheduledPrompts;
	const parsed = parseScheduleCommand(command.args);
	if (parsed.kind === "list") {
		clearSubmittedText(runtime);
		const text = formatScheduledList(scheduler.prompts, Date.now());
		if (scheduler.prompts.length === 0) ctx.showStatus(text);
		else ctx.showCommandReport({ title: "Scheduled prompts", body: () => reportTextView(text) });
		return;
	}
	if (parsed.kind === "cancel") {
		clearSubmittedText(runtime);
		ctx.showStatus(scheduleCancelReply(parsed.target, scheduler));
		return;
	}
	if (refuseImages(command, runtime)) return;
	// Submitting already took the draft out of the editor; newer typing stays after it.
	const keepDraft = (message: string): void => {
		restoreDetachedDraft(ctx.composer, command.text);
		ctx.showWarning(message);
	};
	if (!parsed.text) {
		keepDraft(`Write the prompt after the time, on the same or following lines. ${SCHEDULE_USAGE}`);
		return;
	}
	const when = await resolveScheduleWhen(parsed.when, Date.now(), () =>
		ctx.session.resolveRateLimitResetAt(AbortSignal.timeout(SCHEDULE_RESET_LOOKUP_MS)),
	);
	if ("message" in when) {
		keepDraft(when.message);
		return;
	}
	clearSubmittedText(runtime);
	const prompt = scheduler.add(parsed.text, when.dueAt);
	ctx.showStatus(formatScheduledConfirmation(prompt, Date.now()));
}

export const BUILTIN_SESSION_SLASH_COMMANDS: ReadonlyArray<SlashCommandSpec> = [
	{
		name: "schedule",
		icon: "history",
		description: "Send a prompt later: after a duration, at a time, or when the rate limit resets",
		subcommands: subcommands({
			list: "List scheduled prompts",
			cancel: ["Cancel a scheduled prompt", "<id>|all"],
		}),
		subcommandOptional: true,
		allowArgs: true,
		getTuiAutocompleteDescription: runtime => {
			const count = runtime.ctx.session.scheduledPrompts.prompts.length;
			return count === 0 ? undefined : `Scheduled: ${count}`;
		},
		handleTui: handleScheduleTui,
	},
	{
		name: "todo",
		icon: "todo",
		description: "View or modify the agent's todo list",
		acpDescription: "Manage todos",
		acpInputHint: "<subcommand>",
		subcommands: subcommands({
			edit: "Open todos in $EDITOR (Markdown round-trip)",
			copy: "Copy todos as Markdown to clipboard",
			expand: "Show every phase and task in the HUD",
			collapse: "Restore the bounded HUD preview",
			export: ["Write todos as Markdown to a file (default: TODO.md)", "[<path>]"],
			import: ["Replace todos from a Markdown file (default: TODO.md)", "[<path>]"],
			append: ["Append a task; phase fuzzy-matched or auto-created", "[<phase>] <task...>"],
			start: ["Mark task in_progress (fuzzy-matched)", "<task>"],
			done: ["Mark task/phase/all completed (fuzzy-matched)", "[<task|phase>]"],
			drop: ["Mark task/phase/all abandoned (fuzzy-matched)", "[<task|phase>]"],
			rm: ["Remove task/phase/all (fuzzy-matched)", "[<task|phase>]"],
		}),
		allowArgs: true,
		getTuiAutocompleteDescription: runtime => {
			const tasks = runtime.ctx.todoPhases.flatMap(phase => phase.tasks);
			if (tasks.length === 0) return "Todos: none";
			const count = (status: string) => tasks.filter(task => task.status === status).length;
			const inProgress = count("in_progress");
			return `Todos: ${count("pending") + inProgress} open (${inProgress} in progress, ${count("completed")} done)`;
		},
		handle: handleTodoAcp,
		handleTui: thenClear((ctx, command) => ctx.handleTodoCommand(command.args)),
	},
	{
		name: "session",
		aliases: ["omp"],
		icon: "session",
		description: "Session management commands",
		acpDescription: "Show or configure the current session",
		acpInputHint: SESSION_INPUT_HINT,
		subcommands: subcommands({
			info: "Show session info and stats",
			delete: "Delete current session and return to selector",
			pin: ["Pin a stored OAuth account to the current provider for this session", "[account]"],
		}),
		allowArgs: true,
		handle: async (command, runtime) => {
			const { session, sessionManager } = runtime;
			const { verb, rest } = parseSubcommand(command.args);
			if (!verb || (verb === "info" && !rest)) {
				await runtime.output(
					[
						`Session: ${session.sessionId}`,
						`Title: ${session.sessionName}`,
						`CWD: ${runtime.cwd}`,
						...sessionModeRows(session).map(([label, value]) => `${label}: ${value}`),
					].join("\n"),
				);
				return;
			}
			if (verb === "pin") {
				await runtime.output(await sessionPinReply(rest, session));
				return;
			}
			if (verb !== "delete" || rest) return usage(SESSION_USAGE, runtime);
			const outcome = await deleteCurrentSession(session, sessionManager);
			if (outcome.kind === "error") return usage(outcome.message, runtime);
			await runtime.output(outcome.message);
		},
		handleTui: async (command, runtime) => {
			const { ctx } = runtime;
			const { verb, rest } = parseSubcommand(command.args);
			if (verb === "delete" && !rest) {
				clearSubmittedText(runtime);
				await ctx.handleSessionDeleteCommand();
				return;
			}
			if (verb === "pin" && rest) {
				ctx.showStatus(await sessionPinReply(rest, ctx.session));
				ctx.statusLine.refresh();
			} else if (verb === "pin") await ctx.showSessionPinSelector();
			else if (!verb || (verb === "info" && !rest)) await ctx.handleSessionCommand();
			else ctx.showStatus(SESSION_USAGE);
			clearSubmittedText(runtime);
		},
	},
	{
		name: "jobs",
		icon: "jobs",
		description: "Show async background jobs status",
		acpDescription: "Show background jobs",
		acpInputHint: "[full|kill <id>|kill all]",
		subcommands: subcommands({
			full: "Show full, untruncated command lines",
			kill: ["Cancel a running background job", "<id>|all"],
		}),
		allowArgs: true,
		getTuiAutocompleteDescription: runtime => {
			const snapshot = runtime.ctx.session.getAsyncJobSnapshot({ recentLimit: 5 });
			if (!snapshot || (snapshot.running.length === 0 && snapshot.recent.length === 0)) return "Jobs: none";
			return `Jobs: ${snapshot.running.length} running, ${snapshot.recent.length} recent`;
		},
		handle: async (command, runtime) => {
			const { verb, rest } = parseSubcommand(command.args);
			if (verb === "kill") await runtime.output(jobsKillReply(rest, runtime.session));
			else if (rest || (verb && verb !== "full")) return usage(JOBS_USAGE, runtime);
			else await runtime.output(renderJobsText(runtime.session, verb === "full"));
		},
		handleTui: thenClear(async (ctx, command) => {
			const { verb, rest } = parseSubcommand(command.args);
			if (verb === "kill") ctx.showStatus(jobsKillReply(rest, ctx.session));
			else if (rest || (verb && verb !== "full")) ctx.showStatus(JOBS_USAGE);
			// A tray host shows the jobs in its glance: the keys go there.
			else if (verb || !ctx.focusFleet()) await ctx.handleJobsCommand({ full: verb === "full" });
		}),
	},
	{
		name: "usage",
		icon: "gauge",
		description: "Show provider usage and limits",
		acpDescription: "Show token usage",
		acpInputHint: "[show|reset [provider/credential-id|provider/active]]",
		subcommands: subcommands({
			show: "Show provider usage and limits",
			reset: ["Spend a saved provider rate-limit reset", "[provider/credential-id|provider/active]"],
		}),
		allowArgs: true,
		handle: async (command, runtime) => {
			const { verb, rest } = parseSubcommand(command.args);
			if (!verb || (verb === "show" && !rest)) await runtime.output(await buildUsageReportText(runtime));
			else if (verb === "reset") await runtime.output(await usageResetReply(rest, runtime.session));
			else return usage(USAGE_USAGE, runtime);
		},
		handleTui: thenClear(async (ctx, command) => {
			const { verb, rest } = parseSubcommand(command.args);
			if (!verb || (verb === "show" && !rest)) await ctx.handleUsageCommand();
			else if (verb === "reset" && rest) ctx.showStatus(await usageResetReply(rest, ctx.session));
			else if (verb === "reset") await ctx.showResetUsageSelector();
			else ctx.showStatus(USAGE_USAGE);
		}),
	},
	{
		name: "stats",
		icon: "stats",
		description: "Launch the local stats dashboard",
		inlineHint: "[--port <port>] [--host <host>]",
		allowArgs: true,
		handle: async (command, runtime) => {
			const parsed = parseStatsDashboardArgs(command.args);
			if ("error" in parsed) return usage(parsed.error, runtime);
			await runtime.output("Syncing session files...");
			try {
				await runtime.output((await launchSessionStats(parsed, runtime)).message);
			} catch (error) {
				await runtime.output(`Stats dashboard failed: ${errorMessage(error)}`);
				// Mark the failure like `usage()` does, for hosts that report a
				// failed builtin (print mode does not dispatch `/stats`).
				return commandConsumed({ failed: true });
			}
		},
		handleTui: async (command, runtime) => {
			const ctx = runtime.ctx;
			ctx.composer.setText("");
			const parsed = parseStatsDashboardArgs(command.args);
			if ("error" in parsed) {
				ctx.showStatus(parsed.error);
				return;
			}
			try {
				const result = await launchSessionStats(parsed, ctx);
				ctx.presentCommandOutput(() => StatsNotice({ message: result.message, url: result.url }));
			} catch (error) {
				ctx.showError(`Stats dashboard failed: ${errorMessage(error)}`);
			}
		},
	},
	{
		name: "changelog",
		icon: "news",
		description: "Show changelog entries",
		acpDescription: "Show changelog",
		acpInputHint: "[full|last [N]]",
		subcommands: subcommands({
			full: "Show complete changelog",
			last: ["Show the last N releases (default 1)", "[N]"],
		}),
		allowArgs: true,
		handle: async (command, runtime) => {
			const view = parseChangelogView(command.args);
			if ("error" in view) return usage(view.error, runtime);
			const entries = selectChangelogEntries(await parseChangelog(getChangelogPath()), view);
			await runtime.output(
				entries.length === 0 ? "No changelog entries found." : renderChangelogEntries(entries).markdown,
			);
		},
		handleTui: thenClear((ctx, command) => ctx.handleChangelogCommand(command.args)),
	},
	{
		name: "hotkeys",
		icon: "keyboard",
		description: "Show all keyboard shortcuts",
		handleTui: thenClear(ctx => ctx.handleHotkeysCommand()),
	},
	{
		name: "tools",
		icon: "tools",
		description: "Show tools currently visible to the agent",
		acpDescription: "Show available tools",
		getTuiAutocompleteDescription: runtime => {
			const active = runtime.ctx.session.getActiveToolNames().length;
			const all = runtime.ctx.session.getAllToolNames().length;
			return all === 0 ? "Tools: none available" : `Tools: ${active} active / ${all} available`;
		},
		handle: async (_command, runtime) => {
			const active = runtime.session.getActiveToolNames();
			const all = runtime.session.getAllToolNames();
			if (all.length === 0) {
				await runtime.output("No tools are available.");
				return;
			}
			const lines = all.map(name => `${active.includes(name) ? "*" : "-"} ${name}`);
			for (const mounted of runtime.session.getToolCommandEntries()) lines.push(`~ ${mounted.name}`);
			await runtime.output(lines.join("\n"));
		},
		handleTui: thenClear(ctx => ctx.handleToolsCommand()),
	},
	{
		name: "context",
		icon: "context",
		description: "Browse context usage and detailed content",
		acpDescription: "Show context usage",
		getTuiAutocompleteDescription: runtime => {
			const usage = runtime.ctx.session.getContextUsage();
			if (!usage) return "Context: unavailable";
			return `Context: ${Math.round(usage.percent)}% (${usage.tokens.toLocaleString()}/${usage.contextWindow.toLocaleString()})`;
		},
		handle: async (_command, runtime) => {
			await runtime.output(buildContextReportText(runtime));
		},
		handleTui: thenClear(ctx => ctx.handleContextCommand()),
	},
	{
		name: "extensions",
		aliases: ["status"],
		icon: "extension",
		description: "Open Extension Control Center dashboard",
		handleTui: thenClear(ctx => ctx.showExtensionsDashboard()),
	},
	{
		name: "agents",
		icon: "agents",
		description: "Open the agents hub (per-agent model, prewalk, and advisor)",
		handleTui: thenClear(ctx => ctx.showAgentsDashboard()),
	},
	{
		name: "git",
		icon: "branch",
		description: "Open the git UI (split diff viewer, staging, commit composer)",
		inlineHint: "[revision]",
		allowArgs: true,
		handleTui: thenClear((ctx, command) => ctx.showGitUi(command.args.trim() || undefined)),
	},
	{
		name: "local",
		icon: "pencil",
		description: "Open a session local:// file in $EDITOR (picker when no name given)",
		inlineHint: "[name]",
		allowArgs: true,
		handleTui: clearThen((ctx, command) => openLocalFileInEditor(ctx, command.args)),
	},
	{
		name: "hub",
		aliases: ["subagents"],
		icon: "agents",
		description: "Open the live Agent Hub (subagents, including finished ones)",
		// A tray host shows the fleet over time on its Tape in place of the hub.
		handleTui: thenClear(ctx => {
			if (!ctx.openFleetTape()) ctx.showAgentHub({ initialSection: "activity" });
		}),
	},
	{
		name: "branch",
		aliases: ["rewind"],
		icon: "branch",
		description: "Rewind to a previous message in a new session, keeping this one unchanged",
		handleTui: clearThen(ctx => ctx.showUserMessageSelector()),
	},
	{
		name: "fork",
		icon: "branch",
		description: "Fork this session, or open it in a multiplexer pane or window",
		subcommands: subcommands({
			pane: "Open the fork in a new terminal pane",
			window: "Open the fork in a new multiplexer window",
			tab: "Alias for window",
		}),
		subcommandOptional: true,
		allowArgs: true,
		handleTui: clearThen(async (ctx, command) => {
			const args = command.args.trim().toLowerCase();
			if (!args) return ctx.handleForkCommand();
			const placement = args === "pane" ? "pane" : args === "window" || args === "tab" ? "window" : undefined;
			if (placement) await ctx.handleForkCommand(placement);
			else ctx.showError("Usage: /fork [pane|window|tab]");
		}),
	},
	{
		name: "tree",
		icon: "tree",
		description: "Navigate session tree (switch branches)",
		handleTui: clearThen(ctx => ctx.showTreeSelector()),
	},
	{
		name: "login",
		icon: "signIn",
		description: "Login with OAuth provider",
		inlineHint: "[provider|redirect URL]",
		allowArgs: true,
		getTuiAutocompleteDescription: runtime =>
			runtime.ctx.oauthManualInput.hasPending()
				? `Login: waiting for ${runtime.ctx.oauthManualInput.pendingProviderId ?? "OAuth"} callback`
				: "Login: choose provider",
		handleTui: thenClear((ctx, command) => {
			const manualInput = ctx.oauthManualInput;
			const args = command.args.trim();
			const provider = args ? getOAuthProviders().find(candidate => candidate.id === args) : undefined;
			if (args && !provider) {
				// Not a provider id: a pasted redirect URL for the pending login.
				if (manualInput.submit(args)) ctx.showStatus("OAuth callback received; completing login…");
				else ctx.showWarning("No OAuth login is waiting for a manual callback.");
				return;
			}
			if (manualInput.hasPending()) {
				const pending = manualInput.pendingProviderId;
				ctx.showWarning(
					`OAuth login already in progress${pending ? ` for ${pending}` : ""}. Paste the redirect URL with /login <url>.`,
				);
			} else if (provider) void ctx.showOAuthSelector("login", provider.id);
			else void ctx.showOAuthSelector("login");
		}),
	},
	{
		name: "logout",
		icon: "signOut",
		description: "Logout from OAuth provider",
		inlineHint: "[provider]",
		allowArgs: true,
		handleTui: thenClear((ctx, command) => {
			const providerId = command.args.trim();
			if (!providerId) void ctx.showOAuthSelector("logout");
			else if (getOAuthProviders().some(provider => provider.id === providerId)) {
				void ctx.showOAuthSelector("logout", providerId);
			} else ctx.showWarning(`Unknown OAuth provider: ${providerId}`);
		}),
	},
	{
		name: "mcp",
		icon: "mcp",
		description: "Manage MCP servers (add, list, remove, test)",
		acpDescription: "Manage MCP servers",
		inlineHint: "<subcommand>",
		subcommands: subcommands({
			add: ["Add a new MCP server", "<name> [--scope project|user] [--url <url>] [-- <command...>]"],
			list: "List all configured MCP servers",
			remove: ["Remove an MCP server", "<name> [--scope project|user]"],
			test: ["Test connection to a server", "<name>"],
			reauth: ["Reauthorize OAuth for a server", "<name>"],
			unauth: ["Remove OAuth auth from a server", "<name>"],
			enable: ["Enable an MCP server", "<name>"],
			disable: ["Disable an MCP server", "<name>"],
			reconnect: ["Reconnect to a specific MCP server", "<name>"],
			reload: "Force reload MCP runtime tools",
			resources: "List available resources from connected servers",
			prompts: "List available prompts from connected servers",
			notifications: "Show notification capabilities and subscriptions",
			help: "Show help message",
		}),
		allowArgs: true,
		handle: handleMcpAcp,
		handleTui: clearThen((ctx, command) => ctx.handleMCPCommand(command.text)),
	},
];
