import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	CompactionCancelledError,
	type CompactionOutcome,
	ManualCompactionNoOpError,
} from "@oh-my-pi/pi-agent-core/compaction";
import {
	getEnvApiKey,
	getProviderDetails,
	type Model,
	type ProviderDetails,
	resolveUsedFraction,
	type UsageLimit,
	type UsageReport,
	usageSubscriptionPlan,
} from "@oh-my-pi/pi-ai";
import { createRoot, type JSXNode, signal, type UiNode, untrack } from "@oh-my-pi/pi-tui";
import { classifyMultiplexer, type MultiplexerId } from "@oh-my-pi/pi-tui/driver/mux/detect";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { renderBlock } from "@oh-my-pi/pi-tui/term/render";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { formatDuration, logger, ptree, Snowflake, sanitizeText } from "@oh-my-pi/pi-utils";
import type { TspText } from "@oh-my-pi/pi-wire";
import { getActiveProfile, getConfigDirName } from "@oh-my-pi/pi-utils/dirs";
import { unsavedModelPresetWarning } from "../../config/model-presets";
import { type BashResult, isPersistentShellCdCommand } from "../../exec/bash-executor";
import { type LoadedCustomShare, loadCustomShare } from "../../export/custom-share";
import { parseExportArgs } from "../../export/html/args";
import { shareSession } from "../../export/share";
import type { CompactOptions } from "../../extensibility/extensions/types";
import {
	diffMentalModelContent,
	type HindsightClientApi,
	type HindsightSessionState,
	loadHindsightConfig,
	reloadMentalModelsForSession,
	resolveSeedsForScope,
	seedAlreadyExists,
	summarizeMentalModel,
} from "../../hindsight";
import { memoryStatsUnavailableMessage, resolveMemoryBackend } from "../../memory-backend";
import { jobDisplayLabel } from "../../async/job-label";
import { promptCacheDetails } from "../view-model/status-line/prompt-cache";
import { type MoveOverlayResult } from "../view-model/overlays/move-overlay";
import { moveDirectorySource } from "../move-directory-source";
import type { InteractiveModeContext } from "../../modes/types";
import type { WorkingSpec } from "../../ui/dock";
import { continuesConversation, conversationPosition } from "../utils/conversation-position";
import { sessionWentQuiet } from "../utils/session-quiet";
import { compactionLabel } from "../../session/compaction/labels";
import { completedCompactionMethod } from "../../session/compaction/presentation";
import { computeSessionContextBreakdown, estimateSessionSnapcompactSavings } from "../../session/context-usage-runtime";
import { buildSessionContextView } from "../../session/context-view";
import { USER_INTERRUPT_LABEL } from "../../session/messages";
import { announceSessionMove, isEmptySession } from "../../session/session-move-notice";
import { sessionModeRows } from "../../slash-commands/helpers/session-modes";
import { buildToolsMarkdown } from "../../slash-commands/helpers/tools-markdown";
import type { AgentSession, AsyncJobSnapshotItem } from "../../session/agent-session";
import { buildJobTree, jobTreeGuide, jobTreeIndent } from "../view-model/overlays/job-tree";
import type { AuthStorage, OAuthAccountIdentity } from "../../session/auth-storage";
import {
	type CompactMode,
	countShakenItems,
	findCompactMode,
	formatShakeSummary,
	type ShakeMode,
	type ShakeResult,
} from "../../session/compaction";
import {
	currentRuntimeIdentity,
	formatRuntimeIdentity,
	runtimeIdentityHistory,
	sameRuntimeIdentity,
} from "../../session/runtime-identity";
import type { NewSessionOptions } from "../../session/session-entries";
import {
	cleanSourceCheckoutIfConfigured,
	createSessionWorktree,
	defaultSessionWorktreeBranch,
	formatSessionWorktreeSummary,
	runSessionWorktreeHook,
} from "../../session/session-worktree";
import type { SessionWorktree } from "../../worktree/backend";
import {
	codexUsagePlan,
	formatActiveAccountLabel,
	formatCodexUsageReportLabel,
	limitMatchesActiveAccount,
} from "../../slash-commands/helpers/active-oauth-account";
import { providerDisplayName } from "@oh-my-pi/pi-catalog/compat/auth";
import { formatCompactQuota } from "../../advisor/advisor-config-types";
import { resolveTernPane, type TernPane } from "../../tools/browser/tern/kind";
import { TernError, type TernErrorKind, type TernForked, TernSocketClient } from "../../tools/browser/tern/wire";
import { outputMeta } from "../../tools/output-meta";
import { resolveToCwd, stripOuterDoubleQuotes } from "../../tools/path-utils";
import { replaceTabs, truncateToWidth, wrapTextWithAnsi } from "../../utils/text-width";
import { sanitizeDisplayWarning, shortenEmbeddedPaths } from "../../utils/render-utils";
import {
	getChangelogPath,
	parseChangelog,
	parseChangelogView,
	renderChangelogEntries,
	selectChangelogEntries,
} from "../../utils/changelog";
import { copyToClipboard } from "../../utils/clipboard";
import { feedback } from "../view-model/chrome/status-notice";
import { formatDumpArchiveReport, type SessionDumpArchive } from "../../session/session-dump-format";
import type { BtwHistoryTurn } from "../../session/btw-history-model";
import { openPath } from "../../utils/open";
import { buildResumeArgv } from "../../utils/program-resume";
import { resumeCommand } from "../../utils/resume-command";
import { setSessionTerminalTitle } from "../../utils/title-generator";
import {
	bindExhaustedUsageWindows,
	collapseSharedUsageReports,
	formatAllowance,
	formatLimitTitle,
	formatModelShares,
	isCriticalAllowance,
	shownWindowLabel,
	summarizeUsageCredits,
	summarizeUsageResetCredits,
	usageUnavailable,
} from "../../session/usage-display";
import { formatAiuCredits } from "../../session/aiu-billing";
import { formatRemainingOnlyTotal, isUsedOnlyAbsoluteAmount } from "../../slash-commands/helpers/usage-amounts";
import { requestUsageReports } from "../../slash-commands/helpers/usage-report";
import type { UnavailableUsageAccount } from "../view-model/overlays/usage-dashboard";

import { cfgTerminalShowImages } from "../settings";
import { cfgShareRedactSecrets, cfgShareServerUrl, cfgShareStore } from "../../commands/settings";
import { flagConsumesValue, restartArgv } from "../../cli/flag-tables";
import {
	createDefaultTerminalLaunchRequest,
	detectTerminalLaunchMultiplexer,
	getTerminalLaunchPlacement,
	launchTerminal,
	TerminalLaunchError,
	type TerminalLaunchRequest,
	type TerminalLaunchResult,
} from "../../subprocess/terminal-launch";
import { resolveCliEntryCmd } from "../../subprocess/worker-client";
import { appInterruptKeys } from "../../config/keybindings/matchers";
import { buildHotkeysMarkdown } from "../../ui/keys/hotkeys";
import { actionKey } from "../../ui/keys/hints";
import { ContextViewerModel, contextHead } from "../../ui/overlays/panels/context-viewer";
import type { OverlayHandle } from "../../ui/shell/overlays";
import { ExecRun } from "../../ui/transcript/exec-run";
import {
	contextViewerView,
	hotkeysSheetView,
	loaderView,
	markdownView,
	moveOverlayView,
	reportPanelView,
	type ReportSheetOptions,
	reportSheetView,
	reportTextView,
	successLineView,
} from "./command-views";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { bold } from "@oh-my-pi/pi-tui/theme/theme";

/** How long `/fork` waits for Tern to open the fork's pane. */
const TERN_FORK_TIMEOUT_MS = 10_000;

/** Fork failures after which Tern may still open the pane, so `/fork` must not also fork in place. */
const TERN_FORK_UNCONFIRMED: Partial<Record<TernErrorKind, true>> = {
	closed: true,
	timeout: true,
	protocol: true,
};

/** Rows `/session` spends on the builds that wrote the session, including the elision row. */
const MAX_LISTED_BUILDS = 5;

function formatCreditValue(value: number): string {
	return value.toLocaleString(undefined, { maximumFractionDigits: 4 });
}

interface ForkTerminalDependencies {
	classifyMultiplexer: (env: NodeJS.ProcessEnv) => MultiplexerId | null;
	environment: () => NodeJS.ProcessEnv;
	launchTerminal: (request: TerminalLaunchRequest) => Promise<TerminalLaunchResult>;
	resolveCliEntryCmd: typeof resolveCliEntryCmd;
	getActiveProfile: typeof getActiveProfile;
	argv: () => string[];
	runTern: typeof runTern;
}

/** Runs the `tern` CLI; resolves with why it failed, undefined once it succeeded. */
async function runTern(command: string[]): Promise<string | undefined> {
	try {
		const result = await ptree.exec(command, { timeout: TERN_FORK_TIMEOUT_MS, allowNonZero: true });
		return result.ok ? undefined : result.stderr.trim() || `tern exited with status ${result.exitCode}`;
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

/**
 * Startup flags the fork child re-supplies from the parent's live state
 * (`--profile`, `--model`, `--thinking`, `--prompt-cache-key`) or that would
 * re-point it at a stale scope (`--config`/`--cwd`/`--provider`; the child
 * gets the effective overlays via `PI_CONFIG_FILES` and the session cwd).
 * `--resume-prefix` names the parent's launcher wrapper, which the child does not run under.
 */
const FORK_LAUNCH_OVERRIDES: Readonly<Record<string, true>> = {
	"--config": true,
	"--cwd": true,
	"--model": true,
	"--profile": true,
	"--prompt-cache-key": true,
	"--provider": true,
	"--resume-prefix": true,
	"--thinking": true,
};

/**
 * `env` prefix pinning each scope variable for the fork child. Multiplexer
 * servers keep stale environment snapshots, so every variable is pinned:
 * defined values are assigned, absent (or empty) ones are unset with `-u`
 * (which must precede the assignments) rather than exported as empty strings
 * that `??`-style consumers would treat as a set, relative path.
 */
function forkScopeEnvCommand(scope: Readonly<Record<string, string | undefined>>): string[] {
	const unset: string[] = [];
	const assignments: string[] = [];
	for (const [name, value] of Object.entries(scope)) {
		if (value) assignments.push(`${name}=${value}`);
		else unset.push("-u", name);
	}
	return ["env", ...unset, ...assignments];
}

function hasForkApiKeyOverride(argv: string[]): boolean {
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i]!;
		if (arg === "--api-key" || arg.startsWith("--api-key=")) return true;
		if (flagConsumesValue(arg, argv[i + 1])) i++;
	}
	return false;
}

/** The turn of the held `=>` list step sent last. */
interface HeldStepTurn {
	sent: boolean;
	/** Its last assistant message so far ended in a provider error. */
	failed: boolean;
}

export class CommandController {
	/** The report shown: docked above the composer, or a focused sheet/page (`sheet`). */
	#report: { readonly dispose: () => void; readonly sheet?: OverlayHandle } | undefined;
	/** Bumped when a report opens or the transcript resets; a report built across an await opens only if it is unchanged. */
	#reportEpoch = 0;
	#forkTerminalDependencies: ForkTerminalDependencies;
	/** The watcher serving the queued `/compact`, while one runs. */
	#yieldCompactionWatcher: Promise<void> | undefined;
	/** The watcher applying held queue-list steps, while one runs. */
	#queuedStepsWatcher: Promise<void> | undefined;

