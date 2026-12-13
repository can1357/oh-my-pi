import { AsyncLocalStorage } from "node:async_hooks";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { Agent } from "@oh-my-pi/pi-agent-core";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { resolveWindowsPowerShell, type ShellConfig } from "@oh-my-pi/pi-utils/procmgr";
import type { Settings } from "../config/settings";
import { sessionShellEnv, type BashResult } from "../exec/bash-executor";
import { buildNonInteractiveEnv } from "../exec/non-interactive-env";
import { analyzePowerShell, type PowerShellAnalysis } from "../exec/powershell-analysis";
import { preparePowerShellAcpLaunch, type PowerShellAcpLaunch } from "../exec/powershell-acp-launch";
import { executePowerShellAcpTerminal } from "../exec/powershell-acp-terminal";
import {
	effectivePowerShellExitCode,
	executePowerShell,
	preparePowerShellLaunch,
	type PowerShellControlMetadata,
	type PowerShellLaunch,
} from "../exec/powershell-executor";
import { withSessionStartEnvironmentFile } from "../exec/powershell-hook-environment";
import {
	cfgBashGitGuard,
	cfgBashPatterns,
	cfgOperatorPowerShellPatterns,
	cfgShellBackendSelection,
	cfgShellPowerShellEdition,
	cfgShellPowerShellMaintainProjectWorkingDirectory,
	isPowerShellPatternRule,
	type BashApprovalPatternRule,
	type BashPatternApproval,
} from "../exec/settings";
import {
	createPowerShellEnvironmentJournal,
	parseClaudeEnvironmentFile,
	type PowerShellEnvironmentJournal,
	serializePowerShellEnvironmentJsonl,
} from "../exec/powershell-environment";
import type { ExtensionRunner } from "../extensibility/extensions";
import type { SessionStartEvent } from "../extensibility/shared-events";
import { outputMeta } from "../tools/output-meta";
import type { ArtifactAllocator, OutputSummary } from "../tools/streaming-output";
import { clampTimeout } from "../tools/tool-timeouts";
import { cfgPowerShellEnabled, cfgToolsMaxTimeout } from "../tools/settings";
import type { ClientBridge } from "./client-bridge";
import type { BashExecutionMessage } from "./messages";
import type { SessionManager } from "./session-manager";

export interface PowerShellResult extends OutputSummary {
	exitCode: number | undefined;
	cancelled: boolean;
	timedOut?: boolean;
	control?: PowerShellControlMetadata;
	outputIncomplete?: boolean;
	/** Canonical directory the next call starts in when this call moved it successfully. */
	workingDir?: string;
	/** The command ended in a different directory. */
	movedCwd?: boolean;
	/** The next call starts here because a changed cwd could not be kept. */
	cwdResetTo?: string;
}

export interface PowerShellExecutionOptions {
	timeoutMs?: number;
	signal?: AbortSignal;
	onChunk?: (chunk: string) => void;
	onPreview?: (text: string) => void;
	allocateArtifact?: ArtifactAllocator;
	sanitizeOutput?: (text: string) => string;
	/** Retained for compatibility; approved-root containment is always enforced. */
	trustCwd?: boolean;
	env?: Record<string, string>;
	/** Keep the inherited locale for user-typed `!` commands instead of pinning the agent locale. */
	inheritLocale?: boolean;
	getClientBridge?: () => ClientBridge | undefined;
	clientTerminalInteractive?: boolean;
}

export interface PowerShellInteractiveLaunchOptions {
	env?: Record<string, string>;
	/** Keep the inherited locale for user-typed `!` commands instead of pinning the agent locale. */
	inheritLocale?: boolean;
}

/** Point-in-time native launch for one interactive PowerShell process. */
export interface PowerShellInteractiveLaunchSnapshot {
	/** Resolved executable, also `launch.argv[0]`. */
	executable: string;
	/** Validated directory the process starts in. */
	cwd: string;
	/** Prepared child invocation and ownership of the per-run files it references. */
	launch: PowerShellLaunch;
	/** The saved cwd was invalid and was reset before this launch was prepared. */
	cwdResetTo?: string;
}

export interface PowerShellSessionStateOptions {
	cwd: string;
	approvedRoots: () => readonly string[];
	settings: Settings;
	policy?: (command: string) => Promise<void>;
}

export function powerShellAcpTerminalClient(bridge: ClientBridge | undefined): ClientBridge | undefined {
	if (
		bridge?.capabilities.terminal !== true ||
		bridge.createTerminal === undefined ||
		bridge.capabilities.sharedWindowsFilesystem !== true
	) {
		return undefined;
	}
	return bridge;
}

function canonicalPath(value: string): string {
	return path.resolve(value);
}

function samePath(left: string, right: string): boolean {
	const normalizedLeft = canonicalPath(left);
	const normalizedRight = canonicalPath(right);
	return process.platform === "win32"
		? normalizedLeft.toLowerCase() === normalizedRight.toLowerCase()
		: normalizedLeft === normalizedRight;
}

function sameOrInsidePath(target: string, root: string): boolean {
	const normalizedTarget = canonicalPath(target);
	const normalizedRoot = canonicalPath(root);
	const cmpTarget = process.platform === "win32" ? normalizedTarget.toLowerCase() : normalizedTarget;
	const cmpRoot = process.platform === "win32" ? normalizedRoot.toLowerCase() : normalizedRoot;
	return cmpTarget === cmpRoot || cmpTarget.startsWith(`${cmpRoot}${path.sep}`);
}

