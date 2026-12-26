import { clearSubmittedText, refuseImages, restoreDetachedDraft, runWithDetachedDraft } from "./helpers/draft";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import {
	CompactionCancelledError,
	ManualCompactionNoOpError,
	prepareCompaction,
} from "@oh-my-pi/pi-agent-core/compaction";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { errorMessage, logger, setProjectDir } from "@oh-my-pi/pi-utils";
import { type CwdRescopeOptions, rescopeSessionToCwd } from "../session/cwd-rescope";
import { memoryStatsUnavailableMessage, resolveMemoryBackend } from "../memory-backend";
import type { InteractiveModeContext } from "../modes/types";
import { continuesConversation } from "../modes/utils/conversation-position";
import { feedback } from "../modes/view-model/chrome/status-notice";
import {
	COMPACT_MODES,
	findCompactMode,
	formatShakeSummary,
	type ParsedCompactArgs,
	parseCompactArgs,
	resolveMethodSettings,
	type ShakeMode,
} from "../session/compaction";
import { resolveModelCompactionSettings } from "../session/model-compaction-threshold";
import { isInterruptReason, USER_INTERRUPT_LABEL } from "../session/messages";
import { compactionLabel } from "../session/compaction/labels";
import { completedCompactionMethod } from "../session/compaction/presentation";
import { saveLocalHandoff } from "../session/compaction/local-handoff";
import type { SessionEntry } from "../session/session-entries";
import type { SessionManager } from "../session/session-manager";
import { resolveResumableSession, resolveResumeTarget } from "../session/session-listing";
import { announceSessionMove, isEmptySession } from "../session/session-move-notice";
import { toggleSessionPin, unpinSession } from "../session/session-pins";
import {
	cleanSourceCheckoutIfConfigured,
	createSessionWorktree,
	defaultSessionWorktreeBranch,
	formatSessionWorktreeSummary,
	runSessionWorktreeHook,
} from "../session/session-worktree";
import type { SessionWorktree } from "../worktree/backend";
import { resolveToCwd } from "../tools/path-utils";
import { commandConsumed, usage } from "./helpers/parse";
import { reloadTargetHoldsChange } from "./helpers/reload-state";
import { clearThen, subcommands, thenClear } from "./helpers/spec-handlers";
import { handleSshAcp } from "./helpers/ssh";
import { DEBUG_TOOLS } from "../debug/menu";
import type { ReloadOutcome } from "../session/agent-session-types";
import type {
	ParsedSlashCommand,
	SlashCommandResult,
	SlashCommandRuntime,
	SlashCommandSpec,
	TuiSlashCommandRuntime,
} from "./types";

function parseCompactionCommand(
	command: ParsedSlashCommand,
): (ParsedCompactArgs & { fork?: boolean }) | { error: string } {
	const parsed: ParsedCompactArgs | { error: string } =
		command.name === "handoff"
			? { mode: "handoff", instructions: command.args || undefined }
			: parseCompactArgs(command.args);
	if ("error" in parsed || parsed.mode !== "handoff") return parsed;
	const focus = parsed.instructions?.trim() ?? "";
	if (/^--(?:fork\s+--local|local\s+--fork|fork\s+--fork)(?:\s|$)/.test(focus)) {
		return { error: "Use /handoff --fork [focus] or /handoff --local separately." };
	}
	if (!/^--fork(?:\s|$)/.test(focus)) return parsed;
	return { mode: "handoff", fork: true, instructions: focus.slice("--fork".length).trim() || undefined };
}

/** A failed summary leaves the intact fork active. Never fall back to compacting the source. */
async function handoffInFork(ctx: InteractiveModeContext, instructions?: string): Promise<void> {
	const { session } = ctx;
	if (ctx.viewSession !== session || session.isBusyForSnapshot || session.isSessionTransitioning) {
		ctx.showWarning("Use /handoff --fork in the idle main session.");
		return;
	}
	if (!session.sessionFile || !session.model) {
		ctx.showWarning("Select a model and save this session before /handoff --fork.");
		return;
	}
	// A short transcript can contain multiple messages but fit inside the retained tail.
	// Use the same cut as handoff before creating a new session on disk.
	const settings = resolveMethodSettings(resolveModelCompactionSettings(session.settings, session.model), "handoff");
	const entries = session.sessionManager.getModelBranch();
	if (
		entries.filter(entry => entry.type === "message").length < 2 ||
		!prepareCompaction(entries, settings, session.model)
	) {
		ctx.showWarning("Nothing to hand off yet. No fork created.");
		return;
	}
	const parent = session.sessionId;
	try {
		if (!(await session.fork(undefined, { requireIdle: true }))) {
			ctx.showWarning("Fork cancelled or unavailable. Handoff skipped.");
			return;
		}
	} catch (error) {
		ctx.showError(`Handoff skipped: ${errorMessage(error)}`);
		return;
	}
	// A switch hook may have moved the view or started another turn.
	if (
		ctx.session !== session ||
		ctx.viewSession !== session ||
		session.isBusyForSnapshot ||
		session.sessionId === parent ||
		session.sessionManager.getHeader()?.parentSession !== parent
	) {
		ctx.showWarning(`Session changed during the fork. Handoff skipped. Original: /resume ${parent}`);
		return;
	}
	ctx.statusLine.refresh();
	ctx.showStatus(`Session forked. Return to the original with /resume ${parent}`);
	await ctx.handleCompactCommand(instructions, "handoff");
}