	constructor(
		private readonly ctx: InteractiveModeContext,
		forkTerminalDependencies: Partial<ForkTerminalDependencies> = {},
	) {
		this.#forkTerminalDependencies = {
			classifyMultiplexer,
			environment: () => process.env,
			launchTerminal,
			resolveCliEntryCmd,
			getActiveProfile,
			argv: () => process.argv.slice(2),
			runTern,
			...forkTerminalDependencies,
		};
	}

	/** Esc: take away the report shown above the editor (text mode); false when none is shown. */
	dismissCommandReport(): boolean {
		return this.#clearReport();
	}

	/**
	 * Drop any report — the one above the editor, or a focused sheet/page —
	 * because the transcript or session under it was reset, and its contents
	 * describe what is gone.
	 */
	clearCommandReport(): void {
		this.#reportEpoch++;
		this.#clearReport();
		this.#closeReportSheet();
	}

	#clearReport(): boolean {
		const report = this.#report;
		if (!report || report.sheet) return false;
		this.#report = undefined;
		this.ctx.shell.dismissDock("report");
		report.dispose();
		return true;
	}

	#closeReportSheet(): void {
		const report = this.#report;
		if (!report?.sheet) return;
		this.#report = undefined;
		// Closing gives focus back to whatever held it; like the docked report, a closed sheet is never shown again.
		report.sheet.close();
		report.dispose();
	}

	/**
	 * Open `content` (built in the root `dispose` ends) as a focused sheet: a
	 * full-screen page on the terminal's alternate screen, or natively a
	 * centered sheet with its role and title. Keys go to `focus`, else to
	 * `onKey` on the sheet itself (for content that rebuilds its root). Callers
	 * close any previous report first.
	 */
	#showSheet(content: JSXNode, dispose: () => void, options: ReportSheetOptions & { focus?: UiNode }): void {
		const { focus, ...frame } = options;
		const sheet = this.ctx.shell.overlays.show(() => reportSheetView(content, frame), {
			focus: root => focus ?? root,
			mouse: "off",
			blockUnderlyingFocus: !this.ctx.shell.native(),
			// Closed from outside the report (the overlay stack was cleared): forget it.
			onClose: () => {
				if (this.#report?.sheet !== sheet) return;
				this.#report = undefined;
				dispose();
			},
		});
		this.#report = { dispose, sheet };
		this.#reportEpoch++;
	}

	/**
	 * Show a read-only report, replacing the previous one. In text mode one that
	 * fits the rows above the editor shows there like `/btw`: the editor keeps
	 * focus and its Esc takes the report away. A taller one (any one in
	 * fullscreen mode, which leaves it no rows there) opens as a
	 * full-screen page on the terminal's alternate screen, scrolled with the
	 * arrow/page keys and the wheel, so the main screen is never touched and
	 * Esc returns to it as it was. Natively it is a focused sheet like
	 * `/usage`, its body scrolled by the terminal once it is long, closed by
	 * Esc or Close.
	 */
	showCommandReport(options: { title: string; head?: TspText; body: () => JSXNode }): void {
		this.#clearReport();
		this.#closeReportSheet();
		const native = this.ctx.shell.native();
		const size = this.ctx.shell.size;
		/** `measure` sizes the report at its natural height before it is placed. */
		const placement = signal<"measure" | "inline" | "page" | "sheet">("measure");
		const { node, dispose } = createRoot(dispose => ({
			dispose,
			node: reportPanelView({
				title: options.title,
				body: options.body(),
				closeKey: actionKey("app.interrupt", this.ctx.keybindings),
				focused: () => placement() === "page" || placement() === "sheet",
				maxRows: () => {
					const at = placement();
					return at === "page" ? size().rows : at === "inline" ? this.ctx.commandReportRows() : undefined;
				},
				onClose: () => this.#closeReportSheet(),
			}) as UiNode,
		}));
		if (native) {
			placement.set("sheet");
			this.#showSheet(node, dispose, {
				page: false,
				head: options.head ?? options.title,
				focus: node,
			});
			return;
		}
		const { columns, rows } = untrack(size);
		const inline = this.ctx.commandReportRows() ?? rows;
		const height = renderBlock(node, columns, {
			env: staticEnvironment(currentTheme()),
		}).rows.length;
		if (height > inline) {
			placement.set("page");
			this.#showSheet(node, dispose, { page: true, focus: node });
			return;
		}
		placement.set("inline");
		this.ctx.shell.dock.slot("report").set(() => node);
		this.#report = { dispose };
		this.#reportEpoch++;
	}

	/** A titled markdown report; see {@link showCommandReport}. */
	#showMarkdownPanel(title: string, markdown: string): void {
		this.showCommandReport({
			title,
			body: () => markdownView(markdown.trim()),
		});
	}

	/** Roll a failed move back, applying each cwd through `applyCwdChange` as a return to where the session was. */
	async #restoreAfterMoveFailure(
		previousState: Parameters<InteractiveModeContext["sessionManager"]["rollbackMove"]>[0],
		applyCwdChange: (cwd: string, restore: boolean) => Promise<boolean>,
		initialError?: unknown,
	): Promise<void> {
		if (initialError !== undefined) {
			this.ctx.showError(
				`Failed to switch workspace: ${initialError instanceof Error ? initialError.message : String(initialError)}`,
			);
		}

		try {
			await this.ctx.sessionManager.rollbackMove(previousState);
		} catch (rollbackError) {
			const actual = this.ctx.sessionManager.getCwd();
			let realigned = false;
			try {
				realigned = await applyCwdChange(actual, true);
			} catch {}
			if (!realigned) {
				this.ctx.showError(
					`Failed to roll back move: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)} (failed to re-align workspace to ${actual})`,
				);
				await this.ctx.shutdown({ cancellable: false });
				return;
			}
			this.ctx.showError(
				`Failed to roll back move: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)} (workspace remains at ${actual})`,
			);
			return;
		}

		let sourceRestored = false;
		try {
			sourceRestored = await applyCwdChange(previousState.cwd, true);
		} catch {}
		if (sourceRestored) return;

		const actual = this.ctx.sessionManager.getCwd();
		let realigned = false;
		try {
			realigned = await applyCwdChange(actual, true);
		} catch {}
		if (!realigned) {
			this.ctx.showError(`Failed to restore source workspace after rollback: workspace remains at ${actual}`);
			await this.ctx.shutdown({ cancellable: false });
			return;
		}
		this.ctx.showError(`Failed to restore source workspace after rollback: workspace remains at ${actual}`);
	}

	openInBrowser(urlOrPath: string): void {
		openPath(urlOrPath);
	}

	async handleExportCommand(text: string): Promise<void> {
		try {
			const { outputPath, useUserThemes } = parseExportArgs(text.slice("/export".length));
			if (outputPath === "--copy" || outputPath === "clipboard" || outputPath === "copy") {
				this.ctx.showWarning("Use /dump to copy the session to clipboard.");
				return;
			}

			// The viewed session: the focused subagent's transcript (plus its own
			// subagents) from a focused view, otherwise the main session.
			const filePath = await this.ctx.viewSession.exportToHtml(outputPath, useUserThemes);
			this.ctx.showStatus(`Session exported to: ${filePath}`, feedback.receipt);
			this.openInBrowser(filePath);
		} catch (error: unknown) {
			this.ctx.showError(`Failed to export session: ${error instanceof Error ? error.message : "Unknown error"}`);
		}
	}
	async handleTraceCommand(): Promise<void> {
		const sessionFile = this.ctx.viewSession.sessionFile;
		if (!sessionFile) {
			this.ctx.showWarning("No session file yet — send a message first.");
			return;
		}
		try {
			// Lazy: the stats dashboard (server + sqlite) loads on demand only,
			// matching src/cli/stats-cli.ts, to keep CLI startup fast.
			const { formatStatsDashboardUrl, startServer } = await import("@oh-my-pi/omp-stats");
			const { hostname, port } = await startServer();
			const url = `${formatStatsDashboardUrl(hostname, port)}/#/traces?s=${encodeURIComponent(sessionFile)}`;
			this.openInBrowser(url);
			this.ctx.showStatus(`Trace: ${url}`);
		} catch (error: unknown) {
			this.ctx.showError(`Failed to open trace: ${error instanceof Error ? error.message : "Unknown error"}`);
		}
	}

	async handleDumpCommand(): Promise<void> {
		const session = this.ctx.commandSession();
		if (!session) return;
		try {
			const formatted = session.formatSessionAsText();
			if (!formatted) {
				this.ctx.showError("No messages to dump yet.");
				return;
			}
			// Build the LLM request JSON sidecar first so its path (and a
			// raw-context warning) can be appended to the copied transcript.
			let sidecarPath: string | undefined;
			let sidecarError: string | undefined;
			try {
				sidecarPath = await session.dumpLlmRequestToTmpDir();
			} catch (error: unknown) {
				sidecarError = error instanceof Error ? error.message : "Unknown error";
			}
			const doc = sidecarPath
				? `${formatted}\n\n---\nLLM request JSON: ${sidecarPath}\nThis file persists on disk and may contain raw context/secrets — treat accordingly.`
				: formatted;
			await copyToClipboard(doc);
			const statusParts = ["Session copied to clipboard"];
			if (sidecarPath) statusParts.push(`LLM request JSON: ${sidecarPath}`);
			if (sidecarError) statusParts.push(`LLM request JSON unavailable: ${sidecarError}`);
			this.ctx.showStatus(statusParts.join("\n"));
		} catch (error: unknown) {
			this.ctx.showError(`Failed to copy session: ${error instanceof Error ? error.message : "Unknown error"}`);
		}
	}

	handleDumpAllCommand(): Promise<void> {
		return this.#writeDumpArchive(session => session.dumpSessionArchiveToTmpDir());
	}

	handleDumpAnonCommand(): Promise<void> {
		return this.#writeDumpArchive(session => session.dumpAnonymizedArchiveToTmpDir());
	}

	async #writeDumpArchive(write: (session: AgentSession) => Promise<SessionDumpArchive | undefined>): Promise<void> {
		const session = this.ctx.commandSession();
		if (!session) return;
		try {
			const archive = await write(session);
			if (!archive) {
				this.ctx.showError("No messages to dump yet.");
				return;
			}
			await copyToClipboard(archive.path);
			this.ctx.showStatus([...formatDumpArchiveReport(archive), "Archive path copied to clipboard"].join("\n"));
		} catch (error: unknown) {
			this.ctx.showError(
				`Failed to write session dump: ${error instanceof Error ? error.message : "Unknown error"}`,
			);
		}
	}

	async handleAdvisorDumpCommand(isRaw = false): Promise<void> {
		const session = this.ctx.commandSession();
		if (!session) return;
		try {
			const advisorHistory = session.formatAdvisorHistoryAsText({
				compact: !isRaw,
			});
			if (advisorHistory === null) {
				this.ctx.showError("Advisor is not active for this session.");
				return;
			}
			if (!advisorHistory) {
				this.ctx.showError("Advisor has no history yet.");
				return;
			}
			await copyToClipboard(advisorHistory);
			this.ctx.showStatus("Advisor history copied to clipboard", feedback.receipt);
		} catch (error: unknown) {
			this.ctx.showError(
				`Failed to copy advisor history: ${error instanceof Error ? error.message : "Unknown error"}`,
			);
		}
	}

	async handleDebugTranscriptCommand(): Promise<void> {
		try {
			const width = Math.max(1, this.ctx.shell.size().columns);
			const env = staticEnvironment(currentTheme());
			const renderedLines: string[] = [];
			for (const block of this.ctx.shell.transcript.blocks()) {
				// The terminal draws a blank row between blocks unless both pack as compact rows.
				if (renderedLines.length > 0 && !block.compact()) renderedLines.push("");
				for (const row of renderBlock(block.node, width, { env }).rows)
					renderedLines.push(replaceTabs(Bun.stripANSI(row)));
			}
			const rendered = renderedLines.join("\n").trimEnd();
			if (!rendered) {
				this.ctx.showError("No messages to dump yet.");
				return;
			}
			const tmpPath = path.join(os.tmpdir(), `${Snowflake.next()}-tmp.txt`);
			await Bun.write(tmpPath, `${rendered}\n`);
			this.ctx.showStatus(`Debug transcript written to:\n${tmpPath}`);
		} catch (error: unknown) {
			this.ctx.showError(
				`Failed to write debug transcript: ${error instanceof Error ? error.message : "Unknown error"}`,
			);
		}
	}

	async handleShareCommand(): Promise<void> {
		const session = this.ctx.commandSession();
		if (!session) return;
		let customShare: LoadedCustomShare | null;
		try {
			customShare = await loadCustomShare();
		} catch (err) {
			this.ctx.showError(err instanceof Error ? err.message : String(err));
			return;
		}

		const loader = new AbortController();
		const dialog = this.ctx.showEditorAreaDialog(() =>
			loaderView("Sharing session...", () => {
				loader.abort();
				restoreEditor();
			}),
		);
		const restoreEditor = () => dialog.close();

		// Custom share scripts keep their legacy contract: they receive a path
		// to a standalone HTML export. No fallback to the default flow on error.
		if (customShare) {
			const tmpFile = path.join(os.tmpdir(), `${Snowflake.next()}.html`);
			try {
				await session.exportToHtml(tmpFile);
				const result = await customShare.fn(tmpFile);
				if (loader.signal.aborted) return;
				restoreEditor();

				if (typeof result === "string") {
					this.ctx.showStatus(`Share URL: ${result}`);
					this.openInBrowser(result);
				} else if (result) {
					const parts: string[] = [];
					if (result.url) parts.push(`Share URL: ${result.url}`);
					if (result.message) parts.push(result.message);
					if (parts.length > 0) this.ctx.showStatus(parts.join("\n"));
					if (result.url) this.openInBrowser(result.url);
				} else {
					this.ctx.showStatus("Session shared", feedback.receipt);
				}
			} catch (err) {
				if (!loader.signal.aborted) {
					restoreEditor();
					this.ctx.showError(`Custom share failed: ${err instanceof Error ? err.message : String(err)}`);
				}
			} finally {
				await fs.rm(tmpFile, { force: true }).catch(() => {});
			}
			return;
		}

		// Default: encrypted snapshot to a secret gist (preferred) or the share
		// server; the key rides in the link fragment and never leaves the client.
		try {
			const result = await shareSession(session.sessionManager, {
				serverUrl: cfgShareServerUrl.get(session.settings),
				store: cfgShareStore.get(session.settings),
				state: session.state,
				obfuscator: cfgShareRedactSecrets.get(session.settings) ? session.obfuscator : undefined,
			});
			if (loader.signal.aborted) return;
			restoreEditor();

			const lines = [`Share URL: ${result.url}`];
			if (result.gistUrl) lines.push(`Gist: ${result.gistUrl}`);
			if (result.truncated) lines.push("Note: large content was trimmed to fit the share size limit.");
			this.ctx.showStatus(lines.join("\n"));
			this.openInBrowser(result.url);
		} catch (error: unknown) {
			if (!loader.signal.aborted) {
				restoreEditor();
				this.ctx.showError(`Failed to share session: ${error instanceof Error ? error.message : "Unknown error"}`);
			}
		}
	}

	async handleSessionCommand(): Promise<void> {
		const session = this.ctx.commandSession();
		if (!session) return;
		const stats = session.getSessionStats();
		const premiumRequests =
			"premiumRequests" in stats && typeof stats.premiumRequests === "number"
				? stats.premiumRequests
				: session.sessionManager.getUsageStatistics().premiumRequests;
		const normalizedPremiumRequests = Math.round((premiumRequests + Number.EPSILON) * 100) / 100;

		let info = "";
		info += `${currentTheme().fg("dim", "File:")} ${stats.sessionFile ?? "In-memory"}\n`;
		info += `${currentTheme().fg("dim", "ID:")} ${stats.sessionId}\n`;
		info += `${currentTheme().fg("dim", "Local:")} ${session.localRoot}\n`;
		const builds = runtimeIdentityHistory(session.sessionManager.getEntries());
		const running = currentRuntimeIdentity();
		// A source checkout's diff hash changes with each edit, so a long-lived session can collect
		// many builds: keep the first and the latest few. Every row is keyed so the overlay never
		// mistakes a colourless continuation row for a section heading.
		const hidden = builds.length > MAX_LISTED_BUILDS ? builds.length - MAX_LISTED_BUILDS + 1 : 0;
		for (const [index, build] of builds.entries()) {
			if (hidden > 0 && index > 0 && index <= hidden) {
				if (index === 1) info += `${currentTheme().fg("dim", `Builds 2–${hidden + 1}:`)} ${hidden} more\n`;
				continue;
			}
			const key = builds.length === 1 ? "Build:" : `Build ${index + 1}:`;
			info += `${currentTheme().fg("dim", key)} ${replaceTabs(sanitizeText(formatRuntimeIdentity(build)))}\n`;
		}
		if (!sameRuntimeIdentity(builds[builds.length - 1], running)) {
			info += `${currentTheme().fg("dim", "Running:")} ${replaceTabs(sanitizeText(formatRuntimeIdentity(running)))}\n`;
		}
		info += `\n${bold("Modes")}\n`;
		for (const [label, value] of sessionModeRows(session)) {
			info += `${currentTheme().fg("dim", `${label}:`)} ${replaceTabs(sanitizeText(value))}\n`;
		}
		info += `\n${bold("Provider")}\n`;
		const model = session.model;
		if (!model) {
			info += `${currentTheme().fg("dim", "No model selected")}\n`;
		} else {
			const authMode = resolveProviderAuthMode(session.modelRegistry.authStorage, model.provider);
			const credentialSource = session.modelRegistry.authStorage.keys.describe(model.provider, stats.sessionId);
			const providerDetails = getProviderDetails({
				model,
				sessionId: stats.sessionId,
				authMode,
				credentialSource,
				preferWebsockets: session.preferWebsockets,
				providerSessionState: session.providerSessionState,
			});
			info += renderProviderSection(providerDetails, currentTheme());
			if (stats.routedModels !== undefined) {
				const routed = Object.entries(stats.routedModels)
					.sort(([aId, aCount], [bId, bCount]) => bCount - aCount || aId.localeCompare(bId))
					.map(
						([id, count]) =>
							`${replaceTabs(sanitizeText(id))}${count > 1 ? currentTheme().fg("dim", ` ×${count}`) : ""}`,
					);
				info += `${currentTheme().fg("dim", "Served:")} ${routed.join(", ")}\n`;
			}
		}
		info += `\n`;
		info += `${bold("Messages")}\n`;
		info += `${currentTheme().fg("dim", "User:")} ${stats.userMessages}\n`;
		info += `${currentTheme().fg("dim", "Assistant:")} ${stats.assistantMessages}\n`;
		info += `${currentTheme().fg("dim", "Tool Calls:")} ${stats.toolCalls}\n`;
		info += `${currentTheme().fg("dim", "Tool Results:")} ${stats.toolResults}\n`;
		if (stats.editRejections !== undefined) {
			const kinds = Object.entries(stats.editRejections).sort(
				([aKind, aCount], [bKind, bCount]) => bCount - aCount || aKind.localeCompare(bKind),
			);
			const total = kinds.reduce((sum, [, count]) => sum + count, 0);
			const breakdown = kinds
				.map(([kind, count]) => `${replaceTabs(sanitizeText(kind.replaceAll("_", " ")))} ${count}`)
				.join(", ");
			info += `${currentTheme().fg("dim", "Edit Rejections:")} ${total} ${currentTheme().fg("dim", `(${breakdown})`)}\n`;
		}
		info += `${currentTheme().fg("dim", "Total:")} ${stats.totalMessages}\n\n`;
		info += `${bold("Tokens")}\n`;
		info += `${currentTheme().fg("dim", "Input:")} ${stats.tokens.input.toLocaleString()}\n`;
		info += `${currentTheme().fg("dim", "Output:")} ${stats.tokens.output.toLocaleString()}\n`;
		if (stats.tokens.cacheRead > 0) {
			info += `${currentTheme().fg("dim", "Cache Read:")} ${stats.tokens.cacheRead.toLocaleString()}\n`;
		}
		if (stats.tokens.cacheWrite > 0) {
			info += `${currentTheme().fg("dim", "Cache Write:")} ${stats.tokens.cacheWrite.toLocaleString()}\n`;
		}
		info += `${currentTheme().fg("dim", "Total:")} ${stats.tokens.total.toLocaleString()}\n`;
		if (stats.tokensMissingCalls) {
			info += `${currentTheme().fg("dim", "Calls without token counts:")} ${stats.tokensMissingCalls.toLocaleString()}\n`;
		}

		const cacheStatus = session.getPromptCacheStatus();
		if (cacheStatus) {
			info += `\n${bold("Prompt Cache")}\n`;
			for (const row of promptCacheDetails(cacheStatus, Date.now())) {
				const value = row.tone === "warning" ? currentTheme().fg("warning", row.value) : row.value;
				info += `${currentTheme().fg("dim", `${row.label}:`)} ${value}\n`;
			}
		}

		if (stats.cost > 0 || normalizedPremiumRequests > 0 || stats.credits !== undefined || stats.aiu !== undefined) {
			info += `\n${bold("Cost")}\n`;
			if (stats.cost > 0) {
				info += `${currentTheme().fg("dim", "Total:")} ${stats.cost.toFixed(4)}\n`;
			}
			if (stats.aiu !== undefined) {
				info += `${currentTheme().fg("dim", "AI Credits (reported):")} ${formatAiuCredits(stats.aiu, 4)}\n`;
				if (stats.aiu.unknownCalls > 0) {
					info += `${currentTheme().fg("dim", "Calls without billing frame:")} ${stats.aiu.unknownCalls.toLocaleString()}\n`;
				}
			}
			if (normalizedPremiumRequests > 0) {
				info += `${currentTheme().fg("dim", "Premium Requests:")} ${normalizedPremiumRequests.toLocaleString()}\n`;
			}
			if (stats.credits !== undefined) {
				info += `${currentTheme().fg("dim", "Credits:")} ${formatCreditValue(stats.credits.cost)}\n`;
				info += `${currentTheme().fg("dim", "Committed Credits:")} ${formatCreditValue(stats.credits.committedCost)}\n`;
				info += `${currentTheme().fg("dim", "Committed ACU:")} ${formatCreditValue(stats.credits.acuCost)}\n`;
			}
		}

		if (this.ctx.lspServers && this.ctx.lspServers.length > 0) {
			info += `\n${bold("LSP Servers")}\n`;
			for (const server of this.ctx.lspServers) {
				const statusColor =
					server.status === "ready"
						? "success"
						: server.status === "available"
							? "dim"
							: server.status === "connecting"
								? "warning"
								: "error";
				const statusText =
					server.status === "error" && server.error ? `${server.status}: ${server.error}` : server.status;
				info += `${currentTheme().fg("dim", `${server.name}:`)} ${currentTheme().fg(statusColor, statusText)} ${currentTheme().fg("dim", `(${server.fileTypes.join(", ")})`)}\n`;
			}
		}

		if (this.ctx.mcpManager) {
			const mcpServers = this.ctx.mcpManager.getConnectedServers();
			info += `\n${bold("MCP Servers")}\n`;
			if (mcpServers.length === 0) {
				info += `${currentTheme().fg("dim", "None connected")}\n`;
			} else {
				for (const name of mcpServers) {
					const conn = this.ctx.mcpManager.getConnection(name);
					const toolCount = conn?.tools?.length ?? 0;
					info += `${currentTheme().fg("dim", `${name}:`)} ${currentTheme().fg("success", "connected")} ${currentTheme().fg("dim", `(${toolCount} tools)`)}\n`;
				}
			}
		}

		this.ctx.showSessionInfo(info, session.getContextUsage());
	}

	static readonly #advisorStatusGlyph: Record<string, string> = {
		running: "●",
		paused: "○",
		no_model: "○",
		quota_exhausted: "✕",
		error: "✕",
	};

	static readonly #advisorStatusLabel: Record<string, string> = {
		running: "running",
		paused: "off",
		no_model: "no model",
		quota_exhausted: "quota exhausted",
		error: "error",
	};

	async handleAdvisorStatusCommand(): Promise<void> {
		const session = this.ctx.commandSession();
		if (!session) return;
		const stats = session.getAdvisorStats();
		if (!stats.configured) {
			this.showCommandReport({
				title: "Advisor Status",
				body: () => reportTextView("Advisor is disabled."),
			});
			return;
		}
		// Render cached quota data without waiting for the network. Quota lines
		// are optional, and the refresh below serves the next invocation.
		const usageProvider = session as {
			cachedUsageReports?: UsageReport[];
			fetchUsageReports?: () => Promise<UsageReport[] | null>;
		};
		const usageReports: UsageReport[] | null = usageProvider.cachedUsageReports ?? null;
		// Warm the snapshot for the next invocation. The fetch logs its own
		// failures, and a missing quota line is non-fatal by design.
		void usageProvider.fetchUsageReports?.().catch(() => {});
		// Resolve the active OAuth identity for each advisor's provider so quota
		// filtering matches the credential actually in use (not sibling accounts).
		const resolveActiveAdvisorAccount = (provider: string, sessionId?: string): OAuthAccountIdentity | undefined =>
			session.modelRegistry.authStorage.oauth.identity(provider, sessionId ?? session.sessionId);
		const nowMs = Date.now();
		// Roster view: show every configured advisor with its status, even when
		// none are live (all paused/no-model). The old code returned a generic
		// message that hid the per-advisor state the user needs to act on.
		if (stats.advisors.length > 1 || (stats.configured && !stats.active)) {
			let info = "";
			for (const a of stats.advisors) {
				const glyph = CommandController.#advisorStatusGlyph[a.status] ?? "?";
				const label = CommandController.#advisorStatusLabel[a.status] ?? a.status;
				const color =
					a.status === "running"
						? "success"
						: a.status === "quota_exhausted" || a.status === "error"
							? "error"
							: "dim";
				info += `\n${currentTheme().fg(color, glyph)} ${bold(a.name)} ${currentTheme().fg("dim", `[${label}]`)}\n`;
				if (a.model) {
					info += `${currentTheme().fg("dim", "Model:")} ${a.model.provider}/${a.model.id}\n`;
				} else if (a.unavailableModel !== undefined) {
					const selector = sanitizeDisplayWarning(a.unavailableModel);
					info += `${currentTheme().fg("warning", `Configured model "${selector}" is unavailable.`)}\n`;
				} else if (a.status === "no_model") {
					info += `${currentTheme().fg("dim", "No model is assigned to the 'advisor' role.")}\n`;
				}
				if (a.model && usageReports) {
					const identity = resolveActiveAdvisorAccount(a.model.provider, a.sessionId);
					const quota = formatCompactQuota(
						a.model.provider,
						collapseSharedUsageReports(usageReports),
						nowMs,
						(report, limit) => !identity || limitMatchesActiveAccount(report, limit, identity),
					);
					if (quota) info += `${currentTheme().fg("dim", quota)}\n`;
				}
				if (a.status === "running" || a.status === "quota_exhausted") {
					const ctx =
						a.contextWindow > 0
							? `${a.contextTokens.toLocaleString()} / ${a.contextWindow.toLocaleString()} (${Math.round((a.contextTokens / a.contextWindow) * 100)}%)`
							: `${a.contextTokens.toLocaleString()}`;
					info += `${currentTheme().fg("dim", "Context:")} ${ctx}\n`;
					info += `${currentTheme().fg("dim", "Messages:")} ${a.messages.total.toLocaleString()}\n`;
					info += `${currentTheme().fg("dim", "Spend:")} ${a.tokens.input.toLocaleString()} in / ${a.tokens.output.toLocaleString()} out`;
					if (a.cost > 0) info += `, $${a.cost.toFixed(4)}`;
					info += "\n";
				}
			}
			if (stats.active) {
				info += `\n${bold("Totals")}\n`;
				info += `${currentTheme().fg("dim", "Tokens:")} ${stats.tokens.total.toLocaleString()}\n`;
				if (stats.cost > 0) info += `${currentTheme().fg("dim", "Cost:")} $${stats.cost.toFixed(4)}\n`;
			}
			this.showCommandReport({
				title: `Advisor Status (${stats.advisors.length} advisors)`,
				body: () => reportTextView(info.trim()),
			});
			return;
		}
		// Single active advisor — detailed view.
		const model = stats.model;
		let info = "";
		if (stats.advisors.length === 1) {
			const a = stats.advisors[0];
			const glyph = CommandController.#advisorStatusGlyph[a.status] ?? "?";
			const label = CommandController.#advisorStatusLabel[a.status] ?? a.status;
			info += `${currentTheme().fg(a.status === "running" ? "success" : "error", glyph)} ${a.name} ${currentTheme().fg("dim", `[${label}]`)}\n\n`;
		}
		if (model) {
			info += `${bold("Provider")}\n`;
			info += `${currentTheme().fg("dim", "Model:")} ${model.provider}/${model.id}\n`;
		}
		if (model && usageReports) {
			const identity = resolveActiveAdvisorAccount(model.provider, stats.advisors[0]?.sessionId);
			const quota = formatCompactQuota(
				model.provider,
				collapseSharedUsageReports(usageReports),
				nowMs,
				(report, limit) => !identity || limitMatchesActiveAccount(report, limit, identity),
			);
			if (quota) {
				info += `\n${bold("Quota")}\n`;
				info += `${currentTheme().fg("dim", quota)}\n`;
			}
		}
		info += `\n${bold("Messages")}\n`;
		info += `${currentTheme().fg("dim", "User:")} ${stats.messages.user.toLocaleString()}\n`;
		info += `${currentTheme().fg("dim", "Assistant:")} ${stats.messages.assistant.toLocaleString()}\n`;
		info += `${currentTheme().fg("dim", "Total:")} ${stats.messages.total.toLocaleString()}\n`;
		info += `\n${bold("Context")}\n`;
		if (stats.contextWindow > 0) {
			const percent = Math.round((stats.contextTokens / stats.contextWindow) * 100);
			info += `${currentTheme().fg("dim", "Tokens:")} ${stats.contextTokens.toLocaleString()} / ${stats.contextWindow.toLocaleString()} (${percent}%)\n`;
		} else {
			info += `${currentTheme().fg("dim", "Tokens:")} ${stats.contextTokens.toLocaleString()}\n`;
		}
		info += `\n${bold("Spend")}\n`;
		info += `${currentTheme().fg("dim", "Input:")} ${stats.tokens.input.toLocaleString()}\n`;
		info += `${currentTheme().fg("dim", "Output:")} ${stats.tokens.output.toLocaleString()}\n`;
		if (stats.tokens.cacheRead > 0) {
			info += `${currentTheme().fg("dim", "Cache Read:")} ${stats.tokens.cacheRead.toLocaleString()}\n`;
		}
		if (stats.cost > 0) info += `${currentTheme().fg("dim", "Cost:")} $${stats.cost.toFixed(4)}\n`;
		this.showCommandReport({
			title: "Advisor Status",
			body: () => reportTextView(info.trim()),
		});
	}

	/**
	 * `/jobs`: natively the live jobs sheet the jobs pill opens (inspect and
	 * cancel included); `/jobs full`, and text mode, a report of the running
	 * and recent jobs (see {@link showCommandReport}). Both list the viewed
	 * session's jobs and its subagents' as a tree (see {@link buildJobTree}).
	 */
	async handleJobsCommand(options?: { full?: boolean }): Promise<void> {
		const full = options?.full === true;
		if (full) this.ctx.viewSession.requestJobCaptions();
		const tree = this.ctx.viewSession.getAsyncJobTree();
		if (!tree) {
			this.ctx.showWarning("Async background jobs are unavailable in this session.");
			return;
		}
		if (this.ctx.shell.native() && !full) {
			this.ctx.showJobsSheet();
			return;
		}

		const now = Date.now();
		const columns = this.ctx.shell.size().columns;
		let info = `${currentTheme().fg("dim", "Running:")} ${tree.running.length}\n`;
		if (tree.running.length === 0 && tree.recent.length === 0) {
			info += `\n${currentTheme().fg("dim", "No async jobs yet.")}`;
			this.showCommandReport({
				title: "Background Jobs",
				body: () => reportTextView(info),
			});
			return;
		}

		// Lines under a row hang off its tree rails. Full mode wraps here so
		// every line, including heredoc lines and wrap continuations, keeps that
		// indent inside the report box.
		info += "\n";
		for (const row of buildJobTree([...tree.running, ...tree.recent], tree.agents, tree.rootId)) {
			const guide = currentTheme().fg("dim", jobTreeGuide(row, currentTheme().symbols));
			if (row.kind === "agent") {
				info += `${guide}${bold(row.agent.id)}\n`;
				continue;
			}
			const { job } = row;
			// A spawned subagent's task job takes the agent's id as its id and label: name it once.
			const agent = row.agent && row.agent.id !== job.id ? ` ${bold(row.agent.id)}` : "";
			info += `${guide}${renderJobLine(job, now)}${agent}\n`;
			// What the job is for leads; full mode follows it with what the command does and the whole command.
			const text = full ? (job.command ?? job.label) : jobDisplayLabel(job);
			if (text === job.id) continue;
			const indent = jobTreeIndent(row, currentTheme().symbols);
			const prefix = currentTheme().fg("dim", indent);
			if (!full) {
				const label = truncateJobLabel(text, Math.max(24, columns - 22 - visibleWidth(indent)));
				info += `${prefix}${currentTheme().fg("dim", label)}\n`;
				continue;
			}
			for (const line of wrapTextWithAnsi(
				shortenEmbeddedPaths(replaceTabs(sanitizeText([job.intent, job.caption, text].filter(Boolean).join("\n")))),
				Math.max(1, columns - 4 - visibleWidth(indent)),
			)) {
				info += `${prefix}${currentTheme().fg("dim", line)}\n`;
			}
		}

		this.showCommandReport({
			title: "Background Jobs",
			body: () => reportTextView(info.trimEnd()),
		});
	}

	async handleUsageCommand(reports?: UsageReport[] | null): Promise<void> {
		let usageReports = reports ?? null;
		if (!usageReports) {
			const provider = this.ctx.session as {
				fetchUsageReports?: () => Promise<UsageReport[] | null>;
			};
			if (!provider.fetchUsageReports) {
				const sessionAiu = this.ctx.session.getSessionStats().aiu;
				if (sessionAiu) this.ctx.showUsageDashboard([], sessionAiu);
				else this.ctx.showWarning("Usage reporting is not configured for this session.");
				return;
			}
			try {
				usageReports = await requestUsageReports({
					settings: this.ctx.session.settings,
					modelRegistry: this.ctx.session.modelRegistry,
					fetchUsageReports: provider.fetchUsageReports.bind(provider),
				});
			} catch (error) {
				this.ctx.showError(`Failed to fetch usage data: ${error instanceof Error ? error.message : String(error)}`);
			}
		}

		this.ctx.showUsageDashboard(usageReports ?? [], this.ctx.session.getSessionStats().aiu);
	}

	async handleChangelogCommand(args = ""): Promise<void> {
		const view = parseChangelogView(args);
		if ("error" in view) {
			this.ctx.showWarning(view.error);
			return;
		}
		const changelogPath = getChangelogPath();
		const allEntries = await parseChangelog(changelogPath);
		const entriesToShow = selectChangelogEntries(allEntries, view);
		const changelogMarkdown =
			entriesToShow.length > 0 ? renderChangelogEntries(entriesToShow).markdown : "No changelog entries found.";
		const shown = entriesToShow.length;
		const titleCount = shown > 0 ? shown : view.kind === "last" ? view.count : shown;
		const title =
			view.kind === "full"
				? "Full Changelog"
				: view.kind === "last"
					? titleCount === 1
						? "Last Release"
						: `Last ${titleCount} Releases`
					: "Recent Changes";
		const hint =
			view.kind === "full"
				? ""
				: `\n\n${currentTheme().fg("dim", "Use")} ${bold("/changelog full")} ${currentTheme().fg("dim", "to view the complete changelog.")}`;

		this.#showMarkdownPanel(title, changelogMarkdown + hint);
	}

	handleHotkeysCommand(): void {
		if (!this.ctx.shell.native()) {
			this.#showMarkdownPanel("Keyboard Shortcuts", buildHotkeysMarkdown(this.ctx.keybindings));
			return;
		}
		// A native terminal gets a dismissable sheet with keycaps instead of a markdown table.
		this.#clearReport();
		this.#closeReportSheet();
		const { node, dispose } = createRoot(dispose => ({
			dispose,
			node: hotkeysSheetView({
				keybindings: this.ctx.keybindings,
				onClose: () => this.#closeReportSheet(),
			}) as UiNode,
		}));
		this.#showSheet(node, dispose, {
			page: false,
			role: "omp.overlay.hotkeys",
			head: "Keyboard shortcuts",
			focus: node,
		});
	}

	handleToolsCommand(): void {
		const session = this.ctx.commandSession();
		if (!session) return;
		const tools = buildToolsMarkdown({
			tools: session.agent.state.tools,
			mountedCommands: session.getToolCommandEntries(),
		});
		this.#showMarkdownPanel("Available Tools", tools);
	}

	async handleContextCommand(): Promise<void> {
		const session = this.ctx.commandSession();
		if (!session) return;
		if (!session.model) {
			this.ctx.showWarning("Context usage is unavailable: no model is selected for this session.");
			return;
		}
		// The estimate can wait on the first font scan. A report opened or a transcript reset
		// meanwhile wins; turns landing meanwhile only age the savings lines.
		const epoch = this.#reportEpoch;
		const snapcompact = await estimateSessionSnapcompactSavings(session);
		if (epoch !== this.#reportEpoch || session !== this.ctx.viewSession) return;
		const breakdown = computeSessionContextBreakdown(session, snapcompact);
		if (!(breakdown.contextWindow > 0) || !Number.isFinite(breakdown.contextWindow)) {
			this.ctx.showWarning("Context usage is unavailable: the model's context window is unknown or invalid.");
			return;
		}
		const data = buildSessionContextView(session, breakdown);
		this.#clearReport();
		this.#closeReportSheet();
		const size = this.ctx.shell.size;
		const model = new ContextViewerModel(
			data,
			() => size().rows,
			() => this.#closeReportSheet(),
			{ columns: () => size().columns, hour12: this.ctx.shell.hour12 },
		);
		// The viewer rebuilds its root as it changes view: its keys are taken on the sheet.
		const { view, dispose } = createRoot(dispose => ({
			dispose,
			view: contextViewerView(model),
		}));
		this.#showSheet(view, dispose, {
			// A full-screen page in a terminal; natively a sheet titled by the open category.
			page: !this.ctx.shell.native(),
			head: () => {
				model.rev();
				return contextHead(model);
			},
			onKey: key => model.key(key.id),
		});
	}

	async handleMemoryCommand(text: string): Promise<void> {
		const argumentText = text.slice(7).trim();
		const action = argumentText.split(/\s+/, 1)[0]?.toLowerCase() || "view";
		const session = this.ctx.commandSession();
		if (!session) return;
		const { settings } = session;
		const cwd = session.sessionManager.getCwd();
		const agentDir = settings.getAgentDir();
		const backend = await resolveMemoryBackend(settings);

		if (action === "view") {
			const payload = await backend.buildDeveloperInstructions(agentDir, cwd, settings, session);
			if (!payload) {
				this.ctx.showWarning("Memory payload is empty (memory backend off, disabled, or no memory available).");
				return;
			}
			this.#showMarkdownPanel("Memory Injection Payload", payload);
			return;
		}

		if (action === "reset" || action === "clear") {
			try {
				await backend.clear(agentDir, cwd, session);
				// Cleared memory must leave the prompt now, even while the cache is warm.
				await session.forceHeadFold();
				this.ctx.showStatus("Memory data cleared and system prompt refreshed.");
			} catch (error) {
				this.ctx.showError(`Memory clear failed: ${error instanceof Error ? error.message : String(error)}`);
			}
			return;
		}

		if (action === "enqueue" || action === "rebuild") {
			try {
				await backend.enqueue(agentDir, cwd, session);
				this.ctx.showStatus("Memory consolidation enqueued.");
			} catch (error) {
				this.ctx.showError(`Memory enqueue failed: ${error instanceof Error ? error.message : String(error)}`);
			}
			return;
		}
		if (action === "queue") {
			try {
				const payload = await backend.queuePreview?.({ agentDir, cwd, session });
				if (!payload) {
					this.ctx.showWarning(`Memory queue is not available for the ${backend.id} backend.`);
					return;
				}
				this.#showMarkdownPanel("Memory Queue", payload);
			} catch (error) {
				this.ctx.showError(`Memory queue failed: ${error instanceof Error ? error.message : String(error)}`);
			}
			return;
		}

		if (action === "sync") {
			try {
				await backend.enqueue(agentDir, cwd, session);
				this.ctx.showStatus("Memory consolidation ran.", feedback.receipt);
			} catch (error) {
				this.ctx.showError(`Memory sync failed: ${error instanceof Error ? error.message : String(error)}`);
			}
			return;
		}

		if (action === "stats" || action === "diagnose") {
			const hook = action === "stats" ? backend.stats : backend.diagnose;
			try {
				const payload = await hook?.(agentDir, cwd, session);
				if (!payload) {
					this.ctx.showWarning(memoryStatsUnavailableMessage(backend.id, action));
					return;
				}
				this.#showMarkdownPanel(`Memory ${action === "stats" ? "Stats" : "Diagnostics"}`, payload);
			} catch (error) {
				this.ctx.showError(`Memory ${action} failed: ${error instanceof Error ? error.message : String(error)}`);
			}
			return;
		}

		if (action === "mm") {
			await this.#handleMentalModelsSubcommand(argumentText);
			return;
		}

		this.ctx.showError("Usage: /memory <view|stats|diagnose|clear|reset|enqueue|rebuild|queue|sync|mm ...>");
	}

	async #handleMentalModelsSubcommand(argumentText: string): Promise<void> {
		// Parse: "mm <verb> [arg]"
		const parts = argumentText.split(/\s+/).slice(1);
		const verb = parts[0]?.toLowerCase() ?? "list";
		const arg = parts[1];

		const state = this.ctx.session.getHindsightSessionState();
		const primary = state && !state.aliasOf ? state : undefined;
		if (!primary) {
			this.ctx.showError("Hindsight backend is not active for this session.");
			return;
		}
		if (!primary.config.mentalModelsEnabled) {
			this.ctx.showError("Mental models are disabled (hindsight.mentalModelsEnabled = false).");
			return;
		}

		switch (verb) {
			case "list":
				await this.#mmList(primary);
				return;
			case "show":
				if (!arg) return this.ctx.showError("Usage: /memory mm show <id>");
				await this.#mmShow(primary, arg);
				return;
			case "refresh":
				await this.#mmRefresh(primary, arg);
				return;
			case "history":
				if (!arg) return this.ctx.showError("Usage: /memory mm history <id>");
				await this.#mmHistory(primary, arg);
				return;
			case "seed":
				await this.#mmSeed(primary);
				return;
			case "reload":
				await this.#mmReload(primary);
				return;
			case "delete":
			case "remove":
				if (!arg) return this.ctx.showError("Usage: /memory mm delete <id>");
				await this.#mmDelete(primary, arg);
				return;
			default:
				this.ctx.showError("Usage: /memory mm <list|show|refresh|history|seed|reload|delete>");
		}
	}

	async #mmList(state: HindsightSessionState): Promise<void> {
		const client: HindsightClientApi = state.client;
		try {
			const response = await client.listMentalModels(state.bankId, {
				detail: "metadata",
			});
			const items = response.items ?? [];
			if (items.length === 0) {
				this.ctx.showStatus(`No mental models on bank ${state.bankId}.`);
				return;
			}
			const lines = items
				.slice()
				.sort((a, b) => a.id.localeCompare(b.id))
				.map(summarizeMentalModel);
			this.#showMarkdownPanel(`Mental Models — ${state.bankId}`, lines.join("\n"));
		} catch (error) {
			this.ctx.showError(`mm list failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	async #mmShow(state: HindsightSessionState, id: string): Promise<void> {
		try {
			const model = await state.client.getMentalModel(state.bankId, id, {
				detail: "content",
			});
			if (!model) {
				this.ctx.showError(`Mental model not found: ${id}`);
				return;
			}
			const tags = model.tags && model.tags.length > 0 ? `\n_tags: ${model.tags.join(", ")}_` : "";
			const refreshed = model.last_refreshed_at ? `\n_last refreshed: ${model.last_refreshed_at}_` : "";
			const sourceQuery = model.source_query ? `\n\n**Source query:** ${model.source_query}` : "";
			const content = (model.content ?? "_(empty — background reflect may still be running)_").trim();
			this.#showMarkdownPanel(model.name, `**id:** \`${model.id}\`${tags}${refreshed}${sourceQuery}\n\n${content}`);
		} catch (error) {
			this.ctx.showError(`mm show failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	async #mmRefresh(state: HindsightSessionState, id: string | undefined): Promise<void> {
		try {
			if (id) {
				// Single-model refresh is explicit operator intent: bypass the
				// auto-refresh filter so curated/manual models can still be
				// refreshed on demand.
				await state.client.refreshMentalModel(state.bankId, id);
				this.ctx.showStatus(`Refresh queued for mental model ${id}.`);
			} else {
				// Bulk refresh: only touch models that opted into automatic
				// refresh via `trigger.refresh_after_consolidation`. Curated
				// models are reviewed before publishing and must not be
				// silently regenerated by a bank-wide refresh sweep. Reading
				// `detail: "content"` here is required because the trigger
				// field is excluded from `detail: "metadata"`.
				const list = await state.client.listMentalModels(state.bankId, {
					detail: "content",
				});
				const items = list.items ?? [];
				if (items.length === 0) {
					this.ctx.showStatus(`No mental models on bank ${state.bankId}.`);
					return;
				}
				const targets = items.filter(m => m.trigger?.refresh_after_consolidation === true);
				const skipped = items.length - targets.length;
				if (targets.length === 0) {
					this.ctx.showStatus(
						`No mental models opted into auto-refresh; ${skipped} curated model(s) left untouched. Pass an explicit id to refresh one of them.`,
					);
					return;
				}
				let queued = 0;
				for (const item of targets) {
					try {
						await state.client.refreshMentalModel(state.bankId, item.id);
						queued++;
					} catch (error) {
						this.ctx.showWarning(
							`Refresh failed for ${item.id}: ${error instanceof Error ? error.message : String(error)}`,
						);
					}
				}
				const skippedSuffix = skipped > 0 ? `; skipped ${skipped} curated model(s)` : "";
				this.ctx.showStatus(
					`Refresh queued for ${queued}/${targets.length} auto-refresh model(s)${skippedSuffix}.`,
				);
			}
			// Reload the cache after a brief grace so the new content (if the refresh
			// completes synchronously on the server) flows into the system prompt.
			await Bun.sleep(500);
			await reloadMentalModelsForSession(state.session);
		} catch (error) {
			this.ctx.showError(`mm refresh failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	async #mmHistory(state: HindsightSessionState, id: string): Promise<void> {
		try {
			const [model, history] = await Promise.all([
				state.client.getMentalModel(state.bankId, id, { detail: "content" }),
				state.client.getMentalModelHistory(state.bankId, id),
			]);
			if (!model) {
				this.ctx.showError(`Mental model not found: ${id}`);
				return;
			}
			if (history.length === 0) {
				this.ctx.showStatus(`No history recorded for ${id}.`);
				return;
			}
			// History is most-recent first. Each entry stores the content BEFORE that
			// change. To diff "what changed at entry N", compare entry N's
			// previous_content (= state before that change) with entry N-1's
			// previous_content (= state after that change, which was state before
			// the next change). For the most recent change, compare against the
			// model's CURRENT content.
			const sections: string[] = [];
			for (let i = 0; i < history.length; i++) {
				const before = history[i].previous_content ?? "";
				const after = i === 0 ? (model.content ?? "") : (history[i - 1].previous_content ?? "");
				const diff = diffMentalModelContent(before, after);
				sections.push(`### ${history[i].changed_at}\n\n\`\`\`diff\n${diff}\n\`\`\``);
			}
			this.#showMarkdownPanel(`History — ${model.name}`, sections.join("\n\n"));
		} catch (error) {
			this.ctx.showError(`mm history failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	async #mmSeed(state: HindsightSessionState): Promise<void> {
		try {
			const config = loadHindsightConfig(this.ctx.settings);
			const seeds = resolveSeedsForScope(
				{
					bankId: state.bankId,
					retainTags: state.retainTags,
					recallTags: state.recallTags,
					recallTagsMatch: state.recallTagsMatch,
				},
				config.scoping,
				config.mentalModelMaxTokens,
			);
			if (seeds.length === 0) {
				this.ctx.showStatus(`No built-in seeds apply to scoping=${config.scoping}.`);
				return;
			}
			const list = await state.client.listMentalModels(state.bankId, {
				detail: "metadata",
			});
			const existing = list.items ?? [];
			let created = 0;
			let skipped = 0;
			for (const seed of seeds) {
				if (seedAlreadyExists(seed, existing)) {
					skipped++;
					continue;
				}
				try {
					await state.client.createMentalModel(state.bankId, seed.name, seed.sourceQuery, {
						id: seed.id,
						tags: seed.tags.length > 0 ? seed.tags : undefined,
						maxTokens: seed.maxTokens,
						trigger: seed.trigger,
					});
					created++;
				} catch (error) {
					this.ctx.showWarning(
						`Seed failed for ${seed.id}: ${error instanceof Error ? error.message : String(error)}`,
					);
				}
			}
			this.ctx.showStatus(`Seeded ${created} new mental model(s); ${skipped} already present.`);
		} catch (error) {
			this.ctx.showError(`mm seed failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	async #mmReload(state: HindsightSessionState): Promise<void> {
		const ok = await reloadMentalModelsForSession(state.session);
		if (ok) {
			this.ctx.showStatus("Mental-model cache reloaded.");
		} else {
			this.ctx.showError("Reload failed (Hindsight backend not active or mental models disabled).");
		}
	}

	async #mmDelete(state: HindsightSessionState, id: string): Promise<void> {
		try {
			const removed = await state.client.deleteMentalModel(state.bankId, id);
			if (!removed) {
				this.ctx.showError(`Mental model not found: ${id}`);
				return;
			}
			// Drop the cached snippet so the closing tag does not silently keep
			// stale content in the system prompt until the next agent_end TTL.
			await reloadMentalModelsForSession(state.session);
			this.ctx.showStatus(`Deleted mental model ${id} from bank ${state.bankId}.`);
		} catch (error) {
			this.ctx.showError(`mm delete failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	async #runNewSessionFlow(options?: NewSessionOptions, label?: string): Promise<void> {
		if (this.ctx.session.isCompacting) {
			this.ctx.session.abortCompaction();
			while (this.ctx.session.isCompacting) {
				await Bun.sleep(10);
			}
		}
		if (!(await this.ctx.session.newSession(options))) return;
		// Unfocus any subagent before resetting the transcript so the new session starts on main.
		await this.ctx.unfocusSession();
		this.ctx.eventController.resetTranscriptAnchors();
		this.ctx.resetObserverRegistry();
		setSessionTerminalTitle(this.ctx.sessionManager.getSessionName(), this.ctx.sessionManager.getCwd());

		this.ctx.statusLine.refresh();
		this.ctx.statusLine.resetActiveTime();
		this.ctx.updateEditorBorderColor();
		this.ctx.clearTransientSessionUi({ sessionReplaced: true });
		this.ctx.resetTranscript();

		if (label) this.ctx.present(() => successLineView(label));
		await this.ctx.reloadTodos();
		// The old session's rows leave terminal scrollback too.
		this.ctx.shell.host?.replayHistory();
	}

	async handleClearCommand(): Promise<void> {
		await this.#runNewSessionFlow();
	}

	async handleFreshCommand(): Promise<void> {
		const result = this.ctx.session.freshSession();
		if (!result) {
			this.ctx.showWarning("Wait for the current response to finish or abort it before refreshing provider state.");
			return;
		}
		const stateLabel = result.closedProviderSessions === 1 ? "provider state" : "provider states";
		this.ctx.statusLine.refresh();
		this.ctx.showStatus(`Fresh provider session started (${result.closedProviderSessions} ${stateLabel} pruned).`);
	}

	async handleResetContextCommand(): Promise<void> {
		if (this.ctx.session.isCompacting) {
			this.ctx.session.abortCompaction();
			while (this.ctx.session.isCompacting) {
				await Bun.sleep(10);
			}
		}
		const result = await this.ctx.session.resetSessionContext();
		if (!result) {
			this.ctx.showWarning("Wait for the current response to finish or abort it before resetting the context.");
			return;
		}
		// Drop the rendered transcript so the UI matches the now-empty model
		// context (mirrors #runNewSessionFlow's teardown, minus the new session —
		// the session id, title, and transcript file all survive).
		this.ctx.eventController.resetTranscriptAnchors();
		this.ctx.statusLine.refresh();
		this.ctx.updateEditorBorderColor();
		this.ctx.clearTransientSessionUi();
		this.ctx.resetTranscript();
		const noun = result.droppedCount === 1 ? "message" : "messages";
		this.ctx.present(() =>
			successLineView(`Context reset — ${result.droppedCount} ${noun} dropped; session continues.`),
		);
		this.ctx.shell.host?.replayHistory();
	}

	async handleDeleteCommand(): Promise<void> {
		if (!this.ctx.sessionManager.getSessionFile()) {
			this.ctx.showError("Nothing to delete (in-memory session)");
			return;
		}
		await this.#runNewSessionFlow({ drop: true }, "Session deleted");
	}

	async handleForkCommand(placement?: "pane" | "window"): Promise<void> {
		if (placement !== undefined) {
			await this.#handleForkTerminalCommand(placement);
			return;
		}

		// A Tern pane fork leaves this session untouched, so it may run mid-turn.
		const tern = resolveTernPane(this.#forkTerminalDependencies.environment());
		if (tern && (await this.#forkIntoTern(tern, "pane")) === undefined) return;

		// An in-place fork moves this process onto the new file; a running turn
		// would finish there and leave the original transcript cut mid-turn.
		if (this.ctx.session.isStreaming) await this.ctx.session.abort();
		this.ctx.clearWorking();

		// After a `/fork`, the current session ID is changed to the forked one,
		// so the session ID before the fork is the one we want to show in the hint.
		const previousSessionId = this.ctx.sessionManager.isSessionOnDisk()
			? this.ctx.sessionManager.getSessionId()
			: undefined;

		const success = await this.ctx.session.fork();
		if (!success) {
			this.ctx.showError("Fork failed (session not persisted or cancelled)");
			return;
		}

		this.ctx.statusLine.refresh();

		this.ctx.present(() =>
			successLineView(
				previousSessionId
					? `Session forked · return to original: ${resumeCommand(previousSessionId)} or /resume ${previousSessionId}`
					: `Session forked`,
			),
		);
		const modelPresetWarning = unsavedModelPresetWarning(this.ctx.settings);
		if (modelPresetWarning) this.ctx.showWarning(modelPresetWarning);
	}

	async #handleForkTerminalCommand(placement: "pane" | "window"): Promise<void> {
		const dependencies = this.#forkTerminalDependencies;
		const environment = dependencies.environment();
		const classified = dependencies.classifyMultiplexer(environment);
		// Tern is no multiplexer, but opens the fork in a pane or tab of its own.
		const tern = classified === null ? resolveTernPane(environment) : null;
		if (tern) {
			const refusal = await this.#forkIntoTern(tern, placement);
			if (refusal !== undefined) this.ctx.showError(`Tern could not open the fork: ${refusal}`);
			return;
		}
		const multiplexer = detectTerminalLaunchMultiplexer(environment, classified);
		const placementInfo = getTerminalLaunchPlacement(multiplexer, placement);
		if ("error" in placementInfo) {
			this.ctx.showError(placementInfo.error);
			return;
		}

		if (this.ctx.session.isStreaming) {
			const confirmed = await this.ctx.showHookConfirm(
				"Fork while a response is running?",
				"The child may not include the partial response. Continue opening a fork? The current session will keep running here.",
				undefined,
				{ kind: "user" },
			);
			if (!confirmed) return;
		}

		const initialSessionFile = this.ctx.sessionManager.getSessionFile();
		if (!initialSessionFile) {
			this.ctx.showError("Cannot open a fork in another terminal: the current session has not been persisted yet.");
			return;
		}

		const childArgs = restartArgv(dependencies.argv(), FORK_LAUNCH_OVERRIDES);
		if (hasForkApiKeyOverride(childArgs)) {
			this.ctx.showError(
				"Cannot open a fork in another terminal when --api-key was supplied at startup; the key cannot be forwarded without exposing it in the multiplexer command. Configure provider credentials in the auth store and retry.",
			);
			return;
		}
		const shellGrammar = placementInfo.shellGrammar;
		if (shellGrammar === "posix") {
			const confirmed = await this.ctx.showHookConfirm(
				"Confirm destination shell compatibility",
				"This fork command uses POSIX shell syntax. Continue only if the destination's configured interactive shell accepts POSIX syntax; this cannot be inferred from the current terminal.",
				undefined,
				{ kind: "user" },
			);
			if (!confirmed) {
				this.ctx.showWarning("Fork cancelled: POSIX shell compatibility was not confirmed for the destination.");
				return;
			}
		}

		let saved: boolean;
		try {
			saved = await this.#saveForFork();
		} catch (error) {
			logger.error("Failed to flush the session before opening a terminal fork", { error });
			this.ctx.showError("Cannot open a fork in another terminal: failed to save the current session.");
			return;
		}

		const sessionFile = this.ctx.sessionManager.getSessionFile();
		if (!saved || !sessionFile) {
			this.ctx.showError("Cannot open a fork in another terminal: the current session is no longer persisted.");
			return;
		}
		const sourceSessionFile = path.resolve(sessionFile);
		try {
			await fs.access(sourceSessionFile);
		} catch {
			this.ctx.showError("Cannot open a fork in another terminal: the persisted session transcript is unavailable.");
			return;
		}

		try {
			const activeProfile = dependencies.getActiveProfile();
			const activeModel = this.ctx.session.model;
			if (activeProfile) childArgs.push("--profile", activeProfile);
			if (activeModel) childArgs.push("--model", `${activeModel.provider}/${activeModel.id}`);
			const activeThinkingLevel = this.ctx.session.configuredThinkingLevel();
			if (activeThinkingLevel !== undefined) childArgs.push("--thinking", activeThinkingLevel);
			// Forcing --model/--thinking marks the fork's cache shape as changed, which would
			// drop the inherited key. Automatic candidates travel in the source header;
			// forwarding them as --prompt-cache-key would bypass their model gate.
			if (
				this.ctx.session.agent.promptCacheKey !== undefined ||
				this.ctx.sessionManager.getHeader()?.taskPromptCacheKey === undefined
			) {
				childArgs.push("--prompt-cache-key", this.ctx.session.agent.promptCacheKey ?? this.ctx.session.sessionId);
			}
			childArgs.push("--fork", sourceSessionFile);
			// Pin only non-secret scope variables.
			const command = [
				...forkScopeEnvCommand({
					PI_CODING_AGENT_DIR: this.ctx.settings.getAgentDir(),
					PI_CONFIG_DIR: getConfigDirName(),
					OMP_PROFILE: activeProfile,
					PI_PROFILE: activeProfile,
					PI_CONFIG_FILES: this.ctx.settings.getConfigFiles().join(path.delimiter),
					PI_CODING_AGENT_SESSION_DIR: environment.PI_CODING_AGENT_SESSION_DIR,
					XDG_DATA_HOME: environment.XDG_DATA_HOME,
					XDG_STATE_HOME: environment.XDG_STATE_HOME,
					XDG_CACHE_HOME: environment.XDG_CACHE_HOME,
				}),
				...dependencies.resolveCliEntryCmd(),
				...childArgs,
			];
			const launchPlan = createDefaultTerminalLaunchRequest(
				multiplexer,
				placement,
				command,
				this.ctx.sessionManager.getCwd(),
				shellGrammar,
			);
			if ("error" in launchPlan) {
				this.ctx.showError(launchPlan.error);
				return;
			}

			const result = await dependencies.launchTerminal(launchPlan.request);
			if (result.warning) {
				this.ctx.showWarning(
					`Opened a fork in ${placementInfo.displayName}, but ${result.warning} This session continues here.`,
				);
				return;
			}
			this.ctx.showStatus(
				`Opened a fork in ${placementInfo.displayName} (${placementInfo.placementLabel}); this session continues here.`,
			);
		} catch (error) {
			logger.error("Failed to open a terminal fork", { multiplexer, error });
			this.ctx.showError(
				error instanceof TerminalLaunchError
					? `Could not open a fork in ${placementInfo.displayName}: ${error.message}`
					: `Could not open a fork in ${placementInfo.displayName}. See logs for details.`,
			);
		}
	}

	/**
	 * Write the session file a fork opened in another terminal reads as its omp starts. The file is
	 * otherwise created only by the first reply, so a fork during the first turn would find none.
	 * Resolves false when the session is not persisted at all (`--no-session`).
	 */
	async #saveForFork(): Promise<boolean> {
		await this.ctx.sessionManager.ensureOnDisk();
		await this.ctx.session.flushToDisk();
		return this.ctx.sessionManager.isSessionOnDisk();
	}

	/**
	 * `/fork` inside Tern pane `tern`: ask Tern to run `omp --fork` of this session in a new pane beside
	 * this one, or for `window` in a new tab after this one's, which keeps the original session (a Tern
	 * from before fork tabs opens a pane). Resolves undefined once the fork is Tern's, else why Tern did
	 * not take it (an unsaved session, Tern unreachable or without `fork`, or Tern refusing it) for bare
	 * `/fork` to fork in place and `/fork pane|window` to report. Once the request is out, an
	 * unconfirmed one is reported here rather than retried, since Tern may still open the fork.
	 */
	async #forkIntoTern(tern: TernPane, placement: "pane" | "window"): Promise<string | undefined> {
		const client = new TernSocketClient({ socketPath: tern.socketPath });
		let forked: TernForked;
		try {
			try {
				await client.connect();
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				logger.debug("Tern unreachable for /fork", { error: message });
				return message;
			}
			if (!client.supports("fork")) return "this Tern build cannot open forks; update Tern";
			if (!(await this.#saveForFork())) return "the current session is not persisted";
			try {
				forked = await client.fork(
					placement === "window" ? { block: tern.pane, tab: true } : { block: tern.pane },
					{ timeoutMs: TERN_FORK_TIMEOUT_MS },
				);
			} catch (error) {
				if (error instanceof TernError && !TERN_FORK_UNCONFIRMED[error.kind]) {
					const details = { kind: error.kind, error: error.message };
					if (error.kind === "failed") logger.warn("Tern could not open the fork", details);
					else logger.debug("Tern refused the fork", details);
					return error.message;
				}
				this.ctx.showError(
					`Tern did not confirm the fork: ${error instanceof Error ? error.message : String(error)}`,
				);
				return undefined;
			}
		} finally {
			client.close();
		}
		const notes: string[] = [];
		if (placement === "window" && forked.tab === undefined) notes.push("this Tern opens forks only in panes");
		if (this.ctx.session.isStreaming) notes.push("the running response continues here, not in the fork");
		const where = forked.tab === undefined ? "pane" : "tab";
		this.ctx.present(() => successLineView([`Session forked into a new ${where}`, ...notes].join(" · ")));
		return undefined;
	}

	/**
	 * Opens a /btw branch in a Tern block beside this one, as bare `/fork` does, leaving this session where it
	 * is. Tern's own `fork` request copies the session as it stands, so this writes the branch and has Tern run
	 * it. False outside Tern, or when that command would expose an API key given at startup.
	 */
	async openBtwBranch(leafId: string, turns: readonly BtwHistoryTurn[]): Promise<boolean> {
		const dependencies = this.#forkTerminalDependencies;
		const environment = dependencies.environment();
		const tern = resolveTernPane(environment);
		const ternExe = environment.TERN_EXE?.trim();
		if (!tern || !ternExe || hasForkApiKeyOverride(dependencies.argv())) return false;
		const branch = await this.ctx.session.writeBtwBranch(leafId, turns);
		const cwd = this.ctx.sessionManager.getCwd();
		const launch = buildResumeArgv(branch.file, cwd, { launchArgs: dependencies.argv(), report: true });
		const error = await dependencies.runTern([
			ternExe,
			"split",
			String(tern.pane),
			"right",
			"--cwd",
			cwd,
			"--",
			...launch,
		]);
		if (error === undefined) {
			this.ctx.present(() => successLineView("Branched /btw into a new pane"));
		} else {
			logger.warn("Tern could not open the /btw branch", { error });
			this.ctx.showError(`Tern could not open the /btw branch: ${error} · /resume ${branch.id} opens it here`);
		}
		return true;
	}

	/**
	 * `/move` — relocate the current session to a different directory.
	 *
	 * With no `targetPath` (TUI only), opens an autocomplete overlay so the user
	 * can pick or type a directory. With a `targetPath`, resolves it directly.
	 * If the target directory does not exist, the user is asked whether to create
	 * it. The active session file and artifacts are moved into the target
	 * directory's session bucket so `/resume` from that directory can find it.
	 * A running turn is interrupted first (see `#relocateSession`), and the move
	 * leaves a notice in the transcript for the model, except in an empty
	 * session, which moves without a word, as if it had started there.
	 */
	async handleMoveCommand(targetPath?: string): Promise<void> {
		let input: string | undefined = targetPath?.trim() || undefined;

		// No argument in TUI mode: open the path autocomplete overlay.
		if (!input) {
			const result = await this.ctx.showHookCustom<MoveOverlayResult | undefined>(
				(_ui, _theme, _keybindings, done) =>
					moveOverlayView({
						cwd: this.ctx.sessionManager.getCwd(),
						source: moveDirectorySource,
						onDone: done,
					}),
				{ overlay: true },
			);
			if (!result) return; // cancelled
			input = result.directory;
		}

		const unquoted = stripOuterDoubleQuotes(input);
		if (!unquoted) {
			this.ctx.showError("Usage: /move <path>");
			return;
		}

		const cwd = this.ctx.sessionManager.getCwd();
		const resolvedPath = resolveToCwd(unquoted, cwd);

		// If the directory doesn't exist, offer to create it.
		let isDirectory: boolean;
		try {
			isDirectory = (await fs.stat(resolvedPath)).isDirectory();
		} catch {
			isDirectory = false;
		}

		if (!isDirectory) {
			const parentDir = path.dirname(resolvedPath);
			let parentExists = false;
			try {
				parentExists = (await fs.stat(parentDir)).isDirectory();
			} catch {
				parentExists = false;
			}
			if (!parentExists) {
				this.ctx.showError(`Cannot create "${path.basename(resolvedPath)}": parent directory does not exist`);
				return;
			}
		}
		// Read before a running turn is interrupted: an empty session moves without a word.
		const quiet = isEmptySession(this.ctx.session);
		const moved = await this.#withSessionMove(async () => {
			if (!isDirectory) {
				const confirmed = await this.ctx.showHookConfirm(
					"Create directory?",
					`"${path.basename(resolvedPath)}" does not exist. Create it?`,
					undefined,
					{ kind: "user" },
				);
				if (!confirmed) return false;
				try {
					await fs.mkdir(resolvedPath, { recursive: true });
				} catch (err) {
					this.ctx.showError(`Failed to create directory: ${err instanceof Error ? err.message : String(err)}`);
					return false;
				}
			}
			// A turn still running would keep issuing tool calls against the directory
			// being left, so stop it first; the paused drain keeps its withdrawn
			// messages from restarting a turn in the old cwd while the move lands.
			if (this.ctx.session.isStreaming) {
				await this.ctx.session.withQueueDrainPaused(() => this.ctx.session.abort({ reason: USER_INTERRUPT_LABEL }));
			}
			return this.#relocateSession(resolvedPath);
		});
		if (moved && !quiet) {
			this.ctx.present(() => successLineView(`Moved to ${resolvedPath}`));
			await announceSessionMove(this.ctx.session, {
				fromCwd: cwd,
				cwd: resolvedPath,
			});
		}
	}

	/**
	 * `/wt [<branch>]` — fork the checkout into a new worktree (an ovnfs
	 * checkout when ovnfs is found, else a linked git worktree) on
	 * `branch` (default `wt/<timestamp>`), carrying uncommitted changes along
	 * unless `keepChanges` is false, then relocate the session there like `/move`.
	 * A running turn is interrupted first — creating the worktree and cleaning the
	 * source checkout rewrite the directory it is working in — and the move leaves
	 * a notice in the transcript. Returns the worktree only when the session now
	 * lives in it.
	 */
	async handleWorktreeCommand(
		branch?: string,
		options: { keepChanges?: boolean } = {},
	): Promise<SessionWorktree | undefined> {
		let created: SessionWorktree | undefined;
		await this.#withSessionMove(async () => {
			const branchName = branch?.trim() || defaultSessionWorktreeBranch();
			const cwd = this.ctx.sessionManager.getCwd();
			// Creating the worktree and cleaning the source checkout rewrite the directory a
			// running turn works in, so stop it first; the paused drain keeps its withdrawn
			// messages from restarting a turn in the source checkout while the move lands.
			if (this.ctx.session.isStreaming) {
				await this.ctx.session.withQueueDrainPaused(() => this.ctx.session.abort({ reason: USER_INTERRUPT_LABEL }));
			}
			this.ctx.showWorking("maintenance", {
				label: `Creating worktree on ${branchName}…`,
				startedAt: Date.now(),
			});
			let worktree: SessionWorktree;
			try {
				worktree = await createSessionWorktree(cwd, this.ctx.settings, branchName, {
					...options,
					session: this.ctx.sessionManager.getSessionId(),
				});
			} catch (err) {
				this.ctx.showError(`Worktree creation failed: ${err instanceof Error ? err.message : String(err)}`);
				return false;
			} finally {
				this.ctx.clearWorking("maintenance");
			}
			if (worktree.cloneError) {
				logger.warn("worktree clone fell back to plain checkout", {
					path: worktree.path,
					error: worktree.cloneError,
				});
			}
			if (!(await this.#relocateSession(worktree.path))) return false;
			created = worktree;
			const cleanup = worktree.keptChanges
				? await cleanSourceCheckoutIfConfigured(cwd, this.ctx.settings)
				: { cleaned: false, errorMessage: undefined };
			if (cleanup.errorMessage !== undefined) {
				this.ctx.showWarning(`Worktree created, but cleaning source checkout failed: ${cleanup.errorMessage}`);
			}
			this.ctx.present(() => successLineView(formatSessionWorktreeSummary(worktree, cleanup.cleaned)));
			return true;
		});
		if (created)
			await announceSessionMove(this.ctx.session, {
				fromCwd: created.sourceCwd,
				cwd: created.path,
			});
		return created;
	}

	/**
	 * Runs the `post-checkout` hook of a worktree `/wt` created under a status spinner, then shows
	 * its warnings. It removes only its own row, so a turn's working loader survives the hook's end;
	 * a turn starting or ending during the hook clears the status rows, spinner included.
	 */
	async runWorktreeHook(worktree: SessionWorktree): Promise<void> {
		// The status row is a turn's while one runs: the hook shows there only when it is free.
		const shown = this.ctx.working === undefined;
		if (shown)
			this.ctx.showWorking("maintenance", {
				label: "Running post-checkout hook…",
				startedAt: Date.now(),
			});
		let warnings: string[];
		try {
			warnings = await runSessionWorktreeHook(worktree, this.ctx.session);
		} finally {
			if (shown) this.ctx.clearWorking("maintenance");
		}
		for (const warning of warnings) this.ctx.showWarning(warning);
	}

	/** Save source settings before acquiring the gate for a complete relocation operation. */
	async #withSessionMove(operation: () => Promise<boolean>): Promise<boolean> {
		try {
			await this.ctx.settings.flush();
		} catch (err) {
			this.ctx.showError(`Failed to save pending settings: ${err instanceof Error ? err.message : String(err)}`);
			return false;
		}

		return this.ctx.withBtwSessionMove(operation);
	}

	/** Relocate only while #withSessionMove holds the BTW gate; false means no successful move. */
	async #relocateSession(resolvedPath: string): Promise<boolean> {
		if (resolvedPath === path.resolve(this.ctx.sessionManager.getCwd())) return false;

		const previousState = this.ctx.sessionManager.captureState();
		try {
			await this.ctx.session.moveSession(resolvedPath);
		} catch (err) {
			this.ctx.showError(`Move failed: ${err instanceof Error ? err.message : String(err)}`);
			return false;
		}
		// A failed move applies the source cwd again after rolling the session file back. Only the last
		// application's memory warning names where the session ends up, so it shows once they all settled.
		let memoryWarning: string | undefined;
		const applyCwdChange = (cwd: string, restore: boolean): Promise<boolean> => {
			memoryWarning = undefined;
			return this.ctx.applyCwdChange(cwd, {
				restore,
				onWarning: warning => {
					memoryWarning = warning;
				},
			});
		};
		try {
			let applied = false;
			try {
				applied = await applyCwdChange(resolvedPath, false);
			} catch (error) {
				await this.#restoreAfterMoveFailure(previousState, applyCwdChange, error);
				return false;
			}
			if (!applied) {
				await this.#restoreAfterMoveFailure(previousState, applyCwdChange);
				return false;
			}

			this.ctx.updateEditorBorderColor();
			await this.ctx.reloadTodos();
			return true;
		} finally {
			// A rollback that ended in shutdown disposed the session; nothing is left to warn about.
			if (memoryWarning && !this.ctx.session.isDisposed) this.ctx.showWarning(memoryWarning);
		}
	}

	async handleRenameCommand(title: string): Promise<void> {
		const session = this.ctx.commandSession();
		if (!session) return;
		const { sessionManager } = session;
		const sessionId = sessionManager.getSessionId();
		const signal = session.titleGenerationSignal;
		let titleRevision = sessionManager.titleRevision;
		const isCurrent = () =>
			this.ctx.viewSession === session &&
			!signal.aborted &&
			sessionManager.getSessionId() === sessionId &&
			sessionManager.titleRevision === titleRevision;
		try {
			const persistence = sessionManager.setSessionName(title, "user");
			titleRevision = sessionManager.titleRevision;
			const stored = await persistence;
			if (!isCurrent()) return;
			if (!stored) {
				this.ctx.showError("Session name cannot be empty.");
				return;
			}
			const name = sessionManager.getSessionName()!;
			this.ctx.showStatus(`Session renamed to "${name}".`, feedback.state);
		} catch (err) {
			if (!isCurrent()) return;
			this.ctx.showError(`Rename failed: ${err instanceof Error ? err.message : String(err)}`);
		}
	}

	async handleBashCommand(command: string, excludeFromContext = false): Promise<void> {
		const isDeferred = this.ctx.session.isStreaming;
		const shouldPersistCwd = isPersistentShellCdCommand(command);
		if (isDeferred && shouldPersistCwd) {
			this.ctx.showWarning("Wait for the current response to finish or abort it before changing directories.");
			return;
		}

		if (shouldPersistCwd) {
			await this.#withSessionMove(() => this.#executeBashCommand(command, excludeFromContext, isDeferred, true));
		} else {
			await this.#executeBashCommand(command, excludeFromContext, isDeferred, false);
		}
	}

	/** Returns whether shell execution committed a cwd relocation, not whether the shell command succeeded. */
	async #executeBashCommand(
		command: string,
		excludeFromContext: boolean,
		isDeferred: boolean,
		shouldPersistCwd: boolean,
	): Promise<boolean> {
		const run = new ExecRun({
			kind: "bash",
			source: command,
			excluded: excludeFromContext,
			ptyViewport: this.#ptyViewport(),
		});
		run.setExpanded(this.ctx.toolOutputExpanded);
		this.ctx.bashRun = run;
		// Provisional until the session records the run.
		const presentation = this.ctx.presentExecRun(run, { deferred: isDeferred });
		let detachInput: (() => void) | undefined;
		let finished = false;

		try {
			const result = await this.ctx.session.executeBash(command, chunk => run.appendOutput(chunk), {
				excludeFromContext,
				onRecorded: message => presentation.record(message),
				useUserShell: true,
				// User-shell zsh/fish `!` commands run on a headless PTY; raw
				// bytes render through the run's vterm replay (color-safe).
				pty: {
					...this.#ptyViewport(),
					onChunk: chunk => void run.appendPtyChunk(chunk),
					onStdin: write => {
						if (finished) return;
						// A TSP field without a mode handles printable keys itself and sends
						// `edit` packets instead of raw input. Mark it while the PTY owns
						// the keyboard so Tern delivers those keys to the interceptor.
						detachInput = this.#forwardKeysToPty(run, write);
						this.ctx.composer.setKeyPassthrough(true);
					},
				},
			});
			const meta = outputMeta().truncationFromSummary(result, { direction: "tail" }).get();
			run.setComplete(result.exitCode, result.cancelled, {
				output: result.output,
				truncation: meta?.truncation,
				artifactError: meta?.artifactError,
				minimized: result.minimized,
				images: result.images,
				showImages: cfgTerminalShowImages.get(this.ctx.settings),
			});
			try {
				if (shouldPersistCwd) return await this.#applyBashResultCwd(result);
			} catch (error) {
				this.ctx.showError(
					`Bash command completed, but OMP failed to update its working directory: ${
						error instanceof Error ? error.message : "Unknown error"
					}`,
				);
			}
		} catch (error) {
			run.setComplete(undefined, false);
			this.ctx.showError(`Bash command failed: ${error instanceof Error ? error.message : "Unknown error"}`);
		} finally {
			finished = true;
			detachInput?.();
			if (detachInput) this.ctx.composer.setKeyPassthrough(false);
			if (this.ctx.bashRun === run) this.ctx.bashRun = undefined;
			// The recorded run is context now (the context meter counts it), and it may have moved HEAD.
			this.ctx.statusLine.refreshVcs();
		}
		return false;
	}

	/** The PTY size of a `!` run: its frame's inner area on the current terminal. */
	#ptyViewport(): { cols: number; rows: number } {
		const { columns, rows } = untrack(this.ctx.shell.size);
		return { cols: Math.max(20, columns - 2), rows: Math.max(5, rows - 4) };
	}

	/**
	 * Routes composer keystrokes to a running `!` command's PTY so it can answer
	 * its own prompts (`read`, shell-startup questions), like a foreground job.
	 * The interrupt key still cancels; focused dialogs and mouse reports keep
	 * their input. Returns the detach function.
	 */
	#forwardKeysToPty(run: ExecRun, write: (data: string) => void): () => void {
		return this.ctx.interceptInput(event => {
			if (this.ctx.shell.focused() !== this.ctx.composer.field) return false;
			if (event.type === "paste") {
				write(`\x1b[200~${event.paste.text}\x1b[201~`);
				return true;
			}
			if (event.type !== "key") return false;
			if (this.ctx.keybindings.matches(event.key, "app.interrupt")) return false;
			const bytes = run.ptyInput(event.key);
			if (bytes) write(bytes);
			return true;
		});
	}

	async #applyBashResultCwd(result: BashResult): Promise<boolean> {
		if (result.cancelled || result.exitCode !== 0 || !result.workingDir) return false;
		if (!path.isAbsolute(result.workingDir)) return false;

		const resolvedPath = path.resolve(result.workingDir);
		if (resolvedPath === path.resolve(this.ctx.sessionManager.getCwd())) return false;

		let isDirectory = false;
		try {
			isDirectory = (await fs.stat(resolvedPath)).isDirectory();
		} catch {
			isDirectory = false;
		}
		if (!isDirectory) return false;

		return this.#relocateSession(resolvedPath);
	}

	async handlePythonCommand(code: string, excludeFromContext = false): Promise<void> {
		const isDeferred = this.ctx.session.isStreaming;
		const run = new ExecRun({
			kind: "eval",
			source: code,
			excluded: excludeFromContext,
			language: "python",
		});
		run.setExpanded(this.ctx.toolOutputExpanded);
		this.ctx.pythonRun = run;
		// Provisional until the session records the cell.
		const presentation = this.ctx.presentExecRun(run, { deferred: isDeferred });

		try {
			const result = await this.ctx.session.executePython(code, chunk => run.appendOutput(chunk), {
				excludeFromContext,
				onRecorded: message => presentation.record(message),
			});
			const meta = outputMeta().truncationFromSummary(result, { direction: "tail" }).get();
			run.setComplete(result.exitCode, result.cancelled, {
				output: result.output,
				truncation: meta?.truncation,
				artifactError: meta?.artifactError,
			});
		} catch (error) {
			run.setComplete(undefined, false);
			this.ctx.showError(`Python execution failed: ${error instanceof Error ? error.message : "Unknown error"}`);
		}

		if (this.ctx.pythonRun === run) this.ctx.pythonRun = undefined;
		// The recorded cell is context now (the context meter counts it), and it may have moved HEAD.
		this.ctx.statusLine.refreshVcs();
	}

	async handleCompactCommand(
		customInstructions?: string,
		mode?: CompactMode,
		beforeFlush?: (outcome: CompactionOutcome) => void | Promise<void>,
		options?: Pick<CompactOptions, "internalGuidance" | "readerModel">,
	): Promise<CompactionOutcome> {
		const entries = this.ctx.sessionManager.getEntries();
		const messageCount = entries.filter(e => e.type === "message").length;

		if (messageCount < 2) {
			this.ctx.showWarning("Nothing to compact (no messages yet)");
			return "ok";
		}

		// `internalGuidance` is a private summarizer directive (plan-mode
		// "Approve and compact context") that MUST stay off the public
		// `customInstructions` channel of the `session_before_compact` extension
		// hook — extensions treat that field as user focus and would otherwise
		// bias the summary toward the plan boilerplate (issue #4359). Ride it
		// through as a CompactOptions field instead. That caller also dispatches
		// the execution turn itself, so the compaction must not resume the
		// plan-approval turn it aborted.
		if (options?.internalGuidance) {
			return this.executeCompaction(
				{
					internalGuidance: options.internalGuidance,
					suppressContinuation: true,
					...(mode ? { mode } : {}),
				},
				false,
				beforeFlush,
				mode,
				options.readerModel,
			);
		}
		return this.executeCompaction(customInstructions, false, beforeFlush, mode, options?.readerModel);
	}

	/**
	 * Run the `/compact` queued for the next yield once the session goes quiet. One watcher serves the
	 * request from the moment it is queued, so no single event (a setup that bails without an
	 * `agent_end`) can strand it; later calls join the running watcher.
	 * Follow-ups queued behind the request wait in `compactionQueuedMessages` and flush once it ends.
	 */
	runYieldCompaction(): Promise<void> {
		this.#yieldCompactionWatcher ??= this.#watchYieldCompaction().finally(() => {
			this.#yieldCompactionWatcher = undefined;
		});
		return this.#yieldCompactionWatcher;
	}

	/**
	 * Apply the steps of a `=>` list held in `compactionQueuedMessages` (from its first slash command on)
	 * once the run yields: each pass flushes the leading commands plus the first prompt, then waits for
	 * the turn that prompt starts to yield before the next pass. Later calls join the running watcher.
	 */
	runQueuedStepsAtYield(): Promise<void> {
		if (this.#queuedStepsWatcher) return this.#queuedStepsWatcher;
		const session = this.ctx.session;
		// Read from the turn's own events: compaction can rewrite the transcript while the step runs.
		const lastStep: HeldStepTurn = { sent: false, failed: false };
		const unsubscribe = session.subscribe(event => {
			if (lastStep.sent && event.type === "message_end" && event.message.role === "assistant") {
				lastStep.failed = event.message.stopReason === "error";
			}
		});
		this.#queuedStepsWatcher = this.#watchQueuedSteps(session, lastStep).finally(() => {
			unsubscribe();
			this.#queuedStepsWatcher = undefined;
		});
		return this.#queuedStepsWatcher;
	}

	async #watchQueuedSteps(session: AgentSession, lastStep: HeldStepTurn): Promise<void> {
		while (this.ctx.queuedStepsOrigin) {
			const quiet = await sessionWentQuiet(this.ctx, session);
			const origin = this.ctx.queuedStepsOrigin;
			if (this.ctx.session !== session || !origin) return;
			// A queued `/compact` owns the queue until it ran; its watcher flushes what follows it. Builtins act
			// on the viewed session, so the steps also wait while a subagent is focused instead of applying there.
			if (this.ctx.yieldCompaction || session.isCompacting || !quiet || this.ctx.focusedAgentId) {
				await Bun.sleep(10);
				continue;
			}
			const held = this.ctx.compactionQueuedMessages;
			if (held.length === 0) {
				this.ctx.queuedStepsOrigin = undefined;
				return;
			}
			// The last step's turn ended in a provider error that no retry recovered: the rest depended on it.
			if (lastStep.failed) {
				this.ctx.restoreCompactionQueueToEditor("Step failed: queued steps returned to the editor");
				return;
			}
			if (!continuesConversation(this.ctx.sessionManager, origin)) {
				this.ctx.restoreCompactionQueueToEditor();
				return;
			}
			// One step at a time, the rest still held and visible: Esc while a step runs (a command with a turn
			// of its own, a prompt's turn) takes every later step back, and later input stays behind them. The
			// flush returns once the step settled, its turn included, so a late refusal still fails it.
			const entry = held[0]!;
			lastStep.sent = true;
			lastStep.failed = false;
			await this.ctx.flushCompactionQueue({ willRetry: false, step: true });
			if (!this.ctx.queuedStepsOrigin) {
				// Esc or a conversation change took the steps back while this one ran; a step it puts back
				// afterwards (a drop that raced the stop) follows them.
				if (this.ctx.compactionQueuedMessages.includes(entry)) {
					this.ctx.queuedStepsOrigin = origin;
					this.ctx.restoreCompactionQueueToEditor("Run stopped: queued steps returned to the editor");
				}
				return;
			}
			// A failed step (a command that threw, a refused prompt) is back at the front.
			if (this.ctx.compactionQueuedMessages[0] === entry) {
				this.ctx.restoreCompactionQueueToEditor("Queued steps returned to the editor");
				return;
			}
			// A command may have moved the conversation on (`/new`, `/resume`): the rest follows it.
			this.ctx.queuedStepsOrigin = conversationPosition(this.ctx.sessionManager);
			this.ctx.updatePendingMessagesDisplay();
		}
	}

	async #watchYieldCompaction(): Promise<void> {
		let request = this.ctx.yieldCompaction;
		if (!request) return;
		const session = this.ctx.session;
		while (true) {
			const quiet = await sessionWentQuiet(this.ctx, session);
			if (this.ctx.session !== session) return;
			if (this.ctx.yieldCompaction !== request) {
				// Dequeued (and maybe queued again): serve whatever request is pending now.
				if (!this.ctx.yieldCompaction) return;
				request = this.ctx.yieldCompaction;
				continue;
			}
			if (quiet) break;
			await Bun.sleep(10);
		}
		if (!continuesConversation(this.ctx.sessionManager, request)) {
			// Switched sessions or navigated the tree (both may reuse this `AgentSession`): nothing queued
			// for the old position may compact or run here.
			this.ctx.restoreCompactionQueueToEditor();
			return;
		}
		this.ctx.yieldCompaction = undefined;
		// The request leaves; its position stays with the follow-ups it held until they flush.
		this.ctx.compactionQueueOrigin = {
			sessionId: request.sessionId,
			leafId: request.leafId,
		};
		this.ctx.updatePendingMessagesDisplay();
		if (session.isCompacting) {
			// Another pass (auto, or an extension's `ctx.compact()`) already compacts.
			const label = compactionLabel(request.mode, "pending", currentTheme().symbols);
			this.ctx.showStatus(`${label} skipped: context is already compacting`);
			while (session.isCompacting) {
				await Bun.sleep(10);
			}
			await this.ctx.flushCompactionQueue({ willRetry: false });
			return;
		}
		// `executeCompaction` calls the hook right before it flushes the queue; "Nothing to compact"
		// returns before both, so the held follow-ups are released here instead.
		let compactionFlushes = false;
		await this.handleCompactCommand(request.instructions, request.mode, () => {
			compactionFlushes = true;
		});
		if (!compactionFlushes) await this.ctx.flushCompactionQueue({ willRetry: false });
	}

	/**
	 * TUI handler for `/shake`. `elide` drops heavy structural content,
	 * `images` strips image blocks, and `thinking` drops the thinking blocks the
	 * request rebuilds and clears interrupted-thinking notes, keeping the turns
	 * it replays natively. Reports counts without changing visible history.
	 */
	async handleShakeCommand(mode: ShakeMode): Promise<void> {
		let result: ShakeResult;
		try {
			result = await this.ctx.session.shake(mode);
		} catch (error) {
			const label = compactionLabel("shake", "pending", currentTheme().symbols);
			this.ctx.showError(`${label} failed: ${error instanceof Error ? error.message : String(error)}`);
			return;
		}

		if (!countShakenItems(result)) {
			this.ctx.showStatus(formatShakeSummary(result));
			return;
		}
		this.ctx.statusLine.refresh();
		const label = compactionLabel(result.usedSpotlight ? "spotlight" : "shake", "done", currentTheme().symbols);
		// The shake's token divider confirms it; the counts are text-terminal detail.
		this.ctx.showStatus(formatShakeSummary(result, label), feedback.state);
	}

	async executeCompaction(
		customInstructionsOrOptions?: string | CompactOptions,
		isAuto = false,
		beforeFlush?: (outcome: CompactionOutcome) => void | Promise<void>,
		mode?: CompactMode,
		readerModel?: Model,
	): Promise<CompactionOutcome> {
		const instructions = typeof customInstructionsOrOptions === "string" ? customInstructionsOrOptions : undefined;
		const baseOptions = typeof customInstructionsOrOptions === "object" ? customInstructionsOrOptions : undefined;
		const effectiveMode = mode ?? baseOptions?.mode;
		const options =
			baseOptions || effectiveMode || readerModel
				? {
						...baseOptions,
						mode: effectiveMode,
						readerModel: readerModel ?? baseOptions?.readerModel,
					}
				: undefined;
		const session = this.ctx.session;
		const background = effectiveMode !== undefined && findCompactMode(effectiveMode)?.background === true;
		if (
			session.isBackgroundCompacting ||
			(background && session.isCompacting) ||
			// A foreground `/compact` already running on this session (the composer stays usable while
			// another view is focused).
			(!background && this.ctx.eventController.compactionWorkingSpec(session)?.kind === "maintenance")
		) {
			this.ctx.showWarning("Context compaction is already in progress");
			return "failed";
		}
		const sessionId = background ? this.ctx.sessionManager.getSessionId() : undefined;
		const inView = () =>
			this.ctx.viewSession === session && (!background || this.ctx.sessionManager.getSessionId() === sessionId);

		const verb = compactionLabel(effectiveMode, "running", currentTheme().symbols);
		const label = `${verb}${isAuto ? " automatically" : ""}${background ? " in the background" : ""}`;
		const startedAt = Date.now();
		let manualSpec: WorkingSpec | undefined;
		if (background) {
			// The composer stays free: the run takes the status row only while no turn holds it.
			this.ctx.hud.status.background.run.set({
				label,
				startedAt,
				interruptKey: appInterruptKeys(this.ctx.keybindings)[0],
			});
		} else {
			manualSpec = {
				label: `${label}…`,
				startedAt,
				variant: { kind: "compaction" },
				interruptKey: this.ctx.viewInterruptKey(),
			};
			this.ctx.eventController.setManualCompactionSpec(session, manualSpec);
			if (this.ctx.viewSession === session) {
				this.ctx.showWorking("maintenance", manualSpec);
			}
		}

		let outcome: CompactionOutcome = "ok";
		try {
			let result;
			try {
				result = await session.compact(instructions, options);
			} finally {
				if (background) {
					this.ctx.hud.status.background.run.set(undefined);
				} else {
					if (manualSpec) this.ctx.eventController.clearManualCompactionSpec(session, manualSpec);
					if (this.ctx.viewSession === session) {
						this.ctx.clearWorking("maintenance");
					}
				}
			}
			if (inView()) {
				const method = completedCompactionMethod(result, effectiveMode);
				// Shakes edit only the model context and append their own divider; the transcript stays.
				if (method !== "shake" && method !== "spotlight") {
					this.ctx.rebuildChatFromMessages({ reuseRows: true });
					// Rebuilding resets the transcript's emission ledger (#12140).
					this.ctx.shell.host?.replayHistory({ preserveDock: true });
				}
				this.ctx.statusLine.refresh();
				// Every completed compaction leaves a token divider, its sole confirmation in Tern.
				this.ctx.showStatus(compactionLabel(method, "done", currentTheme().symbols), feedback.state);
			}
		} catch (error) {
			if (error instanceof ManualCompactionNoOpError) {
				// Nothing changed and the transcript is already compact: callers proceed as after a summary.
				if (inView()) this.ctx.showWarning(error.message);
			} else if (error instanceof CompactionCancelledError) {
				outcome = "cancelled";
				if (inView()) {
					const label = compactionLabel(effectiveMode, "pending", currentTheme().symbols);
					this.ctx.showError(
						error.message === "Compaction cancelled"
							? `${label} cancelled`
							: `${label} cancelled: ${error.message}`,
					);
				}
			} else {
				outcome = "failed";
				const message = error instanceof Error ? error.message : String(error);
				logger.error("Compaction failed", { error: message });
				if (inView()) {
					const label = compactionLabel(effectiveMode, "pending", currentTheme().symbols);
					this.ctx.showError(`${label} failed: ${message}`);
				}
			}
		}
		// A plan approval may switch models before queued input can dispatch.
		if (beforeFlush) await beforeFlush(outcome);
		if (!background) await this.ctx.flushCompactionQueue({ willRetry: false });
		return outcome;
	}
}

