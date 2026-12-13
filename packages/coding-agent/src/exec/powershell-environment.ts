import * as fs from "node:fs/promises";
import { hasFsCode, isEnoent, isValidEnvName, postmortem, TempDir } from "@oh-my-pi/pi-utils";
import { writeFileAtomically } from "../utils/atomic-file";
import powerShellEnvironmentScript from "./powershell-environment.ps1" with { type: "text" };

/** Environment variable carrying the private journal path to one PowerShell child. */
export const POWERSHELL_ENV_JOURNAL_VARIABLE = "OMP_POWERSHELL_ENV_JOURNAL";
export const POWERSHELL_ENV_JOURNAL_FILENAME = "environment.jsonl";

export type PowerShellEnvironmentRecord =
	| { v: 1; op: "set"; name: string; value: string }
	| { v: 1; op: "remove"; name: string };

export interface PowerShellEnvironmentRecordIssue {
	/** 1-based JSONL line number. */
	line: number;
	/** Validation or parse failure. Never contains the rejected value. */
	reason: string;
}

export interface PowerShellEnvironmentJsonl {
	/** Valid records in file order. */
	records: PowerShellEnvironmentRecord[];
	/** Independently rejected malformed lines in file order. */
	issues: PowerShellEnvironmentRecordIssue[];
}

export interface PowerShellEnvironmentSnapshot {
	/** `baseEnv` with the session overlay applied after it. */
	env: Record<string, string>;
	/** Valid journal records in commit order. Empty when the journal was revoked. */
	records: PowerShellEnvironmentRecord[];
	/** Malformed lines skipped while reading the journal. */
	issues: PowerShellEnvironmentRecordIssue[];
	/** False once the journal file has been deleted, which revokes the session overlay. */
	journalExists: boolean;
}

export interface PowerShellEnvironmentJournal {
	/** Controller-owned temporary directory private to this live session. */
	readonly directory: string;
	/** UTF-8 JSONL journal inside {@link directory}. */
	readonly journalPath: string;
	/** In-memory PowerShell helper source defining `Set-OmpEnvironment` and `Remove-OmpEnvironment`. */
	readonly script: string;
	/** Parse outcome of the one-session initialization JSONL supplied at creation. */
	readonly initialization: PowerShellEnvironmentJsonl;
	readonly disposed: boolean;
	/** Session-private control environment the launcher must force into each child. */
	controlEnv(): Record<string, string>;
	/** Read the current journal and apply it after `baseEnv`. */
	snapshot(baseEnv: Record<string, string | undefined>): Promise<PowerShellEnvironmentSnapshot>;
	/** {@link snapshot}'s child environment plus this session's private control variable. */
	childEnv(baseEnv: Record<string, string | undefined>): Promise<Record<string, string>>;
	/** Append validated startup records without rewriting records already committed to the journal. */
	appendStartupRecords(jsonl: string): Promise<void>;
	/** Delete the session directory, revoking the overlay for future children. */
	dispose(): Promise<void>;
	[Symbol.asyncDispose](): Promise<void>;
}

export interface PowerShellEnvironmentJournalOptions {
	/**
	 * One-session hook initialization as JSONL records. Valid lines are accepted
	 * independently; malformed or policy-violating lines are skipped and reported in
	 * the created journal's {@link PowerShellEnvironmentJournal.initialization}.
	 */
	initialJsonl?: string;
}

const POLICY_CONTROL_NAMES = new Set(
	["CLAUDE_ENV_FILE", "BASH_ENV", "ENV", "PSEXECUTIONPOLICYPREFERENCE"].map(name => name.toUpperCase()),
);
const PRIVATE_CONTROL_PREFIXES = ["OMP_POWERSHELL_ENV_", "PI_POWERSHELL_ENV_"] as const;
const WINDOWS_DRIVE_NAME_RE = /^[A-Za-z]:$/;
const WINDOWS_ENVIRONMENT_PART_LENGTH_LIMIT = 32767;
const CLAUDE_EXPORT_PREFIX_RE = /^export[ \t]+/;
const CLAUDE_DECLARE_EXPORT_PREFIX_RE = /^declare[ \t]+-x[ \t]+/;
const CLAUDE_UNQUOTED_VALUE_CHAR_RE = /^[A-Za-z0-9_@%+=:,./-]$/;

function foldWindowsEnvName(name: string): string {
	return name.toUpperCase();
}

/**
 * Validate a native Windows environment name. Windows permits broad Unicode
 * names, including spaces and newlines; `=`, NUL, drive bookkeeping names and
 * shell/session policy controls are not user data and are rejected.
 */