async function directoryRealPath(value: string): Promise<string | undefined> {
	try {
		if (!(await fs.stat(value)).isDirectory()) return undefined;
		return path.resolve(await fs.realpath(value));
	} catch {
		return undefined;
	}
}

function approvalPatternPartsMatches(parts: readonly string[], text: string): boolean {
	const head = parts[0]!;
	if (parts.length === 1) return text === head;
	const tail = parts[parts.length - 1]!;
	const end = text.length - tail.length;
	if (end < head.length || !text.startsWith(head) || !text.endsWith(tail)) return false;
	let pos = head.length;
	for (let i = 1; i < parts.length - 1; i++) {
		const part = parts[i]!;
		if (part.length === 0) continue;
		const index = text.indexOf(part, pos);
		if (index === -1 || index + part.length > end) return false;
		pos = index + part.length;
	}
	return true;
}

function approvalPatternMatches(pattern: string, text: string): boolean {
	return approvalPatternPartsMatches(pattern.split("*"), text);
}

function normalizePowerShellPatternText(value: string): string {
	return value.trim().replace(/\s+/gu, " ");
}

export type PowerShellExactPatternAction = Extract<BashPatternApproval, "allow" | "prompt">;

export interface PowerShellExactPatternRule {
	match: string;
	action: PowerShellExactPatternAction;
}

interface CompiledPowerShellDenyPattern {
	pattern: string;
	parts: readonly string[];
}

export interface CompiledPowerShellPatternRules {
	denyPatterns: CompiledPowerShellDenyPattern[];
	exactRules: PowerShellExactPatternRule[];
}

export function compilePowerShellPatternRules(value: unknown): CompiledPowerShellPatternRules {
	const compiled: CompiledPowerShellPatternRules = { denyPatterns: [], exactRules: [] };
	if (!Array.isArray(value)) return compiled;
	for (const entry of value) {
		if (!isPowerShellPatternRule(entry)) continue;
		if (typeof entry !== "string" && entry.action !== "deny") {
			compiled.exactRules.push({ match: entry.match, action: entry.action });
			continue;
		}
		const pattern = normalizePowerShellPatternText(typeof entry === "string" ? entry : entry.match);
		if (pattern.length === 0) continue;
		compiled.denyPatterns.push({ pattern, parts: pattern.split("*") });
	}
	return compiled;
}

export interface PowerShellApprovalPatternMatches {
	deny?: string;
	prompt?: string;
	allow?: string;
}

/**
 * Matches the operator rules available to the synchronous approval layer. Exact rules compare the
 * complete command source string literally; they have no wildcard, prefix, or AST surface matching.
 */
export function matchPowerShellApprovalPatterns(command: string, value: unknown): PowerShellApprovalPatternMatches {
	const compiled = compilePowerShellPatternRules(value);
	const matches: PowerShellApprovalPatternMatches = {};
	const normalizedCommand = normalizePowerShellPatternText(command);
	for (const rule of compiled.denyPatterns) {
		if (matches.deny === undefined && approvalPatternPartsMatches(rule.parts, normalizedCommand)) {
			matches.deny = rule.pattern;
		}
	}
	for (const rule of compiled.exactRules) {
		if (rule.match !== command) continue;
		if (rule.action === "prompt") matches.prompt ??= rule.match;
		else matches.allow ??= rule.match;
	}
	return matches;
}

function powerShellAnalysisStaticallyCovered(analysis: PowerShellAnalysis): boolean {
	const truncation = analysis.truncation;
	return (
		analysis.valid &&
		analysis.analysisComplete &&
		analysis.parseErrors.length === 0 &&
		analysis.invocations.length === analysis.invocationsTotal &&
		!analysis.hasUnresolvedDynamicConstructs &&
		analysis.dynamicConstructsTotal === 0 &&
		!truncation.invocations &&
		!truncation.dynamicConstructs &&
		!truncation.rawText &&
		!truncation.literals &&
		!analysis.control.hasAssignments &&
		!analysis.control.hasControlFlow &&
		!analysis.control.hasInvocationOperators &&
		analysis.invocations.every(invocation => invocation.resolution === "static" && invocation.literal !== null)
	);
}

function powerShellPatternSurfaces(command: string, analysis: PowerShellAnalysis): string[] {
	const surfaces = [normalizePowerShellPatternText(command)];
	for (const invocation of analysis.invocations) {
		surfaces.push(normalizePowerShellPatternText(invocation.raw));
		if (!invocation.literal) continue;
		surfaces.push(normalizePowerShellPatternText(invocation.literal.argv.join(" ")));
		surfaces.push(normalizePowerShellPatternText(invocation.literal.canonicalArgv.join(" ")));
	}
	return surfaces;
}

function validBashPatternRules(value: unknown): BashApprovalPatternRule[] {
	if (!Array.isArray(value)) return [];
	return value.filter(
		(rule): rule is BashApprovalPatternRule =>
			typeof rule === "object" &&
			rule !== null &&
			typeof (rule as BashApprovalPatternRule).match === "string" &&
			((rule as BashApprovalPatternRule).approval === "allow" ||
				(rule as BashApprovalPatternRule).approval === "deny" ||
				(rule as BashApprovalPatternRule).approval === "prompt"),
	);
}