const BAR_WIDTH_MAX = 24;
const COLUMN_WIDTH_MIN = 4;

function renderJobLine(job: AsyncJobSnapshotItem, now: number): string {
	const duration = formatDuration(Math.max(0, (job.endTime ?? now) - job.startTime));
	const status = formatJobStatus(job.status);
	return `${currentTheme().fg("dim", job.id)} ${currentTheme().fg("dim", `[${job.type}]`)} ${status} ${currentTheme().fg("dim", `(${duration})`)}`;
}

function formatJobStatus(status: AsyncJobSnapshotItem["status"]): string {
	if (status === "running") return currentTheme().fg("warning", "running");
	if (status === "completed") return currentTheme().fg("success", "completed");
	if (status === "cancelled") return currentTheme().fg("dim", "cancelled");
	return currentTheme().fg("error", "failed");
}

function truncateJobLabel(label: string, maxWidth: number): string {
	if (visibleWidth(label) <= maxWidth) return label;
	if (maxWidth <= 1) return "…";

	let out = "";
	for (const char of label) {
		const next = `${out}${char}`;
		if (visibleWidth(`${next}…`) > maxWidth) break;
		out = next;
	}

	return `${out}…`;
}

function formatNumber(value: number, maxFractionDigits = 1): string {
	return new Intl.NumberFormat("en-US", {
		maximumFractionDigits: maxFractionDigits,
	}).format(value);
}