async function localHandoffNotice(
	branch: readonly SessionEntry[],
	cwd: string,
	manager: SessionManager,
): Promise<string> {
	const file = await saveLocalHandoff(branch, cwd, manager);
	if (!file) return "No recorded task to hand off.";
	return `Local handoff: ${file}\nReview it, then use /new in the same workspace and attach that file. No model was called; the original session is unchanged.`;
}

/** `/compact`'s ACP input hint naming `modes`; `available-commands.ts` narrows it to the modes a session can run. */
export function compactInputHint(modes: readonly { name: string }[]): string {
	return `[${modes.map(mode => mode.name).join("|")}] [focus]`;
}

async function handleCompact(command: ParsedSlashCommand, runtime: SlashCommandRuntime): Promise<SlashCommandResult> {
	if (command.name === "handoff" && command.args.trim() === "--local") {
		await runtime.output(
			await localHandoffNotice(runtime.sessionManager.getBranchView(), runtime.cwd, runtime.sessionManager),
		);
		return commandConsumed();
	}
	const parsed = parseCompactionCommand(command);
	if ("error" in parsed) return usage(parsed.error, runtime);
	if (parsed.fork) return usage("/handoff --fork requires the interactive TUI.", runtime);
	let failed = false;
	const run = async (): Promise<void> => {
		const before = runtime.session.getContextUsage?.()?.tokens;
		const { mode, instructions } = parsed;
		let result;
		try {
			result = await runtime.session.compact(
				instructions,
				runtime.signal ? { mode, signal: runtime.signal } : mode ? { mode } : undefined,
			);
		} catch (err) {
			// Don't append an out-of-turn notice after the host already reported its interrupt.
			if (err instanceof CompactionCancelledError && (isInterruptReason(err.cause) || runtime.signal?.aborted)) {
				return;
			}
			if (err instanceof ManualCompactionNoOpError) {
				await runtime.output(err.message);
				return;
			}
			const label = compactionLabel(mode, "pending");
			failed = true;
			if (err instanceof CompactionCancelledError) {
				await runtime.output(
					err.message === "Compaction cancelled" ? `${label} cancelled` : `${label} cancelled: ${err.message}`,
				);
				return;
			}
			const message = errorMessage(err);
			logger.error("Compaction failed", { error: message });
			await runtime.output(`${label} failed: ${message}`);
			return;
		}
		const after = runtime.session.getContextUsage?.()?.tokens;
		const label = compactionLabel(completedCompactionMethod(result, mode), "done");
		await runtime.output(
			before == null || after == null
				? `${label}.`
				: `${label}. Tokens: ${before} -> ${after} (saved ${before - after}).`,
		);
	};
	if (runtime.runCommandInBackground) {
		runtime.runCommandInBackground(run);
		return;
	}
	await run();
	return commandConsumed({ failed });
}

async function handleCompactTui(command: ParsedSlashCommand, runtime: TuiSlashCommandRuntime): Promise<void> {
	const parsed = parseCompactionCommand(command);
	if (!("error" in parsed) && parsed.mode === "handoff" && refuseImages(command, runtime)) return;
	clearSubmittedText(runtime);
	if ("error" in parsed) {
		runtime.ctx.showWarning(parsed.error);
		return;
	}
	const { ctx } = runtime;
	const origin = runtime.followUp;
	// A switch still applying (or rolling back) decides which conversation is live.
	if (origin && ctx.session.isSessionTransitioning) await ctx.session.waitForSessionTransition();
	if (origin && !continuesConversation(ctx.sessionManager, origin)) {
		restoreDetachedDraft(
			ctx.composer,
			runtime.input?.richText ?? command.text,
			runtime.input?.images,
			runtime.input?.imageLinks,
		);
		ctx.showWarning(`Conversation changed before /${command.name} ran; returned it to the editor`);
		return;
	}
	if (command.name === "handoff" && command.args.trim() === "--local") {
		const viewed = ctx.viewSession.sessionManager;
		ctx.showStatus(await localHandoffNotice(viewed.getBranch(), viewed.getCwd(), ctx.sessionManager));
		return;
	}
	if (parsed.fork) return handoffInFork(ctx, parsed.instructions);
	if (parsed.mode && findCompactMode(parsed.mode)?.background) {
		// Background compaction doesn't hold the submission slot or its follow-ups.
		void ctx.handleCompactCommand(parsed.instructions, parsed.mode);
	} else if (origin && ctx.session.isStreaming) {
		ctx.yieldCompaction = {
			...origin,
			text: command.text,
			...runtime.input,
			instructions: parsed.instructions,
			mode: parsed.mode,
		};
		ctx.updatePendingMessagesDisplay();
		ctx.showStatus(
			`${compactionLabel(parsed.mode, "pending", currentTheme().symbols)} queued for when the agent yields`,
			feedback.state,
		);
		ctx.runYieldCompaction();
	} else {
		await ctx.handleCompactCommand(parsed.instructions, parsed.mode);
	}
}

export const shutdownHandlerTui = (
	_command: ParsedSlashCommand,
	runtime: TuiSlashCommandRuntime,
): SlashCommandResult => {
	clearSubmittedText(runtime);
	void runtime.ctx.shutdown();
	return commandConsumed();
};

/** Text after the command name, verbatim (unlike `args`, which a `:` separator may have split). */
function commandText(command: ParsedSlashCommand): string {
	return command.text.slice(`/${command.name}`.length).trim();
}