interface OperatorBashRestrictions {
	denyRules: BashApprovalPatternRule[];
	unsupported: boolean;
}

function operatorBashRestrictions(settings: Settings): OperatorBashRestrictions {
	const sessionRules = validBashPatternRules(cfgBashPatterns.get(settings));
	const authoritySettings = settings.grantAuthority?.();
	const authorityRules = authoritySettings ? validBashPatternRules(cfgBashPatterns.get(authoritySettings)) : [];
	const restrictiveRules = [...sessionRules, ...authorityRules].filter(rule => rule.approval !== "allow");
	return {
		denyRules: restrictiveRules.filter(rule => rule.approval === "deny"),
		unsupported:
			restrictiveRules.length > 0 ||
			cfgBashGitGuard.get(settings) ||
			(authoritySettings !== undefined && cfgBashGitGuard.get(authoritySettings)),
	};
}

/** Whether inherited bash restrictions fail closed for every native PowerShell launch. */
export function powerShellOperatorBashRestrictionsActive(settings: Settings): boolean {
	return operatorBashRestrictions(settings).unsupported;
}

/**
 * Operator bash deny/prompt and git-guard restrictions have no enforceable PowerShell
 * equivalent. Static analysis can still name an exact literal deny match; afterwards the
 * native tool fails closed while those restrictions remain active. Bash allow rules are not
 * imported, so native approval stays with the powershell tool and ordinary tool hooks.
 */
export async function assertPowerShellOperatorPolicy(command: string, settings: Settings): Promise<void> {
	const restrictions = operatorBashRestrictions(settings);
	const powerShellDenyPatterns = compilePowerShellPatternRules(
		cfgOperatorPowerShellPatterns.get(settings),
	).denyPatterns;
	if (!restrictions.unsupported && powerShellDenyPatterns.length === 0) return;

	let analysis: PowerShellAnalysis;
	try {
		const configuredEdition = cfgShellPowerShellEdition.get(settings);
		const edition = { auto: undefined, "7": "pwsh", "5.1": "powershell" } as const;
		analysis = await analyzePowerShell(command, { edition: edition[configuredEdition] });
	} catch (error) {
		throw new Error(
			`PowerShell operator policy analysis is unavailable: ${error instanceof Error ? error.message : String(error)}`,
		);
	}

	const surfaces = powerShellPatternSurfaces(command, analysis);
	for (const pattern of powerShellDenyPatterns) {
		if (surfaces.some(text => approvalPatternPartsMatches(pattern.parts, text))) {
			throw new Error(
				`PowerShell command blocked by powershell pattern from powershell.patterns: ${pattern.pattern}`,
			);
		}
	}

	if (!powerShellAnalysisStaticallyCovered(analysis)) {
		if (powerShellDenyPatterns.length > 0) {
			throw new Error(
				"PowerShell command refused: operator powershell.patterns cannot be enforced because the command is not statically covered",
			);
		}
		throw new Error(
			"PowerShell command refused: operator bash restrictions are active and the command is not statically covered",
		);
	}

	const literalLines = analysis.invocations.flatMap(invocation =>
		invocation.literal ? [invocation.literal.argv.join(" "), invocation.literal.canonicalArgv.join(" ")] : [],
	);
	for (const rule of restrictions.denyRules) {
		if (
			approvalPatternMatches(rule.match, command) ||
			literalLines.some(line => approvalPatternMatches(rule.match, line))
		) {
			throw new Error(`PowerShell command blocked by bash pattern: ${rule.match}`);
		}
	}
	if (restrictions.unsupported) {
		throw new Error(
			"PowerShell command refused: inherited operator bash restrictions cannot be enforced for native PowerShell; use the Bash tool",
		);
	}
}

interface PowerShellSessionStartCapture {
	filePath?: string;
	done: Promise<void>;
	complete: boolean;
	initialJsonl?: string;
	/** Append-only startup file prefix already consumed by the environment journal. */
	consumedStartupPrefix?: string;
}

const powerShellSessionStartScope = new AsyncLocalStorage<PowerShellSessionStartCapture>();
const CLAUDE_ENVIRONMENT_FILE_MAX_BYTES = 256 * 1024;

async function readClaudePowerShellEnvironment(): Promise<string> {
	const filePath = Bun.env.CLAUDE_ENV_FILE;
	if (!filePath) return "";
	try {
		if (!path.isAbsolute(filePath) || /^\\\\[.?]\\/.test(filePath)) throw new Error();
		const stat = await fs.stat(filePath);
		if (!stat.isFile() || stat.size > CLAUDE_ENVIRONMENT_FILE_MAX_BYTES) throw new Error();
		const bytes = await Bun.file(filePath)
			.slice(0, CLAUDE_ENVIRONMENT_FILE_MAX_BYTES + 1)
			.arrayBuffer();
		if (bytes.byteLength > CLAUDE_ENVIRONMENT_FILE_MAX_BYTES) throw new Error();
		const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
		return serializePowerShellEnvironmentJsonl(parseClaudeEnvironmentFile(text));
	} catch {
		logger.warn("PowerShell ignored an unreadable or invalid CLAUDE_ENV_FILE");
		return "";
	}
}

