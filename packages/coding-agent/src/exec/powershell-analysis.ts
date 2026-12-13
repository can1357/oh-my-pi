import * as path from "node:path";
import { errorMessage, isRecord } from "@oh-my-pi/pi-utils/type-guards";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { $which } from "@oh-my-pi/pi-utils/which";
import { AbortError, exec as execProcess, type ExecResult } from "@oh-my-pi/pi-utils/ptree";
import powerShellAnalysisScript from "./powershell-analysis.ps1" with { type: "text" };

export type PowerShellEdition = "pwsh" | "powershell";
export type PowerShellInvocationOperator = "none" | "call" | "dot-source";
export type PowerShellInvocationResolution = "static" | "withheld";
export type PowerShellRedirectionKind = "file" | "merge" | "unknown";

export const POWERSHELL_ANALYSIS_DEFAULT_TIMEOUT_MS = 10_000;
export const POWERSHELL_ANALYSIS_DEFAULT_MAX_INPUT_BYTES = 64 * 1024;
export const POWERSHELL_ANALYSIS_DEFAULT_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

export class PowerShellAnalysisError extends Error {}

export class PowerShellAnalysisUnavailableError extends PowerShellAnalysisError {}

export class PowerShellAnalysisInputTooLargeError extends PowerShellAnalysisError {
	readonly bytes: number;
	readonly maxBytes: number;

	constructor(bytes: number, maxBytes: number) {
		super(`PowerShell input is ${bytes} bytes, over the ${maxBytes}-byte analysis cap.`);
		this.name = "PowerShellAnalysisInputTooLargeError";
		this.bytes = bytes;
		this.maxBytes = maxBytes;
	}
}

/** Source positions are .NET/JavaScript UTF-16 string offsets, not UTF-8 byte offsets. */
export interface PowerShellSourceRange {
	/** Source extent text, bounded by the analyzer; inspect `rawTruncated` before treating it as complete. */
	raw: string;
	rawTruncated: boolean;
	startLine: number;
	startColumn: number;
	endLine: number;
	endColumn: number;
	startOffset: number;
	endOffset: number;
}

export interface PowerShellParseError extends PowerShellSourceRange {
	message: string;
	errorId: string;
	incompleteInput: boolean;
}

export interface PowerShellCommandElement extends PowerShellSourceRange {
	kind: string;
	isLiteral: boolean;
	/** Decoded literal token text when `isLiteral` is true; otherwise null. */
	value: string | null;
	parameterName: string | null;
	parameterValue: string | null;
	unresolvedReason: string | null;
}

export interface PowerShellRedirectionTarget extends PowerShellSourceRange {
	kind: string;
	isLiteral: boolean;
	value: string | null;
	unresolvedReason: string | null;
}

export interface PowerShellRedirection extends PowerShellSourceRange {
	kind: PowerShellRedirectionKind;
	fromStream: string | null;
	toStream: string | null;
	append: boolean | null;
	target: PowerShellRedirectionTarget | null;
}

/**
 * Literal invocation facts. `argv` preserves decoded literal casing; `canonicalArgv`
 * lowercases only the command name because PowerShell command lookup is case-insensitive.
 * No alias, module, path, or command discovery is performed.
 */
export interface PowerShellLiteralInvocation {
	commandName: string;
	canonicalCommandName: string;
	/** Command name followed by arguments. */
	argv: string[];
	canonicalArgv: string[];
}

export interface PowerShellInvocation extends PowerShellSourceRange {
	id: number;
	invocationOperator: PowerShellInvocationOperator;
	/**
	 * Syntactic confidence only, never an approval decision. `static` means the command is a direct,
	 * unnested invocation whose command elements and redirection targets are literal. It does not mean
	 * the command is safe, reachable, or approved.
	 */
	resolution: PowerShellInvocationResolution;
	withheldReasons: string[];
	/** Dynamic or conditional AST contexts enclosing this candidate, outermost first. */
	nesting: string[];
	depth: number;
	/** Present when every command element is syntactically literal, even if `resolution` is withheld. */
	literal: PowerShellLiteralInvocation | null;
	elements: PowerShellCommandElement[];
	redirections: PowerShellRedirection[];
	background: boolean;
}

export interface PowerShellControlFlags {
	hasComments: boolean;
	hasPipelines: boolean;
	hasPipelineChainOperators: boolean;
	hasBackgroundOperators: boolean;
	hasSequentialOperators: boolean;
	hasMultipleStatements: boolean;
	hasRedirections: boolean;
	hasControlFlow: boolean;
	hasAssignments: boolean;
	hasExpressionPipelines: boolean;
	hasInvocationOperators: boolean;
	statementCount: number;
}