export function powerShellEnvironmentNameError(name: unknown): string | null {
	if (typeof name !== "string") return "must be a string";
	if (name.length === 0) return "must not be empty";
	if (name.includes("\0")) return "must not contain NUL";
	if (name.startsWith("=") || WINDOWS_DRIVE_NAME_RE.test(name)) return "is a reserved drive bookkeeping name";
	if (name.includes("=")) return "must not contain '='";
	const folded = foldWindowsEnvName(name);
	if (PRIVATE_CONTROL_PREFIXES.some(prefix => folded.startsWith(prefix))) {
		return "is reserved for session metadata";
	}
	if (POLICY_CONTROL_NAMES.has(folded)) return "is an environment policy control";
	return null;
}

export function isPowerShellEnvironmentName(name: unknown): name is string {
	return powerShellEnvironmentNameError(name) === null;
}

/** Validate an environment value. NUL is the only byte the Windows environment block cannot carry. */
export function powerShellEnvironmentValueError(value: unknown): string | null {
	if (typeof value !== "string") return "must be a string";
	if (value.includes("\0")) return "must not contain NUL";
	return null;
}

export function isPowerShellEnvironmentValue(value: unknown): value is string {
	return powerShellEnvironmentValueError(value) === null;
}

interface ClaudeLiteralValuePart {
	readonly value: string;
	readonly end: number;
}

function invalidClaudeEnvironmentLine(line: number, reason: string): never {
	throw new Error(`Invalid Claude environment file line ${line}: ${reason}`);
}

function claudeAssignmentNameStart(line: string): number {
	const declaration = CLAUDE_DECLARE_EXPORT_PREFIX_RE.exec(line);
	if (declaration) return declaration[0].length;
	const exportation = CLAUDE_EXPORT_PREFIX_RE.exec(line);
	if (exportation) return exportation[0].length;
	return 0;
}

function parseClaudeDoubleQuotedValuePart(line: string, start: number): ClaudeLiteralValuePart | null {
	let value = "";
	for (let index = start + 1; index < line.length;) {
		const char = line[index];
		if (char === '"') return { value, end: index + 1 };
		if (char === "$" || char === "`") return null;
		if (char === "\\") {
			if (index + 1 >= line.length) return null;
			const next = line[index + 1];
			if (next === "$" || next === "`" || next === '"' || next === "\\") value += next;
			else value += char + next;
			index += 2;
			continue;
		}
		value += char;
		index++;
	}
	return null;
}

function parseClaudeLiteralValue(line: string, start: number): string | null {
	let value = "";
	let index = start;
	while (index < line.length) {
		const char = line[index];
		if (char === "'") {
			const end = line.indexOf("'", index + 1);
			if (end < 0) return null;
			value += line.slice(index + 1, end);
			index = end + 1;
			continue;
		}
		if (char === '"') {
			const part = parseClaudeDoubleQuotedValuePart(line, index);
			if (part === null) return null;
			value += part.value;
			index = part.end;
			continue;
		}
		if (!CLAUDE_UNQUOTED_VALUE_CHAR_RE.test(char)) return null;
		let end = index + 1;
		while (end < line.length && CLAUDE_UNQUOTED_VALUE_CHAR_RE.test(line[end])) end++;
		value += line.slice(index, end);
		index = end;
	}
	return value;
}

export function parseClaudeEnvironmentFile(text: string): PowerShellEnvironmentRecord[] {
	const records: PowerShellEnvironmentRecord[] = [];
	for (const [index, rawLine] of text.split("\n").entries()) {
		const lineNumber = index + 1;
		const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
		if (line.trim().length === 0 || line.trimStart().startsWith("#")) continue;

		const nameStart = claudeAssignmentNameStart(line);
		const equals = line.indexOf("=", nameStart);
		if (equals < 0) invalidClaudeEnvironmentLine(lineNumber, "line is not a literal assignment");
		const name = line.slice(nameStart, equals);
		if (!isValidEnvName(name)) invalidClaudeEnvironmentLine(lineNumber, "assignment name is not a shell identifier");

		const value = parseClaudeLiteralValue(line, equals + 1);
		if (value === null) invalidClaudeEnvironmentLine(lineNumber, "assignment value is not literal");
		if (name.length > WINDOWS_ENVIRONMENT_PART_LENGTH_LIMIT) {
			invalidClaudeEnvironmentLine(lineNumber, "assignment name exceeds the Windows environment size limit");
		}
		if (value.length > WINDOWS_ENVIRONMENT_PART_LENGTH_LIMIT) {
			invalidClaudeEnvironmentLine(lineNumber, "assignment value exceeds the Windows environment size limit");
		}
		const nameError = powerShellEnvironmentNameError(name);
		if (nameError) invalidClaudeEnvironmentLine(lineNumber, `assignment name ${nameError}`);
		const valueError = powerShellEnvironmentValueError(value);
		if (valueError) invalidClaudeEnvironmentLine(lineNumber, `assignment value ${valueError}`);
		records.push({ v: 1, op: "set", name, value });
	}
	return records;
}

function isRecordObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateRecord(value: unknown): PowerShellEnvironmentRecord | string {
	if (!isRecordObject(value)) return "record must be an object";
	if (value.v !== 1) return "record has an unsupported version";
	const op = value.op;
	if (op !== "set" && op !== "remove") return "record operation must be 'set' or 'remove'";

	const expectedKeys = op === "set" ? ["v", "op", "name", "value"] : ["v", "op", "name"];
	for (const key of Object.keys(value)) {
		if (!expectedKeys.includes(key)) return "record contains an unexpected field";
	}
	for (const key of expectedKeys) {
		if (!Object.hasOwn(value, key)) return "record is missing a required field";
	}

	const nameError = powerShellEnvironmentNameError(value.name);
	if (nameError) return `record name ${nameError}`;
	const name = value.name as string;
	if (op === "remove") return { v: 1, op, name };

	const valueError = powerShellEnvironmentValueError(value.value);
	if (valueError) return `record value ${valueError}`;
	return { v: 1, op, name, value: value.value as string };
}

/** Parse JSONL records independently: one malformed line never invalidates valid neighbors. */
export function parsePowerShellEnvironmentJsonl(jsonl: string): PowerShellEnvironmentJsonl {
	const records: PowerShellEnvironmentRecord[] = [];
	const issues: PowerShellEnvironmentRecordIssue[] = [];
	if (jsonl.length === 0) return { records, issues };

	const lines = jsonl.split("\n");
	if (lines.at(-1) === "") lines.pop();
	for (const [index, line] of lines.entries()) {
		const lineNumber = index + 1;
		if (line.trim().length === 0) {
			issues.push({ line: lineNumber, reason: "line is blank" });
			continue;
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			issues.push({ line: lineNumber, reason: "line is not valid JSON" });
			continue;
		}
		const record = validateRecord(parsed);
		if (typeof record === "string") {
			issues.push({ line: lineNumber, reason: record });
		} else {
			records.push(record);
		}
	}
	return { records, issues };
}

/** Serialize one already-typed record after re-validating it; errors never echo the value. */
export function serializePowerShellEnvironmentRecord(record: PowerShellEnvironmentRecord): string {
	const nameError = powerShellEnvironmentNameError(record.name);
	if (nameError) throw new Error(`Invalid PowerShell environment record name: ${nameError}`);
	if (record.op === "remove") return JSON.stringify({ v: 1, op: "remove", name: record.name });
	const valueError = powerShellEnvironmentValueError(record.value);
	if (valueError) throw new Error(`Invalid PowerShell environment record value: ${valueError}`);
	return JSON.stringify({ v: 1, op: "set", name: record.name, value: record.value });
}

/** Serialize records as UTF-8 JSONL text with a trailing newline whenever non-empty. */
export function serializePowerShellEnvironmentJsonl(records: Iterable<PowerShellEnvironmentRecord>): string {
	const lines = [...records].map(serializePowerShellEnvironmentRecord);
	return lines.length === 0 ? "" : `${lines.join("\n")}\n`;
}

function putWindowsEnvValue(
	env: Record<string, string>,
	slots: Map<string, string>,
	name: string,
	value: string | undefined,
): void {
	const folded = foldWindowsEnvName(name);
	const previous = slots.get(folded);
	if (previous !== undefined) delete env[previous];
	if (value === undefined) {
		slots.delete(folded);
		return;
	}
	env[name] = value;
	slots.set(folded, name);
}

/**
 * Apply valid records after an inherited environment without mutating either.
 * Names collapse case-insensitively as Windows does; a remove masks every casing
 * of the inherited key and a later set chooses the casing visible to the child.
 */
export function applyPowerShellEnvironmentRecords(
	baseEnv: Record<string, string | undefined>,
	records: Iterable<PowerShellEnvironmentRecord>,
): Record<string, string> {
	const env: Record<string, string> = {};
	const slots = new Map<string, string>();
	for (const [name, value] of Object.entries(baseEnv)) {
		putWindowsEnvValue(env, slots, name, value);
	}
	for (const record of records) {
		if (record.op === "remove") putWindowsEnvValue(env, slots, record.name, undefined);
		else putWindowsEnvValue(env, slots, record.name, record.value);
	}
	return env;
}