/** Serialized PowerShell working state shared by the native tool and interactive `!` execution. */
export class PowerShellSessionState {
	#cwd: string;
	readonly #initialCwd: string;
	readonly #approvedRoots: () => readonly string[];
	readonly #settings: Settings;
	readonly #policy?: (command: string) => Promise<void>;
	#journal?: PowerShellEnvironmentJournal;
	#journalPromise?: Promise<PowerShellEnvironmentJournal>;
	#claudeInitialJsonl?: Promise<string>;
	#sessionStartCapture?: PowerShellSessionStartCapture;
	#tail: Promise<void> = Promise.resolve();
	#disposed = false;

	constructor(options: PowerShellSessionStateOptions) {
		this.#initialCwd = canonicalPath(options.cwd);
		this.#cwd = this.#initialCwd;
		this.#approvedRoots = options.approvedRoots;
		this.#settings = options.settings;
		this.#policy = options.policy;
	}

	get cwd(): string {
		return this.#cwd;
	}

	get disposed(): boolean {
		return this.#disposed;
	}

	/**
	 * Emit the initial `session_start`, handing extensions a private append-only JSONL file when this
	 * session can use native PowerShell. Records written there initialize the first environment journal as data.
	 */
	async emitSessionStart<T>(emit: (event: SessionStartEvent) => Promise<T>): Promise<T> {
		if (process.platform !== "win32" || !cfgPowerShellEnabled.get(this.#settings)) {
			return emit({ type: "session_start" });
		}
		this.#claudeInitialJsonl ??= readClaudePowerShellEnvironment();

		const { promise: done, resolve: finish } = Promise.withResolvers<void>();
		const capture: PowerShellSessionStartCapture = { done, complete: false };
		this.#sessionStartCapture = capture;

		let tempDir: TempDir | undefined;
		let filePath = "";
		try {
			tempDir = await TempDir.create("omp-powershell-session-start-");
			filePath = tempDir.join("environment.jsonl");
			await Bun.write(filePath, "");
			capture.filePath = filePath;
		} catch (error) {
			capture.complete = true;
			finish();
			await tempDir?.remove().catch(() => {});
			throw error;
		}

		let emission: { value: T } | { error: unknown };
		try {
			const value = await powerShellSessionStartScope.run(capture, () =>
				withSessionStartEnvironmentFile(filePath, () =>
					emit({ type: "session_start", powerShellEnvironmentFile: filePath }),
				),
			);
			emission = { value };
		} catch (error) {
			emission = { error };
		}

		let readError: { error: unknown } | undefined;
		try {
			capture.initialJsonl = await Bun.file(filePath).text();
		} catch (error) {
			readError = { error };
		}
		let startupAppendError: { error: unknown } | undefined;
		try {
			await this.#serialize(() => this.#appendSessionStartRecords(capture));
		} catch (error) {
			startupAppendError = { error };
		}
		capture.complete = true;
		finish();
		await tempDir?.remove().catch(() => {});

		if ("error" in emission) throw emission.error;
		if (readError) throw readError.error;
		if (startupAppendError) throw startupAppendError.error;
		return emission.value;
	}

	execute(command: string, options: PowerShellExecutionOptions = {}): Promise<PowerShellResult> {
		if (this.#disposed) return Promise.reject(new Error("PowerShell session state is disposed"));
		return this.#afterSessionStart(() => this.#enqueue(command, options));
	}

	/**
	 * Prepare one interactive child as a snapshot of the session's currently valid cwd,
	 * environment journal, and resolved PowerShell host. Interactive execution itself
	 * owns no session cwd update: the process this launch serves is a new host.
	 */
	prepareInteractiveLaunch(
		command: string,
		options: PowerShellInteractiveLaunchOptions = {},
	): Promise<PowerShellInteractiveLaunchSnapshot> {
		if (this.#disposed) return Promise.reject(new Error("PowerShell session state is disposed"));
		return this.#afterSessionStart(() => this.#enqueueInteractiveLaunch(command, options));
	}

	#afterSessionStart<T>(operation: () => Promise<T>): Promise<T> {
		const capture = this.#sessionStartCapture;
		if (capture && !capture.complete && powerShellSessionStartScope.getStore() !== capture) {
			return capture.done.then(operation);
		}
		return operation();
	}

	#enqueue(command: string, options: PowerShellExecutionOptions): Promise<PowerShellResult> {
		return this.#serialize(() => this.#executeSerialized(command, options));
	}

	#enqueueInteractiveLaunch(
		command: string,
		options: PowerShellInteractiveLaunchOptions,
	): Promise<PowerShellInteractiveLaunchSnapshot> {
		return this.#serialize(() => this.#prepareInteractiveLaunchSerialized(command, options));
	}