export interface PowerShellDynamicConstruct extends PowerShellSourceRange {
	kind: string;
}

export interface PowerShellTruncation {
	invocations: boolean;
	dynamicConstructs: boolean;
	rawText: boolean;
	literals: boolean;
}

export interface PowerShellEngineInfo {
	edition: PowerShellEdition;
	executablePath: string;
	psVersion: string;
	psEdition: string;
}

export interface PowerShellAnalysis {
	protocolVersion: 1;
	valid: boolean;
	/** False when parsing failed or a structural output cap omitted candidates. */
	analysisComplete: boolean;
	parseErrors: PowerShellParseError[];
	invocations: PowerShellInvocation[];
	invocationsTotal: number;
	control: PowerShellControlFlags;
	dynamicConstructs: PowerShellDynamicConstruct[];
	dynamicConstructsTotal: number;
	hasUnresolvedDynamicConstructs: boolean;
	truncation: PowerShellTruncation;
	engine: PowerShellEngineInfo;
}

interface PowerShellAnalyzerWire {
	protocolVersion: 1;
	valid: boolean;
	analysisComplete: boolean;
	parseErrors: PowerShellParseError[];
	invocations: PowerShellInvocation[];
	invocationsTotal: number;
	control: PowerShellControlFlags;
	dynamicConstructs: PowerShellDynamicConstruct[];
	dynamicConstructsTotal: number;
	hasUnresolvedDynamicConstructs: boolean;
	truncation: PowerShellTruncation;
	engine: {
		psVersion: string;
		psEdition: string;
	};
}

export interface PowerShellAnalysisOptions {
	/** Edition used both to launch the host and to parse the source. Defaults to pwsh, falling back to Windows PowerShell. */
	edition?: PowerShellEdition;
	/** Explicit host executable. When omitted, a fixed system install is preferred before PATH lookup. */
	executablePath?: string;
	/** Positive milliseconds. There is no disable value; parsing is always bounded. */
	timeoutMs?: number;
	signal?: AbortSignal;
	maxInputBytes?: number;
	maxOutputBytes?: number;
}

async function fileExists(filePath: string): Promise<boolean> {
	try {
		return await Bun.file(filePath).exists();
	} catch {
		return false;
	}
}