/** TUI handler for a command that takes its whole draft, images included; an unsent draft returns to the editor. */
function wholeDraftHandler(
	run: (ctx: InteractiveModeContext, text: string, images: ImageContent[] | undefined) => Promise<boolean>,
): SlashCommandSpec["handleTui"] {
	return (command, runtime) =>
		runWithDetachedDraft(command, runtime, () => run(runtime.ctx, commandText(command), runtime.input?.images), {
			restoreText: true,
		});
}

/** TUI handler for a text-only command: a draft with images is refused and returned to the editor. */
function textOnlyHandler(
	run: (ctx: InteractiveModeContext, text: string) => Promise<void>,
): SlashCommandSpec["handleTui"] {
	return async (command, runtime) => {
		if (refuseImages(command, runtime)) return;
		const text = commandText(command);
		clearSubmittedText(runtime);
		await run(runtime.ctx, text);
	};
}

/** TUI handler for a relocation command: record it in history, then hand the path to `run`. */
function relocateHandler(
	run: (ctx: InteractiveModeContext, arg: string | undefined) => Promise<unknown>,
): SlashCommandSpec["handleTui"] {
	return async (command, runtime) => {
		runtime.ctx.composer.addToHistory(command.text, runtime.input?.richText);
		clearSubmittedText(runtime);
		await run(runtime.ctx, command.args || undefined);
	};
}

/** Parse the `/shake` subcommand into a {@link ShakeMode}; empty defaults to elide. */
function parseShakeMode(args: string): ShakeMode | { error: string } {
	const verb = args.trim().toLowerCase();
	if (verb === "" || verb === "elide") return "elide";
	if (verb === "images" || verb === "thinking") return verb;
	return { error: `Unknown /shake mode "${verb}". Use elide, images, or thinking.` };
}

/** The session's workspace directories, the working directory first and marked as such. */
function workspaceDirectoryLines(runtime: SlashCommandRuntime): string[] {
	return [
		`${runtime.sessionManager.getCwd()} (working directory)`,
		...runtime.sessionManager.getAdditionalDirectories(),
	];
}

/** Format the session's workspace directories (cwd + additional) for display. */
function formatWorkspaceDirectories(runtime: SlashCommandRuntime, note?: string): string {
	const lines = ["Workspace directories:", ...workspaceDirectoryLines(runtime).map(d => `  ${d}`)];
	return note ? `${note}\n${lines.join("\n")}` : lines.join("\n");
}

/** Fail unless `resolved` is an existing directory. */
async function requireDirectory(resolved: string, runtime: SlashCommandRuntime): Promise<SlashCommandResult | false> {
	try {
		if (!(await fs.stat(resolved)).isDirectory()) return usage(`Not a directory: ${resolved}`, runtime);
	} catch {
		return usage(`Directory does not exist: ${resolved}`, runtime);
	}
	return false;
}

/**
 * A path as pasted from a shell or Finder's "Copy as Pathname": one pair of
 * enclosing quotes goes, and outside Windows (where `\` separates) every
 * backslash escape (`Mobile\ Documents`, `iCloud\~md\~obsidian`) is the
 * character it escapes.
 */
export function shellPathArg(arg: string): string {
	const trimmed = arg.trim();
	const quote = trimmed[0];
	if ((quote === '"' || quote === "'") && trimmed.length > 1 && trimmed.endsWith(quote)) {
		return trimmed.slice(1, -1);
	}
	return process.platform === "win32" ? trimmed : trimmed.replace(/\\(.)/g, "$1");
}

/** `/add-dir` and `/remove-dir`: change the session's additional workspace directories and refresh the prompt. */
function workspaceDirectoryHandler(verb: "add" | "remove"): SlashCommandSpec["handle"] {
	const add = verb === "add";
	return async (command, runtime) => {
		const { session, sessionManager } = runtime;
		if (session.isStreaming) return usage(`Cannot ${verb} a directory while streaming.`, runtime);
		if (!command.args) {
			return usage(
				add ? formatWorkspaceDirectories(runtime, "Usage: /add-dir <path>") : "Usage: /remove-dir <path>",
				runtime,
			);
		}
		const resolved = resolveToCwd(shellPathArg(command.args), runtime.cwd);
		if (add) {
			const missing = await requireDirectory(resolved, runtime);
			if (missing) return missing;
		} else if (resolved === path.resolve(runtime.cwd)) {
			return usage("Cannot remove the working directory; use /move to change it.", runtime);
		}
		let changed: string | null;
		try {
			changed = add
				? await sessionManager.addWorkspaceDirectory(resolved)
				: await sessionManager.removeWorkspaceDirectory(resolved);
		} catch (err) {
			return usage(errorMessage(err), runtime);
		}
		if (changed === null) {
			await runtime.output(add ? `Already in the workspace: ${resolved}` : `Not a workspace directory: ${resolved}`);
			return;
		}
		await session.proposeHeadRefresh();
		await runtime.output(formatWorkspaceDirectories(runtime, `${add ? "Added" : "Removed"} ${changed}.`));
	};
}

/** Re-scope the process to `cwd`; returns the memory warning for the caller to report once the move settled. */
async function rescopeHeadlessToCwd(
	runtime: SlashCommandRuntime,
	cwd: string,
	options?: CwdRescopeOptions,
): Promise<string | undefined> {
	setProjectDir(cwd);
	const memoryWarning = await rescopeSessionToCwd(runtime.session, runtime.settings, cwd, options);
	await runtime.refreshCommands?.();
	return memoryWarning;
}