	#serialize<T>(operation: () => Promise<T>): Promise<T> {
		const execution = this.#tail.then(operation);
		this.#tail = execution.then(
			() => {},
			() => {},
		);
		return execution;
	}

	reset(cwd: string): void {
		this.#cwd = canonicalPath(cwd);
	}

	async dispose(): Promise<void> {
		if (this.#disposed) return;
		this.#disposed = true;
		await this.#tail.catch(() => {});
		await this.#journal?.dispose();
	}

	async #sessionStartInitialJsonl(): Promise<string> {
		const capture = this.#sessionStartCapture;
		if (!capture) return "";
		if (capture.initialJsonl !== undefined) return capture.initialJsonl;
		if (powerShellSessionStartScope.getStore() === capture) {
			let initialJsonl = "";
			try {
				initialJsonl = capture.filePath === undefined ? "" : await Bun.file(capture.filePath).text();
			} catch {
				initialJsonl = "";
			}
			capture.consumedStartupPrefix ??= initialJsonl;
			return initialJsonl;
		}
		await capture.done;
		return capture.initialJsonl ?? "";
	}

	async #appendSessionStartRecords(capture: PowerShellSessionStartCapture): Promise<void> {
		const journal = this.#journal;
		const consumedPrefix = capture.consumedStartupPrefix;
		const initialJsonl = capture.initialJsonl;
		if (!journal || consumedPrefix === undefined || initialJsonl === undefined) return;
		if (!initialJsonl.startsWith(consumedPrefix)) return;
		await journal.appendStartupRecords(initialJsonl.slice(consumedPrefix.length));
	}

	async #environmentJournal(): Promise<PowerShellEnvironmentJournal> {
		if (this.#journal) return this.#journal;
		this.#claudeInitialJsonl ??= readClaudePowerShellEnvironment();
		this.#journalPromise ??= Promise.all([this.#claudeInitialJsonl, this.#sessionStartInitialJsonl()]).then(
			([claude, omp]) => createPowerShellEnvironmentJournal({ initialJsonl: claude + omp }),
		);
		this.#journal = await this.#journalPromise;
		return this.#journal;
	}

	#roots(): string[] {
		const roots = [
			...this.#approvedRoots(),
			...cfgShellBackendSelection.get(this.#settings).powerShellAllowedDirectories,
		].filter(root => typeof root === "string" && root.length > 0);
		return roots.length > 0 ? roots.map(canonicalPath) : [this.#initialCwd];
	}

	async #canonicalRoots(): Promise<{ roots: string[]; realRoots: string[] }> {
		const roots = this.#roots();
		const realRoots = (await Promise.all(roots.map(root => directoryRealPath(root)))).filter(
			(root): root is string => root !== undefined,
		);
		return { roots, realRoots };
	}

	async #startingCwd(
		{ roots, realRoots }: { roots: string[]; realRoots: string[] },
		options: { maintainProjectWorkingDirectory?: boolean } = {},
	): Promise<{
		cwd: string;
		reset: boolean;
	}> {
		const fallback = roots[0]!;
		if (options.maintainProjectWorkingDirectory === true) {
			const reset = !samePath(this.#cwd, fallback);
			this.#cwd = fallback;
			return { cwd: fallback, reset };
		}
		const currentRealPath = await directoryRealPath(this.#cwd);
		if (currentRealPath && realRoots.some(root => sameOrInsidePath(currentRealPath, root))) {
			return { cwd: this.#cwd, reset: false };
		}
		this.#cwd = fallback;
		return { cwd: fallback, reset: true };
	}

	#powerShellExecutable(): { executable: string; shellConfig: ShellConfig } {
		const shellConfig = this.#settings.getShellConfig();
		const selection = cfgShellBackendSelection.get(this.#settings);
		const executable = resolveWindowsPowerShell(selection.powerShellEdition, shellConfig.env);
		if (!executable) {
			throw new Error(
				selection.powerShellEdition === "auto"
					? "No usable PowerShell executable was found."
					: `PowerShell edition ${selection.powerShellEdition} was requested by shell.powerShell.edition, but no executable was found.`,
			);
		}
		return { executable, shellConfig };
	}

	async #scopedChildEnv(
		shellConfig: ShellConfig,
		options: { env?: Record<string, string>; inheritLocale?: boolean },
	): Promise<{ childEnv: Record<string, string>; trustedPrelude: string }> {
		const journal = await this.#environmentJournal();
		const baseEnv = {
			...shellConfig.env,
			...buildNonInteractiveEnv(options.env, {
				baseEnv: shellConfig.env,
				inheritLocale: options.inheritLocale === true,
			}),
		};
		return { childEnv: await journal.childEnv(baseEnv), trustedPrelude: journal.script };
	}

	async #executeClientTerminal(
		command: string,
		options: PowerShellExecutionOptions,
		clientBridge: ClientBridge,
		launchOptions: {
			executable: string;
			cwd: string;
			env: Record<string, string>;
			trustedPrelude: string;
		},
	): Promise<PowerShellResult> {
		const launch = await preparePowerShellLaunch(command, {
			executable: launchOptions.executable,
			cwd: launchOptions.cwd,
			env: launchOptions.env,
			inheritEnv: false,
			trustedPrelude: launchOptions.trustedPrelude,
			interactive: options.clientTerminalInteractive === true,
		});
		let acpLaunch: PowerShellAcpLaunch | undefined;
		try {
			acpLaunch = await preparePowerShellAcpLaunch(launch, clientBridge.capabilities);
			return await executePowerShellAcpTerminal(acpLaunch, {
				clientBridge,
				timeout: options.timeoutMs,
				signal: options.signal,
				onChunk: options.onChunk,
				onPreview: options.onPreview,
				allocateArtifact: options.allocateArtifact,
				sanitizeOutput: options.sanitizeOutput,
			});
		} finally {
			try {
				await acpLaunch?.dispose();
			} finally {
				await launch.dispose();
			}
		}
	}

	async #prepareInteractiveLaunchSerialized(
		command: string,
		options: PowerShellInteractiveLaunchOptions,
	): Promise<PowerShellInteractiveLaunchSnapshot> {
		if (process.platform !== "win32") throw new Error("The PowerShell tool is supported only on Windows");
		const { executable, shellConfig } = this.#powerShellExecutable();
		const startRoots = await this.#canonicalRoots();
		const start = await this.#startingCwd(startRoots);
		await this.#policy?.(command);
		const { childEnv, trustedPrelude } = await this.#scopedChildEnv(shellConfig, options);
		const launch = await preparePowerShellLaunch(command, {
			executable,
			cwd: start.cwd,
			env: childEnv,
			inheritEnv: false,
			trustedPrelude,
			interactive: true,
		});
		return {
			executable,
			cwd: start.cwd,
			launch,
			...(start.reset ? { cwdResetTo: start.cwd } : {}),
		};
	}

	async #executeSerialized(command: string, options: PowerShellExecutionOptions): Promise<PowerShellResult> {
		if (process.platform !== "win32") throw new Error("The PowerShell tool is supported only on Windows");
		const { executable, shellConfig } = this.#powerShellExecutable();
		const maintainProjectWorkingDirectory = cfgShellPowerShellMaintainProjectWorkingDirectory.get(this.#settings);
		const pinForegroundCwd = maintainProjectWorkingDirectory && options.clientTerminalInteractive !== true;
		const startRoots = await this.#canonicalRoots();
		const start = await this.#startingCwd(startRoots, { maintainProjectWorkingDirectory: pinForegroundCwd });
		if (options.signal?.aborted) {
			return {
				output: "[cancelled]\n",
				truncated: false,
				totalLines: 0,
				totalBytes: 0,
				outputLines: 0,
				outputBytes: 0,
				exitCode: undefined,
				cancelled: true,
				...(start.reset ? { cwdResetTo: start.cwd } : {}),
			};
		}

		await this.#policy?.(command);
		const { childEnv, trustedPrelude } = await this.#scopedChildEnv(shellConfig, options);
		const clientBridge = powerShellAcpTerminalClient(options.getClientBridge?.());
		const rawResult: PowerShellResult = clientBridge
			? await this.#executeClientTerminal(command, options, clientBridge, {
					executable,
					cwd: start.cwd,
					env: childEnv,
					trustedPrelude,
				})
			: await executePowerShell(command, {
					executable,
					cwd: start.cwd,
					timeout: options.timeoutMs,
					signal: options.signal,
					env: childEnv,
					inheritEnv: false,
					trustedPrelude,
					onChunk: options.onChunk,
					onPreview: options.onPreview,
					allocateArtifact: options.allocateArtifact,
					sanitizeOutput: options.sanitizeOutput,
				});
		const clientInteractive = clientBridge !== undefined && options.clientTerminalInteractive === true;
		const exitCode = clientInteractive ? rawResult.exitCode : effectivePowerShellExitCode(rawResult);
		const {
			workingDir: reportedWorkingDir,
			movedCwd: reportedMovedCwd,
			timedOut,
			...execution
		} = { ...rawResult, exitCode };

		let workingDir: string | undefined;
		let movedCwd = false;
		let cwdResetTo = start.reset ? start.cwd : undefined;
		const finishRoots = await this.#canonicalRoots();
		const finalCwd = reportedWorkingDir ? await directoryRealPath(reportedWorkingDir) : undefined;
		if (reportedMovedCwd) {
			movedCwd = true;
			if (!clientInteractive) {
				const approved =
					finalCwd !== undefined && finishRoots.realRoots.some(root => sameOrInsidePath(finalCwd, root));
				const completed =
					!execution.cancelled &&
					!timedOut &&
					execution.exitCode === 0 &&
					(execution.control?.success === true || execution.control?.completedNormally === false);
				if (finalCwd && approved && completed) {
					if (maintainProjectWorkingDirectory) {
						const fallback = finishRoots.roots[0]!;
						this.#cwd = fallback;
						cwdResetTo = fallback;
					} else {
						this.#cwd = finalCwd;
						workingDir = finalCwd;
						cwdResetTo = undefined;
					}
				} else if (!finalCwd || !approved) {
					const fallback = finishRoots.roots[0]!;
					this.#cwd = fallback;
					cwdResetTo = fallback;
				} else {
					cwdResetTo = this.#cwd;
				}
			}
		}

		return {
			...execution,
			...(timedOut ? { timedOut: true } : {}),
			...(workingDir ? { workingDir } : {}),
			...(movedCwd ? { movedCwd: true } : {}),
			...(cwdResetTo ? { cwdResetTo } : {}),
		};
	}
}

