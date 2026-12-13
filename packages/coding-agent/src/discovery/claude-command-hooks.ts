export const CLAUDE_POWERSHELL_HOOK_EVENTS = ["SessionStart", "PreToolUse", "PostToolUse"] as const;
export type ClaudePowerShellHookEvent = (typeof CLAUDE_POWERSHELL_HOOK_EVENTS)[number];

export const CLAUDE_POWERSHELL_HOOK_DEFAULT_TIMEOUT_SECONDS = 60;
export const CLAUDE_POWERSHELL_HOOK_MAX_TIMEOUT_SECONDS = 600;
export const CLAUDE_HOOK_SETTINGS_MAX_UTF8_BYTES = 128 * 1024;
export const CLAUDE_HOOK_MATCHER_MAX_CHARS = 256;
export const CLAUDE_HOOK_COMMAND_MAX_CHARS = 16 * 1024;
export const CLAUDE_HOOK_ENTRIES_MAX_PER_EVENT = 64;
export const CLAUDE_HOOKS_MAX_PER_ENTRY = 32;

export type ClaudePowerShellHookFailureBehavior = "block" | "ignore";

export interface ClaudePowerShellCommandHook {
	type: "command";
	shell: "powershell";
	command: string;
	timeout: number;
	onFailure?: ClaudePowerShellHookFailureBehavior;
}

export interface ClaudePowerShellHookLiteralMatcher {
	kind: "literal";
	source: string;
	values: readonly string[];
}

export interface ClaudePowerShellHookRegexMatcher {
	kind: "regex";
	source: string;
	regex: RegExp;
}

export type ClaudePowerShellHookMatcher = ClaudePowerShellHookLiteralMatcher | ClaudePowerShellHookRegexMatcher;

export interface ClaudePowerShellHookEventDeclaration {
	event: ClaudePowerShellHookEvent;
	matcher?: ClaudePowerShellHookMatcher;
	hooks: readonly ClaudePowerShellCommandHook[];
}

const textEncoder = new TextEncoder();
const literalMatcherPattern = /^[A-Za-z0-9_ ,|-]+$/u;
const matcherSeparatorPattern = /[|,]/u;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwn(record: Record<string, unknown>, key: string): boolean {
	return Object.prototype.hasOwnProperty.call(record, key);
}

function withinSettingsSizeLimit(settings: unknown): boolean {
	const serialized = JSON.stringify(settings);
	if (serialized === undefined || serialized.length > CLAUDE_HOOK_SETTINGS_MAX_UTF8_BYTES) return false;
	return textEncoder.encode(serialized).byteLength <= CLAUDE_HOOK_SETTINGS_MAX_UTF8_BYTES;
}

type ParsedMatcher = { status: "valid"; matcher?: ClaudePowerShellHookMatcher } | { status: "invalid" };

function parseMatcher(value: unknown): ParsedMatcher {
	if (value === undefined) return { status: "valid" };
	if (typeof value !== "string" || value.length > CLAUDE_HOOK_MATCHER_MAX_CHARS) return { status: "invalid" };
	if (value.length === 0 || value === "*") return { status: "valid" };

	if (!literalMatcherPattern.test(value)) {
		try {
			return { status: "valid", matcher: { kind: "regex", source: value, regex: new RegExp(value) } };
		} catch {
			return { status: "invalid" };
		}
	}

	const values = value.split(matcherSeparatorPattern).map(part => part.trim());
	if (values.some(part => part.length === 0)) return { status: "invalid" };
	return { status: "valid", matcher: { kind: "literal", source: value, values } };
}

function parseTimeout(value: unknown): number | undefined {
	if (value === undefined) return CLAUDE_POWERSHELL_HOOK_DEFAULT_TIMEOUT_SECONDS;
	if (
		typeof value === "number" &&
		Number.isFinite(value) &&
		value > 0 &&
		value <= CLAUDE_POWERSHELL_HOOK_MAX_TIMEOUT_SECONDS
	) {
		return value;
	}
	return undefined;
}

function parseOnFailure(value: unknown): ClaudePowerShellHookFailureBehavior | undefined | null {
	if (value === undefined) return undefined;
	if (value === "block" || value === "ignore") return value;
	return null;
}

type ParsedHook =
	| { status: "valid"; hook: ClaudePowerShellCommandHook }
	| { status: "ignored" }
	| { status: "invalid" };

function parseHook(value: unknown): ParsedHook {
	if (!isRecord(value)) return { status: "invalid" };
	if (hasOwn(value, "args")) return { status: "ignored" };
	if (value.type !== "command" || value.shell !== "powershell") return { status: "ignored" };

	const command = value.command;
	if (
		typeof command !== "string" ||
		command.length === 0 ||
		command.trim().length === 0 ||
		command.length > CLAUDE_HOOK_COMMAND_MAX_CHARS
	) {
		return { status: "invalid" };
	}

	const timeout = parseTimeout(value.timeout);
	if (timeout === undefined) return { status: "invalid" };

	const onFailure = parseOnFailure(value.onFailure);
	if (onFailure === null) return { status: "invalid" };

	return {
		status: "valid",
		hook: {
			type: "command",
			shell: "powershell",
			command,
			timeout,
			...(onFailure === undefined ? {} : { onFailure }),
		},
	};
}

function parseEntry(
	event: ClaudePowerShellHookEvent,
	value: unknown,
): ClaudePowerShellHookEventDeclaration | undefined {
	if (!isRecord(value)) return undefined;

	const matcherResult = parseMatcher(value.matcher);
	if (matcherResult.status === "invalid") return undefined;

	const hookValues = value.hooks;
	if (!Array.isArray(hookValues) || hookValues.length > CLAUDE_HOOKS_MAX_PER_ENTRY) return undefined;

	const hooks: ClaudePowerShellCommandHook[] = [];
	for (const hookValue of hookValues) {
		const parsedHook = parseHook(hookValue);
		if (parsedHook.status === "invalid") return undefined;
		if (parsedHook.status === "valid") hooks.push(parsedHook.hook);
	}
	if (hooks.length === 0) return undefined;

	return {
		event,
		...(matcherResult.matcher === undefined ? {} : { matcher: matcherResult.matcher }),
		hooks,
	};
}

function parseSettings(settings: unknown): ClaudePowerShellHookEventDeclaration[] {
	if (!isRecord(settings) || !withinSettingsSizeLimit(settings)) return [];
	const hookSettings = settings.hooks;
	if (!isRecord(hookSettings)) return [];

	const declarations: ClaudePowerShellHookEventDeclaration[] = [];
	for (const event of CLAUDE_POWERSHELL_HOOK_EVENTS) {
		if (!hasOwn(hookSettings, event)) continue;
		const entries = hookSettings[event];
		if (!Array.isArray(entries) || entries.length > CLAUDE_HOOK_ENTRIES_MAX_PER_EVENT) continue;
		for (const entry of entries) {
			const declaration = parseEntry(event, entry);
			if (declaration !== undefined) declarations.push(declaration);
		}
	}
	return declarations;
}

export function parseClaudePowerShellHooks(settings: unknown): ClaudePowerShellHookEventDeclaration[] {
	try {
		return parseSettings(settings);
	} catch {
		return [];
	}
}