/** A move rollback failed: re-align the workspace to wherever the session ended up and report it. */
async function reportFailedRollback(runtime: SlashCommandRuntime, rollbackError: unknown): Promise<SlashCommandResult> {
	const actual = runtime.sessionManager.getCwd();
	let memoryWarning: string | undefined;
	try {
		memoryWarning = await rescopeHeadlessToCwd(runtime, actual, { restore: true });
	} catch {
		await runtime.output(
			`Move failed and rollback failed: ${errorMessage(rollbackError)} (failed to re-align workspace to ${actual}; process remains at source while session is at ${actual})`,
		);
		await runtime.session.dispose();
		return commandConsumed();
	}
	const result = await usage(
		`Move failed and rollback failed: ${errorMessage(rollbackError)} (workspace remains at ${actual})`,
		runtime,
	);
	if (memoryWarning) await runtime.output(memoryWarning);
	return result;
}

/**
 * Relocate the headless session to the existing directory `resolvedPath`, rolling back on failure;
 * returns a result only when the move did not complete. The memory warning is reported once the
 * move or its rollback settled, so a failed delivery cannot roll back a committed move.
 */
async function relocateHeadlessSession(
	runtime: SlashCommandRuntime,
	resolvedPath: string,
): Promise<SlashCommandResult | undefined> {
	try {
		await runtime.settings.flush();
	} catch (err) {
		return usage(`Failed to save pending settings: ${errorMessage(err)}`, runtime);
	}
	const previousState = runtime.sessionManager.captureState();
	try {
		await runtime.session.moveSession(resolvedPath);
	} catch (err) {
		return usage(`Move failed: ${errorMessage(err)}`, runtime);
	}
	try {
		setProjectDir(resolvedPath);
	} catch (err) {
		try {
			await runtime.sessionManager.rollbackMove(previousState);
		} catch (rollbackError) {
			return reportFailedRollback(runtime, rollbackError);
		}
		return usage(`Move failed: ${errorMessage(err)}`, runtime);
	}
	let memoryWarning: string | undefined;
	let failure: SlashCommandResult | undefined;
	try {
		memoryWarning = await rescopeHeadlessToCwd(runtime, resolvedPath);
	} catch (err) {
		try {
			await runtime.sessionManager.rollbackMove(previousState);
			memoryWarning = await rescopeHeadlessToCwd(runtime, previousState.cwd, { restore: true });
		} catch (rollbackError) {
			return reportFailedRollback(runtime, rollbackError);
		}
		failure = await usage(`Move failed: ${errorMessage(err)}`, runtime);
	}
	if (!failure) {
		await runtime.notifyConfigChanged?.();
		await runtime.notifyTitleChanged?.();
	}
	if (memoryWarning) await runtime.output(memoryWarning);
	return failure;
}

/** Session id `/pin` and `/unpin` act on (the argument's match, else the active session), or the usage result. */
async function resolvePinTarget(
	command: ParsedSlashCommand,
	runtime: SlashCommandRuntime,
	verb: "pin" | "unpin",
): Promise<string | SlashCommandResult> {
	const sessionArg = command.args.trim();
	if (sessionArg) {
		const match = await resolveResumableSession(sessionArg, runtime.cwd, runtime.sessionManager.getSessionDir(), {
			allowGlobalFallback: true,
		});
		return match ? match.session.id : usage(`Session "${sessionArg}" not found.`, runtime);
	}
	return runtime.sessionManager.getSessionId() || usage(`No active session to ${verb}.`, runtime);
}

/** `/memory` in ACP mode; the TUI has its own controller. */
async function handleMemory(command: ParsedSlashCommand, runtime: SlashCommandRuntime): Promise<SlashCommandResult> {
	const { session, settings, cwd } = runtime;
	const verb = (command.args.trim().split(/\s+/)[0] ?? "").toLowerCase() || "view";
	const backend = await resolveMemoryBackend(settings);
	const agentDir = settings.getAgentDir();
	switch (verb) {
		case "view": {
			const payload = await backend.buildDeveloperInstructions(agentDir, cwd, settings, session);
			await runtime.output(payload || "Memory payload is empty.");
			return;
		}
		case "clear":
		case "reset":
			await backend.clear(agentDir, cwd, session);
			await session.forceHeadFold();
			await runtime.output("Memory cleared.");
			return;
		case "enqueue":
		case "rebuild":
		case "sync":
			await backend.enqueue(agentDir, cwd, session);
			await runtime.output(verb === "sync" ? "Memory consolidation ran." : "Memory consolidation enqueued.");
			return;
		case "queue": {
			const payload = await backend.queuePreview?.({ agentDir, cwd, session });
			await runtime.output(payload ?? `Memory queue is not available for the ${backend.id} backend.`);
			return;
		}
		case "stats":
		case "diagnose": {
			const hook = verb === "stats" ? backend.stats : backend.diagnose;
			const payload = await hook?.(agentDir, cwd, session);
			await runtime.output(payload ?? memoryStatsUnavailableMessage(backend.id, verb));
			return;
		}
		case "mm":
			return usage(
				"Mental-model maintenance via /memory mm is unsupported in ACP mode; use the hindsight HTTP API directly.",
				runtime,
			);
		default:
			return usage("Usage: /memory <view|stats|diagnose|clear|reset|enqueue|rebuild|queue|sync>", runtime);
	}
}

/**
 * `/reload [tree] [keep]`. A main session first runs the host's plugin reload (plugin roots, task
 * agents, file commands, TUI MCP servers) and restarts its extensions; a subagent reloads only its
 * own skills and commands. Then the head folds now, or with `keep` waits for the next allowed fold so
 * the prompt cache survives. `tree` repeats this on every live subagent below the session.
 */