export type PowerShellAppendDestination =
	| { kind: "current"; manager: SessionManager }
	| { kind: "detached"; manager: SessionManager }
	| { kind: "branch"; manager: SessionManager; parentId: string | null };

export interface PowerShellSessionTarget {
	sessionId: string;
	refs: number;
	destination?: PowerShellAppendDestination;
	pending?: Promise<PowerShellAppendDestination>;
}

interface PendingPowerShellMessage {
	target: PowerShellSessionTarget;
	message: BashExecutionMessage;
}

export interface PowerShellExecuteOptions {
	excludeFromContext?: boolean;
	onRecorded?: (message: BashExecutionMessage) => void;
}

export interface PowerShellSessionTransition {
	oldState: PowerShellSessionState;
	oldTarget: PowerShellSessionTarget;
	newTarget: PowerShellSessionTarget;
	oldSessionId: string;
	oldSessionFile: string | undefined;
	oldLeafId: string | null;
	detachedManager: SessionManager | undefined;
	resolveOld: ((destination: PowerShellAppendDestination) => void) | undefined;
	resolveNew: (destination: PowerShellAppendDestination) => void;
}

export interface PowerShellRunnerHost {
	agent: Agent;
	sessionManager: SessionManager;
	settings: Settings;
	extensionRunner(): ExtensionRunner | undefined;
	isStreaming(): boolean;
}