function resolveProviderAuthMode(authStorage: AuthStorage, provider: string): string {
	if (authStorage.credentials.hasOAuth(provider)) {
		return "oauth";
	}
	if (authStorage.credentials.has(provider)) {
		return "api key";
	}
	if (getEnvApiKey(provider)) {
		return "env api key";
	}
	if (authStorage.keys.source(provider) !== undefined) {
		return "runtime/fallback";
	}
	return "unknown";
}

export function renderProviderSection(details: ProviderDetails, uiTheme: Pick<Theme, "fg">): string {
	const lines: string[] = [];
	lines.push(`${uiTheme.fg("dim", "Name:")} ${details.provider}`);
	for (const field of details.fields) {
		lines.push(`${uiTheme.fg("dim", `${field.label}:`)} ${field.value}`);
	}
	return `${lines.join("\n")}\n`;
}

function resolveProviderUsageTotal(reports: UsageReport[]): number {
	return reports
		.flatMap(report => report.limits)
		.map(limit => resolveUsedFraction(limit) ?? 0)
		.reduce((sum, value) => sum + value, 0);
}

function formatWindowSuffix(label: string, windowLabel: string, uiTheme: Theme): string {
	const shown = shownWindowLabel(label, windowLabel);
	return shown ? uiTheme.fg("dim", `(${shown})`) : "";
}

