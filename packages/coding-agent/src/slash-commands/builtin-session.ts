import { clearSubmittedText, refuseImages, restoreDetachedDraft } from "./helpers/draft";
import { markdownView, reportTextView } from "../modes/controllers/command-views";
import {
	emptyPerfReportText,
	PERF_REPORT_USAGE,
	parsePerfReportDays,
	perfSummaryLine,
	readPerfReport,
	renderPerfReportMarkdown,
} from "../perf/report";
import { cfgDevPerfSampling } from "../perf/settings";
import { PerfReportView } from "../ui/overlays/panels/perf-report";
import { nativeRendering } from "@oh-my-pi/pi-tui";
import { numberedChipLabel } from "../atoms/format";
import { isUnsafeSecretName } from "../secrets/detect";
import { normalizeSecretId } from "../secrets/id";
import { cfgSecretsEnabled, isSecretsPasteEnabled } from "../secrets/settings";
import {
	formatScheduledConfirmation,
	formatScheduledList,
	parseScheduleCommand,
	type PromptScheduler,
	resolveScheduleWhen,
} from "../session/scheduled-prompts";
import { getOAuthCredentialProvider, getOAuthProviders } from "@oh-my-pi/pi-ai/oauth";
import { openLocalAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-broker";
import { journalJudgmentUsage, resolveJudge, sharedJudgmentCache } from "../judgment";
import type { AgentSession } from "../session/agent-session";
import { isLocalAgentSession } from "../session/agent-session-handle";
import { toggleAuthAccount } from "../session/auth-account-toggle";
import { localAuthStoreDir } from "../session/auth-broker-config";
import { sanitizeDisplayLine } from "../extensibility/inventory/display-text";
import type { SessionOAuthAccountList } from "../session/agent-session-types";
import type { ResetUsageAccount } from "../modes/view-model/overlays/reset-usage-selector";
import {
	getChangelogPath,
	parseChangelog,
	parseChangelogView,
	renderChangelogEntries,
	selectChangelogEntries,
} from "../utils/changelog";
import { jobDisplayLabel } from "../async/job-label";
import { buildContextReportText } from "./helpers/context-report";
import { formatCoarseDuration } from "../modes/view-model/chrome/format";
import { shortenEmbeddedPaths } from "../utils/render-utils";
import { truncateToWidth } from "../utils/text-width";
import { buildJobTree, jobTreeGuide, jobTreeIndent } from "../modes/view-model/overlays/job-tree";
import { errorMessage, sanitizeText } from "@oh-my-pi/pi-utils";
import { handleMcpAcp } from "./helpers/mcp";
import { markdownFenceFor } from "@oh-my-pi/pi-utils/template";
import { openLocalFileInEditor } from "../modes/local-file-editor";
import { sessionModeRows } from "./helpers/session-modes";
import { commandConsumed, parseSubcommand, usage } from "./helpers/parse";
import {
	describeRedeemOutcome,
	formatResetUsageAccountLine,
	oneLine,
	resolveResetUsageTarget,
	toResetUsageAccounts,
} from "./helpers/reset-usage";
import { matchSessionPinAccounts, toSessionPinAccounts } from "./helpers/session-pin";
import { clearThen, inlineChoice, subcommands, thenClear } from "./helpers/spec-handlers";
import { launchStatsDashboard, parseStatsDashboardArgs, type StatsDashboardArgs } from "./helpers/stats-dashboard";
import { handleTodoAcp } from "./helpers/todo";
import { buildUsageReportText } from "./helpers/usage-report";
import type { ParsedSlashCommand, SlashCommandRuntime, SlashCommandSpec, TuiSlashCommandRuntime } from "./types";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { StatsNotice } from "../ui/overlays/panels/stats-notice";

const SESSION_INPUT_HINT = "[info|delete|pin [account]|unpin]";
const SESSION_USAGE = `Usage: /session ${SESSION_INPUT_HINT}`;
const AUTH_INPUT_HINT = "<disable|enable> <provider> [account]";
const AUTH_USAGE = `Usage: /auth ${AUTH_INPUT_HINT}`;
const SECRETS_USAGE =
	"Usage: /secrets [list | add [name] | rm <name> | rm #<n>]. Enter values only in the hidden prompt.";
const JOBS_USAGE = "Usage: /jobs [full|kill <id>|kill all]";
const USAGE_USAGE = "Usage: /usage [show|reset [provider/credential-id|provider/active][:credit-id]]";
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
		restoreDetachedDraft(ctx.composer, runtime.input?.richText ?? command.text);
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

/** `/usage reset [target]`: list saved rate-limit resets, or spend the one `arg` names. */
async function usageResetReply(arg: string, session: AgentSession): Promise<string> {
	let accounts: ResetUsageAccount[];
	try {
		accounts = toResetUsageAccounts(await session.listResetCredits());
	} catch (error) {
		return `Could not load saved resets: ${oneLine(errorMessage(error))}`;
	}
	if (accounts.length === 0) return "No provider accounts found. Use /login to add one.";
	if (!arg.trim()) {
		return [
			"Saved rate-limit resets:",
			...accounts.map(formatResetUsageAccountLine),
			"",
			"Spend one with `/usage reset <provider>/<credential id>` or `/usage reset <provider>/active`; name the reset with `:<credit id>` after either.",
		].join("\n");
	}
	const resolved = resolveResetUsageTarget(accounts, arg, "/usage reset");
	if ("error" in resolved) return resolved.error;
	const outcome = await session.redeemResetCredit(resolved.account.target);
	return oneLine(describeRedeemOutcome(outcome, resolved.account.label));
}

/**
 * `/jobs kill <id>|all`: cancel one running background job this session owns,
 * or every running one. Routes through the same owner-scoped
 * `AgentSession.cancelAsyncJob` the jobs sheet's `x`-to-cancel and
 * `proc://<id>/kill` use, so it can only touch jobs `/jobs` lists.
 */
function jobsKillReply(arg: string, session: AgentSession): string {
	const target = arg.trim();
	if (!target) return "Usage: /jobs kill <id>|all";
	const snapshot = session.getAsyncJobSnapshot({ recentLimit: 0 });
	if (!snapshot) return "Async background jobs are unavailable in this session.";
	if (target === "all") {
		const cancelled = snapshot.running.filter(job => session.cancelAsyncJob(job.id)).length;
		return cancelled === 0
			? "No running background jobs to cancel."
			: `Cancelled ${cancelled} background job${cancelled === 1 ? "" : "s"}.`;
	}
	const safeTarget = truncateToWidth(sanitizeText(target).replace(/\s+/g, " ").trim(), 60);
	if (!snapshot.running.some(job => job.id === target)) return `No running background job with id "${safeTarget}".`;
	return session.cancelAsyncJob(target)
		? `Cancelled background job ${safeTarget}.`
		: `Could not cancel background job ${safeTarget}.`;
}

/** `/session pin [account]`: list the current provider's stored OAuth accounts, or pin the one `arg` names. */
async function sessionPinReply(arg: string, session: AgentSession): Promise<string> {
	if (session.isStreaming) return "Cannot pin an account while the session is streaming.";
	let accountList: SessionOAuthAccountList | undefined;
	try {
		accountList = await session.listCurrentProviderOAuthAccounts();
	} catch (error) {
		return `Could not load provider accounts: ${errorMessage(error)}`;
	}
	if (!accountList) return "Select a model before pinning a provider account.";
	const { provider } = accountList;
	const providerName = getOAuthProviders().find(candidate => candidate.id === provider)?.name ?? provider;
	const accounts = toSessionPinAccounts(accountList.accounts);
	if (accounts.length === 0) {
		const source = session.modelRegistry.authStorage.keys.describe(provider, session.sessionId);
		return source
			? `No stored OAuth accounts for ${providerName}. Current auth comes from ${source}.`
			: `No stored OAuth accounts for ${providerName}. Use /login to add one.`;
	}
	const selector = arg.trim();
	if (!selector) {
		return [
			`OAuth accounts for ${providerName}:`,
			...accounts.map(account => `${account.position + 1}. ${account.label}${account.active ? " (active)" : ""}`),
			"",
			"Pin one with `/session pin <number|email|account id>`.",
		].join("\n");
	}
	const matches = matchSessionPinAccounts(accounts, selector);
	if (matches.length === 0) return `No ${providerName} account matches "${selector}".`;
	if (matches.length > 1) {
		const listed = matches.map(account => `${account.position + 1}. ${account.label}`).join(", ");
		return `"${selector}" matches multiple ${providerName} accounts: ${listed}. Use the account number.`;
	}
	const account = matches[0];
	if (!account || !session.pinCurrentProviderOAuthAccount(account.credentialId)) {
		return `${account?.label ?? selector} is no longer available to pin.`;
	}
	return `Pinned ${account.label} to this session for ${providerName}.`;
}

/** `/session unpin`: drop this session's pinned OAuth account so OMP picks the provider account again. */
async function sessionUnpinReply(session: AgentSession): Promise<string> {
	if (session.isStreaming) return "Cannot unpin an account while the session is streaming.";
	let accountList: SessionOAuthAccountList | undefined;
	try {
		accountList = await session.listCurrentProviderOAuthAccounts();
	} catch (error) {
		return `Could not load provider accounts: ${errorMessage(error)}`;
	}
	if (!accountList) return "Select a model before unpinning a provider account.";
	const { provider } = accountList;
	const providerName = getOAuthProviders().find(candidate => candidate.id === provider)?.name ?? provider;
	const pinned = toSessionPinAccounts(accountList.accounts).find(account => account.active);
	if (!session.unpinCurrentProviderOAuthAccount()) return `No ${providerName} account is pinned to this session.`;
	return pinned
		? `Unpinned ${pinned.label}; ${providerName} account selection is automatic again.`
		: `Unpinned the ${providerName} account; selection is automatic again.`;
}

/**
 * Start (or reuse) the stats dashboard for this session. The Frustration page
 * judges through this session's settings and registry; its cost lands on this
 * session's ledger.
 */
function launchSessionStatsDashboard(
	args: StatsDashboardArgs,
	owner: Pick<SlashCommandRuntime, "settings" | "session" | "sessionManager">,
) {
	const judge = resolveJudge({
		settings: owner.settings,
		registry: owner.session.modelRegistry,
		sessionModel: owner.session.model,
		sessionId: owner.session.sessionId,
		purpose: "stats_frustration",
		onUsage: journalJudgmentUsage(owner.sessionManager),
		telemetry: owner.session.agent.telemetry,
		cache: sharedJudgmentCache(),
	});
	return launchStatsDashboard(args, async () => judge);
}

/** `/jobs [full]` as plain text: one fenced block keeps the tree rails aligned. */
function renderJobsText(session: AgentSession, full: boolean): string {
	if (full) session.requestJobCaptions();
	const tree = session.getAsyncJobTree();
	if (!tree || (tree.running.length === 0 && tree.recent.length === 0)) {
		return "No background jobs running. (Background jobs run async tools — e.g. long-running bash, debug, or task subagents that would otherwise tie up a turn. They appear here while alive and briefly after (until their result is delivered; at most ~5 minutes).)";
	}
	const now = Date.now();
	const rows: string[] = [];
	for (const row of buildJobTree([...tree.running, ...tree.recent], tree.agents, tree.rootId)) {
		const guide = jobTreeGuide(row, currentTheme().symbols);
		if (row.kind === "agent") {
			rows.push(`${guide}${row.agent.id}`);
			continue;
		}
		const { job } = row;
		// A spawned subagent's task job takes the agent's id as its id and label: name it once.
		const agent = row.agent && row.agent.id !== job.id ? ` ${row.agent.id}` : "";
		rows.push(
			`${guide}[${job.id}] ${job.type} (${job.status}) — ${formatCoarseDuration((job.endTime ?? now) - job.startTime)}${agent}`,
		);
		// What the job is for leads; full mode follows it with what the command does and the whole command.
		const lines = full ? [job.intent, job.caption, job.command ?? job.label] : [jobDisplayLabel(job)];
		const indent = jobTreeIndent(row, currentTheme().symbols);
		for (const entry of lines) {
			if (!entry) continue;
			const text = shortenEmbeddedPaths(sanitizeText(entry));
			if (text === job.id) continue;
			for (const line of text.split("\n")) rows.push(`${indent}${line}`);
		}
	}
	// The fence outgrows any run inside a command.
	const body = rows.join("\n");
	const fence = markdownFenceFor(body);
	return ["Background Jobs", `Running: ${tree.running.length}`, "", `${fence}text`, body, fence].join("\n");
}

async function handleSecretsTui(command: ParsedSlashCommand, runtime: TuiSlashCommandRuntime): Promise<void> {
	const { ctx } = runtime;
	clearSubmittedText(runtime);
	const [action, name, extra] = command.args.trim().split(/\s+/, 3);
	if (
		extra !== undefined ||
		(action === "list" && name !== undefined) ||
		(action === "rm" && name === undefined) ||
		(action && action !== "list" && action !== "add" && action !== "rm")
	) {
		ctx.showWarning(SECRETS_USAGE);
		return;
	}

	try {
		if (!action || action === "list") {
			const store = await ctx.session.userSecretStore;
			const saved = store.listMeta().map(({ id }) => `  @s:${id}`);
			const lock = currentTheme().symbols.symbol("chip.secret");
			const ephemeral = (ctx.session.obfuscator?.getNamedSecrets() ?? [])
				.filter(entry => entry.ephemeral && entry.n !== undefined)
				.map(({ n }) => `  ${numberedChipLabel(lock, n)}`);
			const source = store.encrypted ? "OS keychain" : "agent.db (OS keychain unavailable)";
			const text = [
				`Storage: ${source}`,
				"Saved secrets:",
				...(saved.length ? saved : ["  None"]),
				"Session-only secrets:",
				...(ephemeral.length ? ephemeral : ["  None"]),
			].join("\n");
			ctx.showCommandReport({ title: "Secrets", body: () => reportTextView(text) });
			return;
		}

		if (action === "rm") {
			// `#<n>` is how `list` and the prompt's chips show a session-only secret.
			const sessionOnly = /^#(\d+)$/.exec(name!);
			if (sessionOnly) {
				const n = Number(sessionOnly[1]);
				const obfuscator = ctx.session.obfuscator;
				const entry = obfuscator?.getNamedSecrets().find(secret => secret.ephemeral && secret.n === n);
				if (!obfuscator || !entry) {
					ctx.showWarning(`Session-only secret #${n} not found.`);
					return;
				}
				obfuscator.removeNamedSecret(entry.id);
				ctx.invalidateSecretsAutocomplete();
				ctx.showStatus(`Removed ${numberedChipLabel(currentTheme().symbols.symbol("chip.secret"), n)}`);
				return;
			}
			const id = normalizeSecretId(name!);
			if (!id || isUnsafeSecretName(name!, "")) {
				ctx.showWarning("Invalid or unsafe secret name.");
				return;
			}
			const store = await ctx.session.userSecretStore;
			if (!store.delete(id)) {
				ctx.showWarning("Saved secret not found.");
				return;
			}
			ctx.session.obfuscator?.removeNamedSecret(id);
			ctx.invalidateSecretsAutocomplete();
			ctx.showStatus(`Removed @s:${id}`);
			return;
		}

		if (!isSecretsPasteEnabled(cfgSecretsEnabled.get(ctx.settings))) {
			ctx.showWarning("Secret protection is disabled. Change secrets.enabled to add a secret.");
			return;
		}
		const rawName =
			name ??
			(await ctx.showHookInput("Name for the secret", "e.g. stripe-api-key", { secret: true }, { kind: "user" }));
		if (rawName === undefined) return;
		const id = normalizeSecretId(rawName);
		if (!id || isUnsafeSecretName(rawName, "")) {
			ctx.showWarning("Invalid or unsafe secret name.");
			return;
		}
		const value = await ctx.showHookInput("Secret value", undefined, { secret: true }, { kind: "user" });
		if (value === undefined) return;
		if (!value) {
			ctx.showWarning("A secret value cannot be empty.");
			return;
		}
		if (id === normalizeSecretId(value) || isUnsafeSecretName(rawName, value)) {
			ctx.showWarning("The name resembles a secret value. Choose a different name.");
			return;
		}
		const store = await ctx.session.userSecretStore;
		if (store.has(id) && store.get(id) !== value) {
			const confirmed = await ctx.showHookConfirm(
				"Overwrite secret?",
				`Replace the saved value for @s:${id}?`,
				undefined,
				{ kind: "user" },
			);
			if (!confirmed) return;
		}
		store.set(id, value);
		ctx.invalidateSecretsAutocomplete();
		try {
			await ctx.session.registerNamedSecret(id, value);
		} catch {
			ctx.showWarning("Secret saved, but it could not be activated in this session.");
			return;
		}
		if (!store.encrypted) ctx.showWarning("Saved in agent.db (OS keychain unavailable).");
		ctx.showStatus(`Saved @s:${id}`);
	} catch {
		ctx.showWarning("Could not access saved secrets.");
	}
}

export const BUILTIN_SESSION_SLASH_COMMANDS: ReadonlyArray<SlashCommandSpec> = [
	{
		name: "secrets",
		icon: "lock",
		description: "Manage saved and session secrets (list, add, rm)",
		subcommands: subcommands({
			list: "List saved and session-only secrets",
			add: "Save a secret using hidden input",
			rm: ["Remove a saved secret, or a session-only one by its number", "<name>|#<n>"],
		}),
		subcommandOptional: true,
		allowArgs: true,
		handleTui: handleSecretsTui,
	},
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
		inline: true,
		icon: "todo",
		description: "View or modify the agent's todo list",
		acpDescription: "Manage todos",
		acpInputHint: "<subcommand>",
		subcommands: subcommands({
			edit: "Open todos in $EDITOR (Markdown round-trip)",
			copy: inlineChoice("Copy todos as Markdown to clipboard"),
			expand: inlineChoice("Show every phase and task in the HUD"),
			collapse: inlineChoice("Restore the bounded HUD preview"),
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
		inline: true,
		icon: "session",
		description: "Session management commands",
		acpDescription: "Show or configure the current session",
		acpInputHint: SESSION_INPUT_HINT,
		subcommands: subcommands({
			info: inlineChoice("Show session info and stats"),
			delete: "Delete current session and return to selector",
			pin: ["Pin a stored OAuth account to the current provider for this session", "[account]"],
			unpin: "Unpin the current provider's account so it is selected automatically again",
		}),
		allowArgs: true,
		handle: async (command, runtime) => {
			const { session, sessionManager } = runtime;
			const { verb, rest } = parseSubcommand(command.args);
			if (!verb || (verb === "info" && !rest)) {
				await runtime.output(
					[
						`Session: ${session.sessionId}`,
						...(session.sessionName ? [`Title: ${session.sessionName}`] : []),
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
			if (verb === "unpin" && !rest) {
				await runtime.output(await sessionUnpinReply(session));
				return;
			}
			if (verb !== "delete" || rest) return usage(SESSION_USAGE, runtime);
			if (session.isStreaming) return usage("Cannot delete the session while streaming.", runtime);
			const sessionFile = sessionManager.getSessionFile();
			if (!sessionFile) return usage("No session file to delete (in-memory session).", runtime);
			// Detach the live agent before deleting its file; the next prompt must
			// belong to a fresh session with a valid header and no old history.
			// `drop` deletes the old file and keeps the successor lazy, so deleting
			// never leaves an empty session behind.
			try {
				if (!(await session.newSession({ drop: true }))) return usage("Session deletion cancelled.", runtime);
			} catch (err) {
				return usage(`Failed to start a new session: ${errorMessage(err)}`, runtime);
			}
			try {
				// `drop` only logs a failed delete; retry here to report it (ENOENT is success).
				await sessionManager.dropSession(sessionFile);
			} catch (err) {
				return usage(
					`Started new session ${session.sessionId}, but failed to delete ${sessionFile}: ${errorMessage(err)}`,
					runtime,
				);
			}
			await runtime.output(
				`Session deleted: ${sessionFile}. New session: ${session.sessionId} (${session.sessionFile}).`,
			);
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
			else if (verb === "unpin" && !rest) {
				ctx.showStatus(await sessionUnpinReply(ctx.session));
				ctx.statusLine.refresh();
			} else if (!verb || (verb === "info" && !rest)) await ctx.handleSessionCommand();
			else ctx.showStatus(SESSION_USAGE);
			clearSubmittedText(runtime);
		},
	},
	{
		name: "auth",
		description: "Disable or re-enable a stored OAuth account",
		acpInputHint: AUTH_INPUT_HINT,
		subcommands: subcommands({
			disable: ["Take one account out of the provider pool", "<provider> [account]"],
			enable: ["Return one manually disabled account to the provider pool", "<provider> [account]"],
		}),
		allowArgs: true,
		handle: async (command, runtime) => {
			const { verb, rest } = parseSubcommand(command.args);
			const [provider, selector] = rest.match(/^(\S+)(?:\s+([\s\S]+))?$/)?.slice(1) ?? [];
			if ((verb !== "disable" && verb !== "enable") || !provider) return usage(AUTH_USAGE, runtime);
			const credentials = runtime.session.modelRegistry.authStorage;
			const dir = await localAuthStoreDir(credentials, getOAuthCredentialProvider(provider));
			if (!dir) return usage("Run omp auth on the host that stores the provider credentials.", runtime);
			try {
				const store = await openLocalAuthCredentialStore(dir);
				try {
					const result = await toggleAuthAccount(store, verb, provider, selector, "/auth");
					if (result.changed) await credentials.credentials.poll();
					if (runtime.report && result.message.includes("\n")) runtime.report("Provider accounts", result.message);
					else await runtime.output(result.message);
					if (selector && !result.changed) return commandConsumed({ failed: true });
				} finally {
					store.close();
				}
			} catch (error) {
				return usage(`Could not update provider account: ${sanitizeDisplayLine(errorMessage(error))}`, runtime);
			}
		},
	},
	{
		name: "jobs",
		inline: true,
		icon: "jobs",
		description: "Show async background jobs status",
		acpDescription: "Show background jobs",
		acpInputHint: "[full|kill <id>|kill all]",
		subcommands: subcommands({
			full: inlineChoice("Show full, untruncated command lines"),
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
			else await ctx.handleJobsCommand({ full: verb === "full" });
		}),
	},
	{
		name: "usage",
		inline: true,
		icon: "gauge",
		description: "Show provider usage and limits",
		acpDescription: "Show token usage",
		acpInputHint: "[show|reset [provider/credential-id|provider/active][:credit-id]]",
		subcommands: subcommands({
			show: inlineChoice("Show provider usage and limits"),
			reset: ["Spend a saved provider rate-limit reset", "[provider/credential-id|provider/active][:credit-id]"],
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
				await runtime.output((await launchSessionStatsDashboard(parsed, runtime)).message);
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
			const session = ctx.commandSession();
			if (!session) return;
			try {
				const result = await launchSessionStatsDashboard(parsed, {
					session,
					settings: session.settings,
					sessionManager: session.sessionManager,
				});
				ctx.presentCommandOutput(() => StatsNotice({ message: result.message, url: result.url }));
			} catch (error) {
				ctx.showError(`Stats dashboard failed: ${errorMessage(error)}`);
			}
		},
	},
	{
		name: "perf",
		inline: true,
		icon: "gauge",
		description: "Show the CPU sampling report: top CPU eaters and worst stalls",
		inlineHint: "[days]",
		allowArgs: true,
		handle: async (command, runtime) => {
			const days = parsePerfReportDays(command.args);
			if (days === undefined) return usage(PERF_REPORT_USAGE, runtime);
			const report = await readPerfReport(days);
			await runtime.output(renderPerfReportMarkdown(report, cfgDevPerfSampling.get(runtime.settings)));
		},
		handleTui: thenClear(async (ctx, command) => {
			const days = parsePerfReportDays(command.args);
			if (days === undefined) {
				ctx.showStatus(PERF_REPORT_USAGE);
				return;
			}
			const report = await readPerfReport(days);
			if (!report) {
				ctx.showStatus(emptyPerfReportText(cfgDevPerfSampling.get(ctx.settings)));
				return;
			}
			const markdown = renderPerfReportMarkdown(report, true);
			ctx.showCommandReport({
				title: "CPU sampling",
				head: perfSummaryLine(report),
				body: () => () => (nativeRendering() ? PerfReportView({ report }) : markdownView(markdown)),
			});
		}),
	},
	{
		name: "changelog",
		inline: true,
		icon: "news",
		description: "Show changelog entries",
		acpDescription: "Show changelog",
		acpInputHint: "[full|last [N]]",
		subcommands: subcommands({
			full: inlineChoice("Show complete changelog"),
			last: inlineChoice("Show the last N releases (default 1)", "[N]"),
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
		inline: true,
		icon: "keyboard",
		description: "Show all keyboard shortcuts",
		handleTui: thenClear(ctx => ctx.handleHotkeysCommand()),
	},
	{
		name: "tools",
		inline: true,
		icon: "tools",
		description: "Show tools currently visible to the agent",
		acpDescription: "Show available tools",
		getTuiAutocompleteDescription: runtime => {
			const session = runtime.ctx.viewSession;
			if (!isLocalAgentSession(session)) return undefined;
			const active = session.getActiveToolNames().length;
			const all = session.getAllToolNames().length;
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
		inline: true,
		icon: "context",
		description: "Browse context usage and detailed content",
		acpDescription: "Show context usage",
		getTuiAutocompleteDescription: runtime => {
			const usage = runtime.ctx.viewSession.getContextUsage();
			if (!usage) return "Context: unavailable";
			return `Context: ${Math.round(usage.percent)}% (${usage.tokens.toLocaleString()}/${usage.contextWindow.toLocaleString()})`;
		},
		handle: async (_command, runtime) => {
			await runtime.output(await buildContextReportText(runtime));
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
		description: "Rewind to a previous message, keeping the old path as a branch",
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