export class PowerShellRunner {
	readonly #host: PowerShellRunnerHost;
	#state: PowerShellSessionState;
	#abortControllers = new Set<AbortController>();
	#cancelled = false;
	#pendingMessages: PendingPowerShellMessage[] = [];
	#sessionTarget: PowerShellSessionTarget;

	constructor(host: PowerShellRunnerHost) {
		this.#host = host;
		this.#state = this.#createState(host.sessionManager.getCwd());
		this.#sessionTarget = {
			sessionId: host.sessionManager.getSessionId(),
			refs: 0,
			destination: { kind: "current", manager: host.sessionManager },
		};
	}

	get state(): PowerShellSessionState {
		return this.#state;
	}

	#createState(cwd: string): PowerShellSessionState {
		const state = new PowerShellSessionState({
			cwd,
			approvedRoots: () => [this.#state === state ? this.#host.sessionManager.getCwd() : cwd],
			settings: this.#host.settings,
			policy: command => assertPowerShellOperatorPolicy(command, this.#host.settings),
		});
		return state;
	}

	async executePowerShell(
		command: string,
		onChunk?: (chunk: string) => void,
		options?: PowerShellExecuteOptions,
	): Promise<PowerShellResult> {
		const target = this.#captureSessionTarget();
		let targetTransferred = false;
		const abortController = new AbortController();
		this.#abortControllers.add(abortController);
		try {
			const timeoutMs = clampTimeout("powershell", undefined, cfgToolsMaxTimeout.get(this.#host.settings)) * 1000;
			const result = await this.state.execute(command, {
				timeoutMs,
				signal: abortController.signal,
				onChunk,
				allocateArtifact: () => this.#host.sessionManager.allocateArtifactPath(),
				env: sessionShellEnv({ id: target.sessionId, file: this.#host.sessionManager.getSessionFile() }),
				inheritLocale: true,
			});
			if (result.cancelled) this.#cancelled = true;
			targetTransferred = true;
			await this.#recordResultForTarget(target, command, result, options);
			return result;
		} finally {
			this.#abortControllers.delete(abortController);
			if (!targetTransferred) await this.#releaseSessionTarget(target);
		}
	}

	recordPowerShellResult(command: string, result: PowerShellResult, options?: { excludeFromContext?: boolean }): void {
		const target = this.#captureSessionTarget();
		const message = this.#createMessage(command, result, options);
		if (this.#host.isStreaming() && target === this.#sessionTarget) {
			this.#pendingMessages.push({ target, message });
			return;
		}
		if (target.destination) {
			try {
				this.#appendMessage(target.destination, message);
			} finally {
				void this.#releaseSessionTarget(target);
			}
			return;
		}
		void this.#appendOwnedMessage(target, message).catch(error => {
			logger.error("Failed to record PowerShell result in its owning session", { error: String(error) });
		});
	}

	abort(): void {
		for (const abortController of this.#abortControllers) abortController.abort();
	}

	async drainCancelled(): Promise<void> {
		if (this.#cancelled) await this.#tailIdle();
	}

	get isRunning(): boolean {
		return this.#abortControllers.size > 0;
	}

	get hasPendingMessages(): boolean {
		return this.#pendingMessages.length > 0;
	}

	async flushPending(): Promise<void> {
		if (this.#pendingMessages.length === 0) return;
		const pending = this.#pendingMessages;
		this.#pendingMessages = [];
		for (const { target, message } of pending) await this.#appendOwnedMessage(target, message);
	}

	withBranchTransition<T>(mutate: () => T): T {
		const transition = this.beginSessionTransition();
		let transitioned = false;
		try {
			const result = mutate();
			this.markSessionTransition(transition);
			transitioned = true;
			return result;
		} finally {
			this.finishSessionTransition(transition, transitioned);
		}
	}

	beginSessionTransition(options?: { persistDetached?: boolean }): PowerShellSessionTransition {
		const oldTarget = this.#sessionTarget;
		let detachedManager: SessionManager | undefined;
		let resolveOld: ((destination: PowerShellAppendDestination) => void) | undefined;
		if (oldTarget.refs > 0) {
			detachedManager = this.#host.sessionManager.cloneCurrentSession({ persist: options?.persistDetached });
			const pendingOld = Promise.withResolvers<PowerShellAppendDestination>();
			oldTarget.destination = undefined;
			oldTarget.pending = pendingOld.promise;
			resolveOld = pendingOld.resolve;
		}
		const pendingNew = Promise.withResolvers<PowerShellAppendDestination>();
		return {
			oldTarget,
			oldState: this.#state,
			newTarget: {
				sessionId: this.#host.sessionManager.getSessionId(),
				refs: 0,
				pending: pendingNew.promise,
			},
			oldSessionId: this.#host.sessionManager.getSessionId(),
			oldSessionFile: this.#host.sessionManager.getSessionFile(),
			oldLeafId: this.#host.sessionManager.getLeafId(),
			detachedManager,
			resolveOld,
			resolveNew: pendingNew.resolve,
		};
	}

	markSessionTransition(transition: PowerShellSessionTransition): void {
		transition.newTarget.sessionId = this.#host.sessionManager.getSessionId();
		this.#sessionTarget = transition.newTarget;
		const cwd = this.#host.sessionManager.getCwd();
		if (transition.oldSessionId !== transition.newTarget.sessionId) {
			this.#state = this.#createState(cwd);
		} else {
			this.#state.reset(cwd);
		}
	}

	finishSessionTransition(transition: PowerShellSessionTransition, success: boolean): void {
		if (this.#state !== transition.oldState) {
			const retired = success ? transition.oldState : this.#state;
			if (!success) this.#state = transition.oldState;
			void retired.dispose().catch(error => {
				logger.warn("Failed to dispose PowerShell state for a session", { error: String(error) });
			});
		}
		const manager = this.#host.sessionManager;
		const currentDestination: PowerShellAppendDestination = { kind: "current", manager };
		let oldDestination: PowerShellAppendDestination = currentDestination;
		if (success && transition.resolveOld) {
			const currentFile = manager.getSessionFile();
			const sameFile =
				transition.oldSessionFile === currentFile ||
				(transition.oldSessionFile !== undefined &&
					currentFile !== undefined &&
					path.resolve(transition.oldSessionFile) === path.resolve(currentFile));
			const sameSession = transition.oldSessionId === manager.getSessionId() && sameFile;
			if (sameSession) {
				oldDestination =
					transition.oldLeafId === manager.getLeafId()
						? currentDestination
						: { kind: "branch", manager, parentId: transition.oldLeafId };
			} else if (transition.detachedManager) {
				oldDestination = { kind: "detached", manager: transition.detachedManager };
			}
		}
		if (transition.resolveOld) {
			transition.oldTarget.pending = undefined;
			transition.oldTarget.destination = oldDestination;
			transition.resolveOld(oldDestination);
		}
		transition.newTarget.pending = undefined;
		transition.newTarget.destination = currentDestination;
		if (!success) transition.newTarget.sessionId = manager.getSessionId();
		transition.resolveNew(currentDestination);
		if (transition.detachedManager && (oldDestination.kind !== "detached" || transition.oldTarget.refs === 0)) {
			void transition.detachedManager.close().catch(error => {
				logger.warn("Failed to close detached PowerShell session writer", { error: String(error) });
			});
		}
	}

	async dispose(): Promise<void> {
		this.abort();
		await this.state.dispose();
	}

	async #tailIdle(): Promise<void> {
		while (this.#abortControllers.size > 0) await Bun.sleep(5);
	}

	#createMessage(
		command: string,
		result: PowerShellResult,
		options?: { excludeFromContext?: boolean },
	): BashExecutionMessage {
		const meta = outputMeta().truncationFromSummary(result, { direction: "tail" }).get();
		return {
			role: "bashExecution",
			command,
			output: result.output,
			exitCode: result.exitCode,
			cancelled: result.cancelled,
			truncated: result.truncated,
			meta,
			timestamp: Date.now(),
			excludeFromContext: options?.excludeFromContext,
		};
	}

	#captureSessionTarget(): PowerShellSessionTarget {
		this.#sessionTarget.refs++;
		return this.#sessionTarget;
	}

	async #releaseSessionTarget(target: PowerShellSessionTarget): Promise<void> {
		if (target.refs <= 0) throw new Error("PowerShell session target released more than once");
		target.refs--;
		if (target.refs === 0 && target.destination?.kind === "detached") await target.destination.manager.close();
	}

	#appendMessage(destination: PowerShellAppendDestination, message: BashExecutionMessage): void {
		switch (destination.kind) {
			case "current":
				this.#host.agent.appendMessage(message);
				destination.manager.appendMessage(message);
				break;
			case "detached":
				destination.manager.appendMessage(message);
				break;
			case "branch":
				destination.parentId = destination.manager.appendMessageToBranch(message, destination.parentId);
				break;
		}
	}

	async #appendOwnedMessage(target: PowerShellSessionTarget, message: BashExecutionMessage): Promise<void> {
		try {
			const destination = target.destination ?? (await target.pending);
			if (!destination) throw new Error("PowerShell session target has no append destination");
			this.#appendMessage(destination, message);
		} finally {
			await this.#releaseSessionTarget(target);
		}
	}

	async #recordResultForTarget(
		target: PowerShellSessionTarget,
		command: string,
		result: PowerShellResult,
		options?: PowerShellExecuteOptions,
	): Promise<void> {
		const message = this.#createMessage(command, result, options);
		if (this.#host.isStreaming() && target === this.#sessionTarget) {
			this.#pendingMessages.push({ target, message });
		} else {
			await this.#appendOwnedMessage(target, message);
		}
		try {
			options?.onRecorded?.(message);
		} catch (error) {
			logger.error("PowerShell onRecorded callback failed", { error: String(error) });
		}
	}
}

/** Structural compatibility with the interactive shell cwd handoff. */
export function powerShellResultAsBashResult(result: PowerShellResult): BashResult {
	return result as BashResult;
}