/** Resolve a PowerShell host without using it for command discovery or profile execution. */
export async function findPowerShellExecutable(
	edition: PowerShellEdition,
	executablePath?: string,
): Promise<string | null> {
	if (executablePath) return executablePath;
	if (process.platform === "win32") {
		const fixedCandidates: string[] = [];
		if (edition === "powershell") {
			const systemRoot = process.env.SystemRoot?.trim() || process.env.SYSTEMROOT?.trim() || "C:\\Windows";
			fixedCandidates.push(path.win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"));
		} else {
			const programFiles =
				process.env.ProgramFiles?.trim() || process.env.ProgramW6432?.trim() || "C:\\Program Files";
			fixedCandidates.push(path.win32.join(programFiles, "PowerShell", "7", "pwsh.exe"));
		}
		for (const candidate of fixedCandidates) {
			if (await fileExists(candidate)) return candidate;
		}
	}
	return $which(edition) ?? $which(`${edition}.exe`);
}

function positiveLimit(value: number | undefined, fallback: number, name: string): number {
	const resolved = Math.floor(value ?? fallback);
	if (!Number.isFinite(resolved) || resolved <= 0) {
		throw new PowerShellAnalysisError(`${name} must be a positive finite number.`);
	}
	return resolved;
}

async function resolveAnalyzer(
	options: PowerShellAnalysisOptions,
): Promise<{ edition: PowerShellEdition; executablePath: string }> {
	if (options.edition) {
		const executablePath = await findPowerShellExecutable(options.edition, options.executablePath);
		if (!executablePath)
			throw new PowerShellAnalysisUnavailableError(`PowerShell edition '${options.edition}' was not found.`);
		return { edition: options.edition, executablePath };
	}

	const pwsh = await findPowerShellExecutable("pwsh", options.executablePath);
	if (pwsh) return { edition: "pwsh", executablePath: pwsh };
	if (!options.executablePath) {
		const powershell = await findPowerShellExecutable("powershell");
		if (powershell) return { edition: "powershell", executablePath: powershell };
	}
	throw new PowerShellAnalysisUnavailableError("No supported PowerShell executable was found.");
}

function assertAnalyzerWire(value: unknown): asserts value is PowerShellAnalyzerWire {
	if (
		!isRecord(value) ||
		value.protocolVersion !== 1 ||
		typeof value.valid !== "boolean" ||
		typeof value.analysisComplete !== "boolean" ||
		!Array.isArray(value.parseErrors) ||
		!Array.isArray(value.invocations) ||
		typeof value.invocationsTotal !== "number" ||
		!isRecord(value.control) ||
		!Array.isArray(value.dynamicConstructs) ||
		typeof value.dynamicConstructsTotal !== "number" ||
		typeof value.hasUnresolvedDynamicConstructs !== "boolean" ||
		!isRecord(value.truncation) ||
		!isRecord(value.engine) ||
		typeof value.engine.psVersion !== "string" ||
		typeof value.engine.psEdition !== "string"
	) {
		throw new PowerShellAnalysisError("PowerShell analyzer returned a malformed result.");
	}
}

/**
 * Parse PowerShell source with the real PowerShell AST parser in a fresh bounded host.
 *
 * The candidate is stdin data to the fixed bootstrap. The bootstrap never invokes, dot-sources,
 * resolves, or discovers candidate commands, never loads a profile, and never evaluates expandable
 * strings or script blocks. `static`/`literal` fields are facts for a permission layer to consume;
 * this module deliberately makes no positive approval decision.
 */
export async function analyzePowerShell(
	command: string,
	options: PowerShellAnalysisOptions = {},
): Promise<PowerShellAnalysis> {
	options.signal?.throwIfAborted();
	const maxInputBytes = positiveLimit(
		options.maxInputBytes,
		POWERSHELL_ANALYSIS_DEFAULT_MAX_INPUT_BYTES,
		"maxInputBytes",
	);
	const maxOutputBytes = positiveLimit(
		options.maxOutputBytes,
		POWERSHELL_ANALYSIS_DEFAULT_MAX_OUTPUT_BYTES,
		"maxOutputBytes",
	);
	const timeoutMs = positiveLimit(options.timeoutMs, POWERSHELL_ANALYSIS_DEFAULT_TIMEOUT_MS, "timeoutMs");
	const inputBytes = Buffer.byteLength(command, "utf8");
	if (inputBytes > maxInputBytes) throw new PowerShellAnalysisInputTooLargeError(inputBytes, maxInputBytes);

	const analyzer = await resolveAnalyzer(options);
	await using analyzerDir = await TempDir.create("omp-powershell-analysis-");
	const analyzerScriptPath = analyzerDir.join("powershell-analysis.ps1");
	await Bun.write(analyzerScriptPath, powerShellAnalysisScript);
	const argv = [
		analyzer.executablePath,
		"-NoLogo",
		"-NoProfile",
		"-NonInteractive",
		"-ExecutionPolicy",
		"Bypass",
		"-File",
		analyzerScriptPath,
	];

	let result: ExecResult;
	try {
		result = await execProcess(argv, {
			input: command,
			timeout: timeoutMs,
			signal: options.signal,
		});
	} catch (error) {
		if (error instanceof AbortError) throw error;
		throw new PowerShellAnalysisError(`PowerShell analyzer failed for ${analyzer.edition}: ${errorMessage(error)}`, {
			cause: error,
		});
	}

	const outputBytes = Buffer.byteLength(result.stdout, "utf8");
	if (outputBytes > maxOutputBytes) {
		throw new PowerShellAnalysisError(
			`PowerShell analyzer output is ${outputBytes} bytes, over the ${maxOutputBytes}-byte cap.`,
		);
	}
	const stdout = result.stdout.trim();
	if (!stdout) throw new PowerShellAnalysisError("PowerShell analyzer returned no output.");

	let parsed: unknown;
	try {
		parsed = JSON.parse(stdout);
	} catch (error) {
		throw new PowerShellAnalysisError("PowerShell analyzer returned invalid JSON.", { cause: error });
	}
	assertAnalyzerWire(parsed);

	return {
		...parsed,
		engine: {
			edition: parsed.engine.psEdition === "Core" ? "pwsh" : "powershell",
			executablePath: analyzer.executablePath,
			psVersion: parsed.engine.psVersion,
			psEdition: parsed.engine.psEdition,
		},
	};
}