async function handleReload(command: ParsedSlashCommand, runtime: SlashCommandRuntime): Promise<SlashCommandResult> {
	const words = new Set(command.args.trim().toLowerCase().split(/\s+/).filter(Boolean));
	const tree = words.delete("tree");
	const keepCache = words.delete("keep");
	if (words.size > 0) return usage("Usage: /reload [tree] [keep]", runtime);
	const { session } = runtime;
	const main = session.agentKind !== "sub";
	if (main && session.reloadWouldWait) {
		await runtime.output("Reload queued; it runs once the agent yields.");
		if (!runtime.keepTurnOpenUntilIdle) {
			// Not awaited: a host clears its composer when a command returns, and the user keeps typing meanwhile.
			const run = async (): Promise<void> => {
				try {
					await applyReload(runtime, main, keepCache, tree);
				} catch (error) {
					await runtime.output(`Reload failed: ${errorMessage(error)}`);
				}
			};
			if (runtime.runCommandInBackground) runtime.runCommandInBackground(run);
			else void run();
			return commandConsumed();
		}
	}
	return applyReload(runtime, main, keepCache, tree);
}

/** Runs a parsed `/reload` and reports it. */
async function applyReload(
	runtime: SlashCommandRuntime,
	main: boolean,
	keepCache: boolean,
	tree: boolean,
): Promise<SlashCommandResult> {
	const { session } = runtime;
	const { head, errors }: ReloadOutcome = main
		? await session.reloadAll(() => runtime.reloadPlugins(true), keepCache)
		: { head: await session.reloadContext(keepCache), errors: [] };
	let summary = "Reloaded; the model already has the current context.";
	if (keepCache && session.headChangeHeld) {
		summary =
			head === "carried"
				? "Reloaded. Tool changes apply with the next request; the rest is held for the warm prompt cache until `/reload`."
				: "Reloaded. Changes are held for the warm prompt cache; `/reload` applies them now.";
	} else if (head === "carried") {
		summary = "Reloaded. Tool changes follow the cached prompt, so the cache is kept.";
	} else if (head === "folded") {
		summary = keepCache
			? "Reloaded. Changes apply with the next request."
			: "Reloaded. The next request rewrites the cached prompt (one cache break).";
	}
	const lines = [summary];
	if (tree) {
		const result = await session.reloadSubagents(keepCache);
		const failed = result.failed.length > 0 ? `; failed: ${result.failed.join(", ")}` : "";
		const changedNote = keepCache ? "" : ` (${result.changed} changed)`;
		lines.push(
			result.reloaded + result.failed.length === 0
				? "No live subagents to reload."
				: `Reloaded ${result.reloaded} subagent${result.reloaded === 1 ? "" : "s"}${changedNote}${failed}.`,
		);
	}
	if (errors.length > 0) {
		const paths = errors.map(({ path }) => path).join(", ");
		lines.push(`Failed to load, so any previous version stays in use (details in the log): ${paths}`);
		return usage(lines.join("\n"), runtime);
	}
	await runtime.output(lines.join("\n"));
}

/** `/rename [title]` in ACP mode: set the typed title, or generate one (in the background when the host supports it). */
async function handleRename(command: ParsedSlashCommand, runtime: SlashCommandRuntime): Promise<void> {
	const { session, sessionManager } = runtime;
	const runRename = async (): Promise<void> => {
		const sessionId = sessionManager.getSessionId();
		const titleSignal = session.titleGenerationSignal;
		let titleRevision = sessionManager.titleRevision;
		const isCurrent = () =>
			runtime.session === session &&
			runtime.sessionManager === sessionManager &&
			!runtime.signal?.aborted &&
			// An interrupt cancels a generated title; a typed one applies regardless.
			!(titleSignal.aborted && !command.args) &&
			sessionManager.getSessionId() === sessionId &&
			sessionManager.titleRevision === titleRevision;
		try {
			const generation = session.renameTitle(command.args, runtime.signal);
			titleRevision = sessionManager.titleRevision;
			const title = await generation;
			if (!isCurrent() || title === undefined) return;
			if (!title) {
				await runtime.output("Could not generate a session title. Use /rename <title> to set one.");
				return;
			}
			const persistence = sessionManager.setSessionName(title, "user");
			titleRevision = sessionManager.titleRevision;
			const ok = await persistence;
			if (!isCurrent()) return;
			if (!ok) {
				await runtime.output("Session name not changed (a user-set name takes precedence).");
				return;
			}
			await runtime.notifyTitleChanged?.();
			if (!isCurrent()) return;
			await runtime.output(`Session renamed to ${title}.`);
		} catch (err) {
			if (!isCurrent()) return;
			if (command.args || !runtime.runCommandInBackground) throw err;
			await runtime.output(`Rename failed: ${errorMessage(err)}`);
		}
	};
	if (!command.args && runtime.runCommandInBackground) runtime.runCommandInBackground(runRename);
	else await runRename();
}