/** ` (org · plan)` suffix for providers whose orgName is an organization. */
function orgSuffix(report: UsageReport): string {
	const orgName = report.metadata?.orgName;
	const orgId = report.metadata?.orgId;
	const org = typeof orgName === "string" && orgName ? orgName : typeof orgId === "string" ? orgId : undefined;
	const detail = [org, usageSubscriptionPlan(report)].filter(Boolean).join(" · ");
	return detail ? ` (${detail})` : "";
}

/** Keep the existing TUI `(plan)` layout while using the live Codex usage plan. */
function formatCodexTuiLabel(report: UsageReport, peers: readonly UsageReport[], base: string): string {
	const identity = formatCodexUsageReportLabel(report, peers, base, undefined, false);
	const plan = codexUsagePlan(report);
	return plan ? `${identity} (${plan})` : identity;
}

function formatAccountLabel(
	limit: UsageLimit,
	report: UsageReport,
	peers: readonly UsageReport[],
	index: number,
): string {
	const codex = report.provider === "openai-codex";
	const email = report.metadata?.email;
	if (typeof email === "string" && email)
		return codex ? formatCodexTuiLabel(report, peers, email) : `${email}${orgSuffix(report)}`;
	const accountId =
		typeof report.metadata?.accountId === "string" && report.metadata.accountId
			? report.metadata.accountId
			: limit.scope.accountId || undefined;
	if (accountId) return codex ? formatCodexTuiLabel(report, peers, accountId) : `${accountId}${orgSuffix(report)}`;
	const projectId =
		typeof report.metadata?.projectId === "string" && report.metadata.projectId
			? report.metadata.projectId
			: limit.scope.projectId || undefined;
	const base = typeof projectId === "string" && projectId ? projectId : `account ${index + 1}`;
	return codex ? formatCodexTuiLabel(report, peers, base) : base;
}