/** Read a journal file as data (never shell code) and apply its valid records to `baseEnv`. */
async function openPowerShellEnvironmentReadLock(journalPath: string): Promise<fs.FileHandle | undefined> {
	const deadline = performance.now() + 30_000;
	for (;;) {
		try {
			// A shared read handle prevents the PowerShell writer from opening the lock exclusively.
			return await fs.open(`${journalPath}.lock`, "r");
		} catch (error) {
			if (isEnoent(error)) return undefined;
			if (!hasFsCode(error, "EBUSY") || performance.now() >= deadline) throw error;
			await Bun.sleep(5);
		}
	}
}

export async function readPowerShellEnvironmentSnapshot(
	journalPath: string,
	baseEnv: Record<string, string | undefined>,
): Promise<PowerShellEnvironmentSnapshot> {
	const lock = process.platform === "win32" ? await openPowerShellEnvironmentReadLock(journalPath) : undefined;
	let text: string;
	try {
		text = await Bun.file(journalPath).text();
	} catch (error) {
		if (isEnoent(error)) {
			return { env: applyPowerShellEnvironmentRecords(baseEnv, []), records: [], issues: [], journalExists: false };
		}
		throw error;
	} finally {
		await lock?.close();
	}
	const { records, issues } = parsePowerShellEnvironmentJsonl(text);
	return { env: applyPowerShellEnvironmentRecords(baseEnv, records), records, issues, journalExists: true };
}

function setCaseInsensitiveEnvValue(env: Record<string, string>, name: string, value: string): void {
	const folded = foldWindowsEnvName(name);
	for (const key of Object.keys(env)) {
		if (foldWindowsEnvName(key) === folded) delete env[key];
	}
	env[name] = value;
}

/** Create the controller-owned per-session journal and privately publish its integration data. */
export async function createPowerShellEnvironmentJournal(
	options: PowerShellEnvironmentJournalOptions = {},
): Promise<PowerShellEnvironmentJournal> {
	if (process.platform !== "win32") {
		throw new Error("PowerShell environment journals are supported only on Windows");
	}

	const initialization = parsePowerShellEnvironmentJsonl(options.initialJsonl ?? "");
	const tempDir = await TempDir.create("omp-powershell-env-");
	const journalPath = tempDir.join(POWERSHELL_ENV_JOURNAL_FILENAME);
	try {
		await Bun.write(`${journalPath}.lock`, "");
		await writeFileAtomically(journalPath, serializePowerShellEnvironmentJsonl(initialization.records));
	} catch (error) {
		await tempDir.remove().catch(() => {});
		throw error;
	}

	let disposed = false;
	const disposeSync = (): void => {
		if (disposed) return;
		disposed = true;
		tempDir.removeSync();
	};
	const cancelCleanup = postmortem.register(
		`powershell-environment-${process.pid}-${crypto.randomUUID()}`,
		() => {
			disposeSync();
		},
		{ exitOnly: true },
	);

	const dispose = async (): Promise<void> => {
		if (disposed) return;
		disposed = true;
		cancelCleanup();
		await tempDir.remove();
	};

	return {
		directory: tempDir.path(),
		journalPath,
		script: powerShellEnvironmentScript,
		initialization,
		get disposed() {
			return disposed;
		},
		controlEnv() {
			return { [POWERSHELL_ENV_JOURNAL_VARIABLE]: journalPath };
		},
		async snapshot(baseEnv) {
			return readPowerShellEnvironmentSnapshot(journalPath, baseEnv);
		},
		async childEnv(baseEnv) {
			const snapshot = await readPowerShellEnvironmentSnapshot(journalPath, baseEnv);
			setCaseInsensitiveEnvValue(snapshot.env, POWERSHELL_ENV_JOURNAL_VARIABLE, journalPath);
			return snapshot.env;
		},
		async appendStartupRecords(jsonl) {
			const records = parsePowerShellEnvironmentJsonl(jsonl).records;
			if (disposed || records.length === 0) return;
			let current: string;
			try {
				current = await Bun.file(journalPath).text();
			} catch (error) {
				if (isEnoent(error)) return;
				throw error;
			}
			const separator = current.length > 0 && !current.endsWith("\n") ? "\n" : "";
			try {
				await writeFileAtomically(
					journalPath,
					`${current}${separator}${serializePowerShellEnvironmentJsonl(records)}`,
				);
			} catch (error) {
				if (isEnoent(error)) return;
				throw error;
			}
		},
		dispose,
		async [Symbol.asyncDispose]() {
			await dispose();
		},
	};
}