export const BUILTIN_LIFECYCLE_SLASH_COMMANDS: ReadonlyArray<SlashCommandSpec> = [
	{
		name: "ssh",
		icon: "host",
		description: "Manage SSH hosts (add, list, remove)",
		acpDescription: "Manage SSH connections",
		inlineHint: "<subcommand>",
		subcommands: subcommands({
			add: [
				"Add an SSH host",
				"<name> --host <host> [--user <user>] [--port <port>] [--key <keyPath>] [--scope project|user]",
			],
			list: "List all configured SSH hosts",
			remove: ["Remove an SSH host", "<name> [--scope project|user]"],
			help: "Show help message",
		}),
		allowArgs: true,
		handle: handleSshAcp,
		handleTui: clearThen((ctx, command) => ctx.handleSSHCommand(command.text)),
	},
	{
		name: "new",
		icon: "plus",
		description: "Start a new session",
		handleTui: clearThen(ctx => ctx.handleNewCommand()),
	},
	{
		name: "fresh",
		icon: "restart",
		description: "Reset provider stream state without changing the local transcript",
		getTuiAutocompleteDescription: runtime =>
			runtime.ctx.session.isStreaming ? "Fresh: unavailable while streaming" : "Fresh: ready",
		handle: async (_command, runtime) => {
			const result = runtime.session.freshSession();
			const pruned = result?.closedProviderSessions;
			await runtime.output(
				result
					? `Fresh provider session started (${pruned} ${pruned === 1 ? "provider state" : "provider states"} pruned).`
					: "Wait for the current response to finish or abort it before refreshing provider state.",
			);
		},
		handleTui: clearThen(ctx => ctx.handleFreshCommand()),
	},
	{
		name: "clear",
		icon: "eraser",
		description: "Clear the conversation context in place, keeping the session",
		getTuiAutocompleteDescription: runtime =>
			runtime.ctx.session.isStreaming ? "Clear: unavailable while streaming" : "Clear: drop context, keep session",
		handleTui: clearThen(ctx => ctx.handleResetContextCommand()),
	},
	{
		name: "delete",
		icon: "trash",
		description: "Delete the current session and start a new one",
		handleTui: clearThen(ctx => ctx.handleDeleteCommand()),
	},
	{
		name: "compact",
		icon: "compress",
		description: "Manually compact the session context",
		acpDescription: "Compact the conversation",
		subcommands: COMPACT_MODES.map(mode => ({
			name: mode.name,
			description: mode.description,
			usage: mode.rejectsFocus ? undefined : "[focus]",
		})),
		acpInputHint: compactInputHint(COMPACT_MODES),
		allowArgs: true,
		getTuiAutocompleteDescription: runtime => {
			const usage = runtime.ctx.session.getContextUsage();
			return usage ? `Compact: context ${Math.round(usage.percent)}% used` : "Compact: context unavailable";
		},
		handle: handleCompact,
		handleTui: handleCompactTui,
	},
	{
		name: "reload",
		aliases: ["refresh"],
		icon: "restart",
		description:
			"Reload extensions and everything that reaches the context (prompt files, rules, skills, agents, commands, MCP) and apply it now; may break the prompt cache once",
		acpDescription: "Reload extensions and context sources and apply them now (`keep` keeps the prompt cache)",
		subcommands: subcommands({
			tree: "Also reload every live subagent below this session",
			keep: "Reload without breaking the prompt cache; tools update now where possible, the rest at the next prompt refresh",
		}),
		acpInputHint: "[tree] [keep]",
		allowArgs: true,
		getTuiAutocompleteDescription: runtime =>
			reloadTargetHoldsChange(runtime)
				? "Reload: changes held to fold; /reload applies them now"
				: "Reload: nothing held to fold; picks up disk edits",
		handle: handleReload,
	},
	{
		name: "shake",
		icon: "vibrate",
		description: "Drop heavy content from context (tool results, large blocks)",
		acpDescription: "Shake heavy content out of the conversation context",
		subcommands: subcommands({
			elide: "Strip tool results + large blocks (default)",
			images: "Strip image blocks",
			thinking: "Drop all thinking blocks",
		}),
		acpInputHint: "[elide|images|thinking]",
		allowArgs: true,
		handle: async (command, runtime) => {
			const mode = parseShakeMode(command.args);
			if (typeof mode !== "string") return usage(mode.error, runtime);
			const result = await runtime.session.shake(mode);
			const label = compactionLabel(result.usedSpotlight ? "spotlight" : "shake", "done");
			await runtime.output(formatShakeSummary(result, label));
		},
		handleTui: clearThen(async (ctx, command) => {
			const mode = parseShakeMode(command.args);
			if (typeof mode === "string") await ctx.handleShakeCommand(mode);
			else ctx.showWarning(mode.error);
		}),
	},
	{
		name: "handoff",
		icon: "handoff",
		description: "Compact with a handoff summary, or export a model-free continuation brief with --local",
		inlineHint: "[--local | --fork [focus] | focus instructions]",
		allowArgs: true,
		handle: handleCompact,
		handleTui: handleCompactTui,
	},
	{
		name: "resume",
		icon: "history",
		description: "Resume a different session",
		inlineHint: "[session id|@claude|@codex|@agy]",
		allowArgs: true,
		handleTui: clearThen(async (ctx, command) => {
			const sessionArg = command.args.trim();
			if (sessionArg === "@claude" || sessionArg === "@codex" || sessionArg === "@agy") {
				ctx.showSessionSelector(sessionArg === "@claude" ? "claude" : sessionArg === "@codex" ? "codex" : "agy");
				return;
			}
			if (!sessionArg) {
				ctx.showSessionSelector();
				return;
			}
			const target = await resolveResumeTarget(
				sessionArg,
				ctx.sessionManager.getCwd(),
				ctx.sessionManager.getSessionDir(),
				{ allowGlobalFallback: true },
			);
			if (!target) {
				ctx.showError(`Session "${sessionArg}" not found`);
				return;
			}
			try {
				await ctx.handleResumeSession(target.session.path, { continuation: target.continuation });
			} catch (error) {
				// The picker reports a failed switch itself; `/resume <id>` has no picker.
				ctx.showError(error instanceof Error ? error.message : String(error));
			}
		}),
	},
	{
		name: "pin",
		icon: "pin",
		description: "Pin or unpin a session at the top of the resume list",
		inlineHint: "[session id]",
		allowArgs: true,
		handle: async (command, runtime) => {
			const sessionId = await resolvePinTarget(command, runtime, "pin");
			if (typeof sessionId !== "string") return sessionId;
			const pinned = await toggleSessionPin(sessionId);
			await runtime.notifySessionPinChanged?.(sessionId, pinned);
			await runtime.output(pinned ? "Session pinned to the top of the resume list." : "Session unpinned.");
		},
	},
	{
		name: "unpin",
		icon: "pin",
		description: "Unpin a session from the top of the resume list",
		inlineHint: "[session id]",
		allowArgs: true,
		handle: async (command, runtime) => {
			const sessionId = await resolvePinTarget(command, runtime, "unpin");
			if (typeof sessionId !== "string") return sessionId;
			const wasPinned = await unpinSession(sessionId);
			await runtime.notifySessionPinChanged?.(sessionId, false);
			await runtime.output(wasPinned ? "Session unpinned." : "Session is not pinned.");
		},
	},
	{
		name: "btw",
		icon: "question",
		description: "Ask a side question, or browse this session's BTW history",
		inlineHint: "[question]",
		allowArgs: true,
		handleTui: wholeDraftHandler((ctx, question, images) => ctx.handleBtwCommand(question, images)),
	},
	{
		name: "tan",
		icon: "rocket",
		description: "Run a full background agent on tangential work",
		inlineHint: "<work>",
		allowArgs: true,
		handleTui: wholeDraftHandler((ctx, work, images) => ctx.handleTanCommand(work, images)),
	},
	{
		name: "omfg",
		icon: "rule",
		description: "Forge a TTSR rule from a complaint to stop a recurring behavior",
		inlineHint: "<complaint>",
		allowArgs: true,
		handleTui: textOnlyHandler((ctx, complaint) => ctx.handleOmfgCommand(complaint)),
	},
	{
		name: "cleanse",
		icon: "stethoscope",
		description: "Detect and fix project diagnostics with weighted parallel subagents",
		inlineHint: "[request] [--all]",
		allowArgs: true,
		handleTui: textOnlyHandler((ctx, args) => ctx.handleCleanseCommand(args)),
	},
	{
		name: "retry",
		icon: "redo",
		description: "Retry the last failed agent turn",
		handle: async (_command, runtime) => {
			if (runtime.session.isStreaming) {
				return usage("Wait for the current response to finish or abort it before retrying.", runtime);
			}
			if (!(await runtime.session.retry())) return usage("Nothing to retry.", runtime);
			await runtime.output("Retrying the last failed turn.");
			// `retry()` only schedules the continuation as a post-prompt task. ACP's prompt
			// turn owns the event subscription, so it must stay open across the retried turn
			// or the whole turn is swallowed; RPC and TUI omit the hook (they stream through
			// their own subscription, and blocking their queue would strand an `abort`).
			await runtime.keepTurnOpenUntilIdle?.();
			// A real agent turn is now scheduled: RPC hosts must not treat this as local-only work.
			return commandConsumed({ agentInvoked: true });
		},
		// The viewed session, like Alt+R: a focused subagent retries its own failed turn.
		handleTui: thenClear(async ctx => {
			if (!(await ctx.viewSession.retry())) ctx.showStatus("Nothing to retry");
		}),
	},
	{
		name: "debug",
		inline: true,
		icon: "bug",
		description: "Open debug tools selector",
		subcommands: DEBUG_TOOLS.map(tool => ({
			name: tool.id,
			description: tool.detail,
			inline: "inline" in tool ? tool.inline : undefined,
		})),
		allowArgs: true,
		// `/debug <tool>` runs that tool; bare `/debug` opens the menu.
		handleTui: thenClear((ctx, command) => {
			const tool = command.args.trim();
			return tool ? ctx.runDebugTool(tool) : ctx.showDebugSelector();
		}),
	},
	{
		name: "memory",
		icon: "memory",
		description: "Inspect and operate memory maintenance",
		acpDescription: "Manage memory",
		acpInputHint: "<subcommand>",
		subcommands: subcommands({
			view: "Show current memory injection payload",
			stats: "Show memory backend statistics",
			diagnose: "Run memory backend diagnostics",
			queue: "Show pending memory deltas awaiting consolidation",
			sync: "Run memory consolidation now",
			clear: "Clear persisted memory data and artifacts",
			reset: "Alias for clear",
			enqueue: "Enqueue memory consolidation maintenance",
			rebuild: "Alias for enqueue",
			"mm list": "List mental models on the active bank",
			"mm show": "Show one mental model (id required)",
			"mm refresh": "Refresh auto-refresh models bank-wide, or one model by id",
			"mm history": "Diff the change history of a mental model",
			"mm seed": "Create any built-in mental models that are missing",
			"mm delete": "Delete a mental model from the bank (id required)",
			"mm reload": "Re-pull the cached <mental_models> block",
		}),
		allowArgs: true,
		handle: handleMemory,
		handleTui: clearThen((ctx, command) => ctx.handleMemoryCommand(command.text)),
	},
	{
		name: "rename",
		icon: "pencil",
		description: "Rename the current session (omit title to generate)",
		inlineHint: "[title]",
		allowArgs: true,
		handle: handleRename,
		handleTui: clearThen(async (ctx, command) => {
			const session = ctx.commandSession();
			if (!session) return;
			const { sessionManager } = session;
			const sessionId = sessionManager.getSessionId();
			// `renameTitle` resolves undefined for a generated title an interrupt cancelled.
			const generation = session.renameTitle(command.args.trim());
			const titleRevision = sessionManager.titleRevision;
			const title = await generation;
			if (
				ctx.viewSession !== session ||
				sessionManager.getSessionId() !== sessionId ||
				sessionManager.titleRevision !== titleRevision ||
				title === undefined
			)
				return;
			if (title) await ctx.handleRenameCommand(title);
			else ctx.showStatus("Could not generate a session title. Use /rename <title> to set one.");
		}),
	},
	{
		name: "move",
		aliases: ["cd"],
		icon: "folderMove",
		description: "Move the current session to a different directory",
		acpDescription: "Move the current session to a different directory",
		inlineHint: "[<path>]",
		allowArgs: true,
		handle: async (command, runtime) => {
			if (!command.args) return usage("Usage: /move <path>", runtime);
			const fromCwd = runtime.sessionManager.getCwd();
			const quiet = isEmptySession(runtime.session);
			const resolvedPath = resolveToCwd(command.args, runtime.cwd);
			const missing = await requireDirectory(resolvedPath, runtime);
			if (missing) return missing;
			// A turn still running would keep issuing tool calls against the directory
			// being left, so stop it first; the paused drain keeps its withdrawn
			// messages from restarting a turn in the old cwd while the move lands.
			if (runtime.session.isStreaming) {
				await runtime.session.withQueueDrainPaused(() => runtime.session.abort({ reason: USER_INTERRUPT_LABEL }));
			}
			const failure = await relocateHeadlessSession(runtime, resolvedPath);
			if (failure) return failure;
			const cwd = runtime.sessionManager.getCwd();
			// Neither a move to the directory the session already ran in nor one of an empty session
			// records a notice.
			if (cwd !== fromCwd && !quiet) await announceSessionMove(runtime.session, { fromCwd, cwd });
			await runtime.output(`Moved to ${cwd}.`);
		},
		handleTui: relocateHandler((ctx, arg) => ctx.handleMoveCommand(arg)),
	},
	{
		name: "wt",
		aliases: ["worktree"],
		icon: "folderMove",
		description: "Move this session into a new worktree, changes included",
		acpDescription: "Move this session into a new worktree, changes included",
		inlineHint: "[<branch>]",
		allowArgs: true,
		handle: async (command, runtime) => {
			const branch = command.args.trim() || defaultSessionWorktreeBranch();
			const sourceCwd = runtime.sessionManager.getCwd();
			// Creating the worktree and cleaning the source checkout rewrite the directory a
			// running turn works in, so stop it first; the paused drain keeps its withdrawn
			// messages from restarting a turn in the source checkout while the move lands.
			if (runtime.session.isStreaming) {
				await runtime.session.withQueueDrainPaused(() => runtime.session.abort({ reason: USER_INTERRUPT_LABEL }));
			}
			let worktree: SessionWorktree;
			try {
				worktree = await createSessionWorktree(sourceCwd, runtime.settings, branch, {
					session: runtime.sessionManager.getSessionId(),
				});
			} catch (err) {
				return usage(`Worktree creation failed: ${errorMessage(err)}`, runtime);
			}
			const failure = await relocateHeadlessSession(runtime, worktree.path);
			if (failure) return failure;
			const cwd = runtime.sessionManager.getCwd();
			if (cwd !== sourceCwd) await announceSessionMove(runtime.session, { fromCwd: sourceCwd, cwd });
			const cleanup = await cleanSourceCheckoutIfConfigured(sourceCwd, runtime.settings);
			if (cleanup.errorMessage !== undefined) {
				await runtime.output(
					`Warning: Worktree created, but cleaning source checkout failed: ${cleanup.errorMessage}`,
				);
			}
			await runtime.output(formatSessionWorktreeSummary(worktree, cleanup.cleaned));
			for (const warning of await runSessionWorktreeHook(worktree, runtime.session)) {
				// Cancelled while the hook ran: ACP has answered the prompt, and a late warning would land in the next turn.
				if (!runtime.signal?.aborted) await runtime.output(`Warning: ${warning}`);
			}
		},
		handleTui: relocateHandler((ctx, arg) => ctx.handleWorktreeCommand(arg)),
	},
	{
		name: "add-dir",
		icon: "folderPlus",
		description: "Add a workspace directory to this session (multi-root)",
		acpDescription: "Add a workspace directory to this session",
		inlineHint: "<path>",
		allowArgs: true,
		handle: workspaceDirectoryHandler("add"),
	},
	{
		name: "remove-dir",
		icon: "folderMinus",
		description: "Remove a workspace directory from this session",
		acpDescription: "Remove a workspace directory from this session",
		inlineHint: "<path>",
		allowArgs: true,
		handle: workspaceDirectoryHandler("remove"),
	},
	{
		name: "dirs",
		inline: true,
		description: "List this session's workspace directories",
		acpDescription: "List this session's workspace directories",
		handle: async (_command, runtime) => {
			if (runtime.report) runtime.report("Workspace Directories", workspaceDirectoryLines(runtime).join("\n"));
			else await runtime.output(formatWorkspaceDirectories(runtime));
		},
	},
	{
		name: "exit",
		description: "Exit the application",
		handleTui: shutdownHandlerTui,
	},
	{
		name: "restart",
		icon: "restart",
		description: "Restart omp with the same launch flags, resuming this session and its running subagents",
		handleTui: clearThen(ctx => ctx.restart()),
	},
];