function formatUnlimitedReportLabel(report: UsageReport, peers: readonly UsageReport[], index: number): string {
	const email = report.metadata?.email;
	if (typeof email === "string" && email)
		return report.provider === "openai-codex"
			? formatCodexTuiLabel(report, peers, email)
			: `${email}${orgSuffix(report)}`;
	const accountId = report.metadata?.accountId;
	if (typeof accountId === "string" && accountId)
		return report.provider === "openai-codex"
			? formatCodexTuiLabel(report, peers, accountId)
			: `${accountId}${orgSuffix(report)}`;
	const projectId = report.metadata?.projectId;
	const base = typeof projectId === "string" && projectId ? projectId : `account ${index + 1}`;
	return report.provider === "openai-codex" ? formatCodexTuiLabel(report, peers, base) : base;
}

function formatResetShort(limit: UsageLimit, nowMs: number): string | undefined {
	const resetsAt = limit.window?.resetsAt;
	if (resetsAt === undefined) return undefined;
	// Codex returns the prior window's reset_at until a new request opens a fresh window —
	// rendering a negative delta is meaningless, so drop the suffix in that case.
	if (resetsAt <= nowMs) return undefined;
	return formatDuration(resetsAt - nowMs);
}

function formatAccountHeaderRow(
	limits: UsageLimit[],
	reports: UsageReport[],
	peers: readonly UsageReport[],
	nowMs: number,
	columnWidth: number,
	uiTheme: Theme,
	activeAccount?: OAuthAccountIdentity,
): string[] {
	const parts = limits.map((limit, index) => {
		const reset = formatResetShort(limit, nowMs);
		const report = reports[index];
		const active = report !== undefined && limitMatchesActiveAccount(report, limit, activeAccount);
		const label = formatAccountLabel(limit, report, peers, index);
		return {
			label: active ? `● ${label}` : label,
			suffix: reset ? `(${reset})` : "",
			active,
			daybreak: report?.metadata?.daybreak === true,
		};
	});
	const maxSuffixWidth = parts.reduce((max, p) => Math.max(max, visibleWidth(p.suffix)), 0);
	const gap = maxSuffixWidth > 0 ? 1 : 0;
	const prefixBudget = columnWidth - maxSuffixWidth - gap;

	// If suffix can't share the cell with at least `x…`, fall back to whole-label truncation.
	if (prefixBudget < 2) {
		return parts.map(p => {
			const full = `${p.label}${p.daybreak ? " daybreak" : ""}${p.suffix ? ` ${p.suffix}` : ""}`;
			const cell = padColumn(truncateJobLabel(full, columnWidth), columnWidth);
			return p.active ? uiTheme.fg("accent", cell) : cell;
		});
	}

	return parts.map(p => {
		// Keep the full badge visible by taking its columns from the account label.
		const badge = p.daybreak && prefixBudget >= 10 ? " daybreak" : "";
		const label = truncateJobLabel(p.label, prefixBudget - visibleWidth(badge));
		const prefix = `${p.active ? uiTheme.fg("accent", label) : label}${badge ? uiTheme.fg("success", badge) : ""}`;
		const prefixCell = prefix + " ".repeat(prefixBudget - visibleWidth(prefix));
		if (!p.suffix) return prefixCell + " ".repeat(maxSuffixWidth + gap);
		const suffixPad = " ".repeat(maxSuffixWidth - visibleWidth(p.suffix));
		return `${prefixCell} ${suffixPad}${uiTheme.fg("dim", p.suffix)}`;
	});
}

function padColumn(text: string, width: number): string {
	const visible = visibleWidth(text);
	if (visible >= width) return text;
	return `${text}${" ".repeat(Math.max(0, width - visible))}`;
}

type AggregateDisplayStatus = NonNullable<UsageLimit["status"]> | "neutral";

function resolveAggregateStatus(limits: UsageLimit[]): AggregateDisplayStatus {
	const hasOk = limits.some(limit => limit.status === "ok");
	const hasWarning = limits.some(limit => limit.status === "warning");
	const hasExhausted = limits.some(limit => limit.status === "exhausted");
	if (!hasOk && !hasWarning && !hasExhausted) {
		return limits.length > 0 && limits.every(isUsedOnlyAbsoluteAmount) ? "neutral" : "unknown";
	}
	if (hasOk) {
		return hasWarning || hasExhausted ? "warning" : "ok";
	}
	if (hasWarning) return "warning";
	return "exhausted";
}

function formatAggregateAmount(limits: UsageLimit[], uiTheme: Theme): string {
	const fractions = limits
		.map(limit => resolveUsedFraction(limit))
		.filter((value): value is number => value !== undefined);
	if (fractions.length === limits.length && fractions.length > 0) {
		const avgUsed = fractions.reduce((total, value) => total + value, 0) / limits.length;
		// Clamped per account: one past its limit takes nothing from what the others have left.
		const avgFree = fractions.reduce((total, value) => total + Math.max(0, 1 - value), 0) / limits.length;
		if (avgFree === 0 && avgUsed > 1) return uiTheme.fg("error", `${formatNumber(avgUsed * 100)}% used`);
		return `${formatNumber(avgFree * 100)}% free`;
	}

	const amounts = limits
		.map(limit => limit.amount)
		.filter(amount => amount.used !== undefined && amount.limit !== undefined && amount.limit > 0);
	if (amounts.length === limits.length && amounts.length > 0) {
		const totalUsed = amounts.reduce((sum, amount) => sum + (amount.used ?? 0), 0);
		const totalLimit = amounts.reduce((sum, amount) => sum + (amount.limit ?? 0), 0);
		const remainingPct = totalLimit > 0 ? Math.max(0, 100 - (totalUsed / totalLimit) * 100) : 0;
		return `${formatNumber(remainingPct)}% free`;
	}

	if (limits.length > 0 && limits.every(isUsedOnlyAbsoluteAmount)) return "";

	// Prepaid balances have no total to divide by. `totalRemainingOnly`
	// collapses account-wide pools seen once per stored key and sums only
	// genuinely distinct ones, so a multi-key provider is never double-counted.
	const remaining = formatRemainingOnlyTotal(limits);
	if (remaining !== undefined) return remaining;

	// Count unique accounts from limit scopes — not limits.length.
	const uniqueAccountIds = new Set(
		limits.map(limit => limit.scope.accountId).filter((id): id is string => typeof id === "string" && id.length > 0),
	);
	if (uniqueAccountIds.size > 0) return `${uniqueAccountIds.size} ${uniqueAccountIds.size === 1 ? "acct" : "accts"}`;
	// No account IDs available — keep the pre-existing fallback so providers
	// that don't populate scope.accountId still show a summary.
	return `${limits.length} accts`;
}

function resolveResetRange(limits: UsageLimit[], nowMs: number): string | null {
	const windows = limits
		.map(limit => limit.window)
		.filter(
			(window): window is NonNullable<UsageLimit["window"]> =>
				window?.resetsAt !== undefined && Number.isFinite(window.resetsAt) && window.resetsAt > nowMs,
		);
	if (windows.length === 0) return null;
	// Use the shared verb when every contributing window agrees (e.g. all "tick");
	// mixed or absent labels fall back to the generic "resets".
	const labels = new Set(windows.map(window => window.resetLabel ?? "resets"));
	const verb = labels.size === 1 ? [...labels][0]! : "resets";
	const offsets = windows.map(window => window.resetsAt! - nowMs);
	const minReset = Math.min(...offsets);
	const maxReset = Math.max(...offsets);
	if (maxReset - minReset > 60_000) {
		return `${verb} in ${formatDuration(minReset)}–${formatDuration(maxReset)}`;
	}
	return `${verb} in ${formatDuration(minReset)}`;
}

function resolveStatusIcon(status: AggregateDisplayStatus, uiTheme: Theme): string {
	if (status === "neutral") return uiTheme.fg("dim", uiTheme.symbols.symbol("status.info"));
	if (status === "exhausted") return uiTheme.fg("error", uiTheme.symbols.symbol("status.error"));
	if (status === "warning") return uiTheme.fg("warning", uiTheme.symbols.symbol("status.warning"));
	if (status === "ok") return uiTheme.fg("success", uiTheme.symbols.symbol("status.success"));
	return uiTheme.fg("dim", uiTheme.symbols.symbol("status.pending"));
}

function resolveStatusColor(status: UsageLimit["status"]): "success" | "warning" | "error" | "dim" {
	if (status === "exhausted") return "error";
	if (status === "warning") return "warning";
	if (status === "ok") return "success";
	return "dim";
}

function renderUsageBar(limit: UsageLimit, uiTheme: Theme, barWidth: number): string {
	const usedAmount = limit.amount.used;
	if (usedAmount !== undefined && isUsedOnlyAbsoluteAmount(limit)) {
		const used =
			limit.amount.unit === "usd"
				? `$${usedAmount.toFixed(2)}`
				: `${formatNumber(usedAmount, 2)} ${limit.amount.unit}`;
		return uiTheme.fg("dim", truncateJobLabel(`${used} used`, barWidth));
	}
	const fraction = resolveUsedFraction(limit);
	if (fraction === undefined) {
		return uiTheme.fg("dim", "·".repeat(barWidth));
	}
	const clamped = Math.min(Math.max(fraction, 0), 1);
	const exact = clamped * barWidth;
	const fullCells = Math.floor(exact);
	const remainder = exact - fullCells;
	let partial = "";
	if (remainder >= 2 / 3) partial = "▓";
	else if (remainder >= 1 / 3) partial = "▒";
	const leading = "█".repeat(fullCells) + partial;
	const empty = "░".repeat(Math.max(0, barWidth - fullCells - (partial ? 1 : 0)));
	const color = isCriticalAllowance(limit) ? "error" : resolveStatusColor(limit.status);
	return `${uiTheme.fg(color, leading)}${uiTheme.fg("dim", empty)}`;
}

/**
 * Pick a per-account column width so the columns and trailing amount fit in `available`.
 * Falls back to the minimum when the terminal is too narrow rather than wrapping.
 */
function resolveColumnWidth(count: number, available: number, trailing: number): number {
	if (count <= 0) return BAR_WIDTH_MAX;
	const indent = 2;
	const gaps = count - 1;
	const spaceForBars = available - indent - gaps - (trailing > 0 ? trailing + 1 : 0);
	const ideal = Math.floor(spaceForBars / count);
	if (ideal < COLUMN_WIDTH_MIN) return COLUMN_WIDTH_MIN;
	return ideal;
}

export function renderUsageReports(
	reports: UsageReport[],
	uiTheme: Theme,
	nowMs: number,
	availableWidth: number,
	resolveActiveAccount?: (provider: string) => OAuthAccountIdentity | undefined,
	usageModelSelectors: readonly string[] = [],
	unavailableAccounts: readonly UnavailableUsageAccount[] = [],
): string {
	const displayReports = bindExhaustedUsageWindows(collapseSharedUsageReports(reports));
	const lines: string[] = [];
	const latestFetchedAt = Math.max(0, ...reports.map(report => report.fetchedAt ?? 0));
	const headerSuffix = latestFetchedAt ? ` (${formatDuration(nowMs - latestFetchedAt)} ago)` : "";
	lines.push(bold(uiTheme.fg("accent", `Usage${headerSuffix}`)));
	const grouped = new Map<string, UsageReport[]>();
	for (const report of displayReports) {
		const list = grouped.get(report.provider) ?? [];
		list.push(report);
		grouped.set(report.provider, list);
	}
	for (const account of unavailableAccounts) {
		if (!grouped.has(account.provider)) grouped.set(account.provider, []);
	}
	const providerEntries = Array.from(grouped.entries())
		.map(([provider, providerReports]) => ({
			provider,
			providerReports,
			totalUsage: resolveProviderUsageTotal(providerReports),
		}))
		.sort((a, b) => {
			if (a.totalUsage !== b.totalUsage) return a.totalUsage - b.totalUsage;
			return a.provider.localeCompare(b.provider);
		});

	for (const { provider, providerReports } of providerEntries) {
		lines.push("");
		const providerName = providerDisplayName(provider);
		const activeAccount = resolveActiveAccount?.(provider);

		const limitGroups = new Map<
			string,
			{
				label: string;
				windowLabel: string;
				limits: UsageLimit[];
				reports: UsageReport[];
			}
		>();
		for (const report of providerReports) {
			for (const limit of report.limits) {
				const windowId = limit.window?.id ?? limit.scope.windowId ?? "default";
				// Distinct buckets can share a label and window (e.g. two weekly
				// buckets both labelled "Gemini") and must stay separate rows instead of
				// averaging into "50% free", so the id joins the key. Label and window
				// stay in it too: some providers build ids positionally or per plan
				// (kimi's `${index}`, copilot's allowance), where ids differ across
				// accounts for the same quota. `sharedGroup` keeps the routing copies
				// of one shared bucket together.
				const key = limit.scope.sharedGroup ?? `${formatLimitTitle(limit)}|${windowId}|${limit.id}`;
				const windowLabel = limit.window?.label ?? windowId;
				const entry = limitGroups.get(key) ?? {
					label: formatLimitTitle(limit),
					windowLabel,
					limits: [],
					reports: [],
				};
				entry.limits.push(limit);
				entry.reports.push(report);
				limitGroups.set(key, entry);
			}
		}

		lines.push(bold(uiTheme.fg("accent", providerName)));
		const activeReport =
			provider === "openai-codex" && activeAccount
				? ((activeAccount.accountId
						? providerReports.find(
								report =>
									report.metadata?.orgId === activeAccount.orgId &&
									report.metadata?.accountId === activeAccount.accountId,
							)
						: undefined) ??
					providerReports.find(
						report =>
							report.metadata?.orgId === activeAccount.orgId &&
							!!activeAccount.email &&
							report.metadata?.email === activeAccount.email &&
							(!activeAccount.accountId || !report.metadata?.accountId),
					))
				: undefined;
		const activeAccountLabel =
			provider === "openai-codex"
				? activeReport
					? formatCodexTuiLabel(
							activeReport,
							providerReports,
							activeAccount?.email || activeAccount?.accountId || "account",
						)
					: activeAccount?.email || activeAccount?.accountId || activeAccount?.projectId
				: formatActiveAccountLabel(activeAccount);
		if (activeAccountLabel) {
			lines.push(`  ${uiTheme.fg("accent", "in use by this session:")} ${activeAccountLabel}`);
		}
		const reportingModels = usageModelSelectors.filter(selector => selector.startsWith(`${provider}/`));
		if (reportingModels.length > 0) {
			lines.push(`  ${uiTheme.fg("accent", "Models with usage data")}`);
			for (const selector of reportingModels) {
				lines.push(`    ${replaceTabs(truncateToWidth(sanitizeText(selector), availableWidth - 4))}`);
			}
		}
		for (const account of unavailableAccounts) {
			if (account.provider !== provider) continue;
			const label = replaceTabs(sanitizeText(account.label.replace(/[\r\n]+/g, " ")));
			const status = ` — ${provider === "google-ai-ultra" ? usageUnavailable(provider) : "usage unavailable"}`;
			const boundedLabel = truncateToWidth(label, Math.max(0, availableWidth - 2 - visibleWidth(status)));
			lines.push(`  ${uiTheme.fg("dim", truncateToWidth(`${boundedLabel}${status}`, availableWidth - 2))}`);
		}

		// Provider-wide disclaimers (e.g. "OMP-observed spend only") render once
		// above the per-account sections instead of duplicating onto every limit.
		const providerNotes = [...new Set(providerReports.flatMap(report => report.notes ?? []))];
		if (providerNotes.length > 0) {
			lines.push(
				`  ${uiTheme.fg("dim", replaceTabs(truncateToWidth(sanitizeText(providerNotes.map(n => n.replace(/[\r\n]+/g, " ")).join(" • ")), 110)))}`.trimEnd(),
			);
		}

		const creditAccountLines: string[] = [];
		const resetAccountLines: string[] = [];
		for (const report of providerReports) {
			const credits = summarizeUsageCredits(report);
			const resets = summarizeUsageResetCredits(report.resetCredits, nowMs);
			const hasResets = resets !== undefined && resets.bankedCount > 0;
			if (!credits && !hasResets) continue;
			const identityLabel =
				typeof report.metadata?.email === "string" && report.metadata.email
					? report.metadata.email
					: typeof report.metadata?.accountId === "string" && report.metadata.accountId
						? report.metadata.accountId
						: "account";
			const orgName = report.metadata?.orgName;
			const orgId = report.metadata?.orgId;
			const orgLabel =
				typeof orgName === "string" && orgName ? orgName : typeof orgId === "string" ? orgId : undefined;
			const rawLabel =
				provider === "openai-codex"
					? formatCodexTuiLabel(report, providerReports, identityLabel)
					: orgLabel && orgLabel !== identityLabel
						? `${identityLabel} (${orgLabel})`
						: identityLabel;
			const label = sanitizeText(rawLabel.replace(/[\r\n\t]+/g, " "));
			const activeOrg = activeAccount?.orgId;
			const reportOrg = typeof report.metadata?.orgId === "string" ? report.metadata.orgId : undefined;
			const orgMatches = !activeOrg && !reportOrg ? true : activeOrg === reportOrg;
			const isActive =
				provider === "openai-codex"
					? activeReport === report
					: orgMatches &&
						!!activeAccount &&
						((!!activeAccount.accountId && activeAccount.accountId === report.metadata?.accountId) ||
							(!!activeAccount.email && activeAccount.email === report.metadata?.email));
			if (credits) {
				const line = `    • ${label}: ${credits.text}${isActive ? " (active)" : ""}`;
				creditAccountLines.push(uiTheme.fg(credits.tone ?? "dim", line));
			}
			if (!hasResets) continue;
			const availability =
				resets.redeemableCount === resets.bankedCount ? "" : ` · ${resets.redeemableCount} usable now`;
			resetAccountLines.push(
				`    • ${label}: ${resets.bankedCount} saved reset${resets.bankedCount === 1 ? "" : "s"}${availability}${isActive ? " (active)" : ""}`,
			);
			if (resets.soonestExpiry) {
				const expiryMs = Date.parse(resets.soonestExpiry);
				const remaining = expiryMs - nowMs;
				const expiryDate = resets.soonestExpiry.slice(0, 10);
				if (remaining > 0) {
					resetAccountLines.push(`        soonest expires in ${formatDuration(remaining)} (${expiryDate})`);
				} else {
					resetAccountLines.push(`        expired (${expiryDate})`);
				}
			}
			if (resets.redeemableCount === 0 && resets.unavailableReason) {
				const reason = sanitizeText(resets.unavailableReason.replace(/[\r\n\t]+/g, " "));
				resetAccountLines.push(`        unavailable: ${reason}`);
			}
		}
		if (creditAccountLines.length > 0) {
			lines.push(`  ${uiTheme.fg("accent", "Purchased credits")}`, ...creditAccountLines);
		}
		if (resetAccountLines.length > 0) {
			lines.push(
				`  ${uiTheme.fg("accent", "Saved rate-limit resets")} ${uiTheme.fg("dim", "(/usage reset to spend)")}`,
			);
			for (const line of resetAccountLines) lines.push(uiTheme.fg("dim", line));
		}

		// Order account columns ONCE per provider (worst-first), then apply that
		// same order to every window group. Sorting each group independently by
		// its own used fraction (issue #6067) desynchronized the columns: an
		// account exhausted on its 5h window but light on the weekly window would
		// land in different column positions on each row, so the positional
		// `account N` labels denoted different credentials per row and an
		// exhausted limit appeared under a sibling that still had quota.
		const accountRank = new Map<UsageReport, number>();
		providerReports.forEach((report, position) => {
			const worst = report.limits.reduce((max, limit) => {
				const fraction = resolveUsedFraction(limit) ?? -1;
				return fraction > max ? fraction : max;
			}, -1);
			// Encode worst-first primary key with the stable position as tiebreak
			// so accounts tied on pressure keep their discovery order.
			accountRank.set(report, -worst * 1000 + position);
		});

		const renderableGroups = Array.from(limitGroups.values()).map(group => {
			const entries = group.limits.map((limit, index) => ({
				limit,
				report: group.reports[index],
				index,
			}));
			entries.sort((a, b) => {
				const aRank = accountRank.get(a.report) ?? a.index;
				const bRank = accountRank.get(b.report) ?? b.index;
				if (aRank !== bRank) return aRank - bRank;
				return a.index - b.index;
			});
			const sortedLimits = entries.map(entry => entry.limit);
			const sortedReports = entries.map(entry => entry.report);
			return {
				group,
				sortedLimits,
				sortedReports,
				amountText:
					(sortedLimits.length === 1 && formatAllowance(sortedLimits[0]!)) ||
					formatAggregateAmount(sortedLimits, uiTheme),
			};
		});

		const sectionCount = renderableGroups.reduce((max, g) => Math.max(max, g.sortedLimits.length), 0);
		const sectionTrailing = renderableGroups.reduce((max, g) => Math.max(max, visibleWidth(g.amountText)), 0);
		const sectionColumnWidth = resolveColumnWidth(sectionCount, availableWidth, sectionTrailing);
		const sectionBarWidth = Math.min(sectionColumnWidth, BAR_WIDTH_MAX);

		for (const { group, sortedLimits, sortedReports, amountText } of renderableGroups) {
			const status = resolveAggregateStatus(sortedLimits);
			const statusIcon = resolveStatusIcon(status, uiTheme);

			const windowSuffix = formatWindowSuffix(group.label, group.windowLabel, uiTheme);
			lines.push(`${statusIcon} ${bold(group.label)} ${windowSuffix}`.trim());
			if (provider === "google-ai-ultra") {
				for (const [index, limit] of sortedLimits.entries()) {
					const report = sortedReports[index]!;
					const label = sanitizeText(
						formatAccountLabel(limit, report, providerReports, index).replace(/[\r\n\t]+/g, " "),
					);
					const active = limitMatchesActiveAccount(report, limit, activeAccount);
					const account = truncateToWidth(`${active ? "● " : ""}${label}`, availableWidth - 2);
					lines.push(`  ${active ? uiTheme.fg("accent", account) : account}`);
					const allowance = formatAllowance(limit)!;
					const color = isCriticalAllowance(limit) ? "error" : resolveStatusColor(limit.status);
					const width = Math.min(BAR_WIDTH_MAX, availableWidth - 3 - visibleWidth(allowance));
					const stacked = width < COLUMN_WIDTH_MIN;
					const barWidth = stacked ? Math.max(1, Math.min(BAR_WIDTH_MAX, availableWidth - 2)) : width;
					const bar = renderUsageBar(limit, uiTheme, barWidth);
					lines.push(`  ${bar}${stacked ? "\n  " : " "}${uiTheme.fg(color, allowance)}`);
					const reset = resolveResetRange([limit], nowMs);
					if (reset) lines.push(`  ${uiTheme.fg("dim", reset)}`);
					for (const line of formatModelShares(limit))
						lines.push(`  ${truncateToWidth(line, availableWidth - 2)}`);
				}
				continue;
			}
			const accountLabels = formatAccountHeaderRow(
				sortedLimits,
				sortedReports,
				providerReports,
				nowMs,
				sectionColumnWidth,
				uiTheme,
				activeAccount,
			);
			lines.push(`  ${accountLabels.join(" ")}`.trimEnd());
			const bars = sortedLimits.map(limit =>
				padColumn(renderUsageBar(limit, uiTheme, sectionBarWidth), sectionColumnWidth),
			);
			lines.push(`  ${bars.join(" ")} ${amountText}`.trimEnd());
			const resetText = sortedLimits.length <= 1 ? resolveResetRange(sortedLimits, nowMs) : null;
			if (resetText) {
				lines.push(`  ${uiTheme.fg("dim", resetText)}`.trimEnd());
			}
			const notes = [...new Set(sortedLimits.flatMap(limit => limit.notes ?? []))];
			if (notes.length > 0) {
				lines.push(
					`  ${uiTheme.fg("dim", replaceTabs(truncateToWidth(sanitizeText(notes.map(n => n.replace(/[\r\n]+/g, " ")).join(" • ")), 110)))}`.trimEnd(),
				);
			}
		}

		// Render accounts with no rate limits (e.g. business/enterprise plans).
		const unlimitedReports = providerReports.filter(report => report.limits.length === 0);
		for (const report of unlimitedReports) {
			const label = formatUnlimitedReportLabel(report, providerReports, 0);
			const tier = report.provider === "openai-codex" ? undefined : report.metadata?.planType;
			const tierSuffix = typeof tier === "string" && tier ? ` ${uiTheme.fg("dim", `(${tier})`)}` : "";
			const daybreakSuffix = report.metadata?.daybreak === true ? uiTheme.fg("success", " daybreak") : "";
			lines.push(
				`${uiTheme.fg("success", uiTheme.symbols.symbol("status.success"))} ${label}${daybreakSuffix}${tierSuffix} ${uiTheme.fg("dim", "-- no limits")}`,
			);
		}
		// No per-provider footer; global header shows last check.
	}

	return lines.join("\n");
}
