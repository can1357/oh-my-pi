/**
 * Single source of truth for argv flag classification, shared by `parseArgs`, the profile bootstrap,
 * and subcommand detection, which all derive their flag sets from these records.
 *
 * IMPORT RULE: no runtime imports from `@oh-my-pi/pi-utils` (direct or transitive): its `env.ts`
 * loads `.env` files at module init, racing the profile bootstrap. Type-only imports are safe;
 * setters receive runtime dependencies through {@link ParseDeps}.
 */

import { isServiceTierOpenAISettingValue, SERVICE_TIER_OPENAI_VALUES } from "../config/service-tier";
import { parseMaxFps } from "../config/frame-rate";
import { parseMotionMode } from "../config/motion-presets";
import { parseSpinnerInterval } from "../config/spinner-interval";
import type { StructuredSubagentSchemaMode } from "../task/task-details";
import type { ApprovalMode } from "../tools/approval";
import type { ConfiguredThinkingLevel } from "../utils/render-utils";
import type { Args, Mode } from "./args";
import { PREPAINT_MODES, parsePrepaintMode } from "./prepaint";
import { CliUsageError } from "./usage-error";

/** Runtime dependencies `args.ts` injects into the setters that validate input. */
export interface ParseDeps {
	parseThinking: (value: string | null | undefined) => ConfiguredThinkingLevel | undefined;
	normalizeToolNames: (values: Iterable<string>) => string[];
	thinkingEfforts: readonly string[];
}

export type StringSetter = (result: Args, value: string, flag: string, deps: ParseDeps) => void;

/**
 * Every optional flag rejects a `-`-prefixed successor. `rejectEmpty` also treats `""` as no value:
 * an empty session prefix would otherwise match every session.
 */
export interface OptionalFlagConfig {
	/** Receives `undefined` for the bare form. */
	set: (result: Args, value: string | undefined) => void;
	rejectEmpty?: boolean;
}

/** Plain string flags and the `Args` field each sets. */
const STRING_FIELDS = {
	"--cwd": "cwd",
	"--fork": "fork",
	"--provider": "provider",
	"--model": "model",
	"--smol": "smol",
	"--slow": "slow",
	"--plan": "plan",
	/** Start on a saved model preset's roles and default thinking level (ephemeral). */
	"--preset": "preset",
	"--prewalk-into": "prewalkInto",
	"--plan-yolo-into": "planYoloInto",
	"--api-key": "apiKey",
	"--system-prompt": "systemPrompt",
	"--system-prompt-template": "systemPromptTemplate",
	"--append-system-prompt": "appendSystemPrompt",
	/** Agent definition name that rule `agents` scoping matches against (default `main`). */
	"--agent-name": "agentName",
	"--provider-session-id": "providerSessionId",
	"--prompt-cache-key": "providerPromptCacheKey",
	"--session-dir": "sessionDir",
	/** Open the session carrying this id (a lowercase UUID), or start one under it instead of a minted id. */
	"--session-id": "sessionId",
	"--export": "export",
	/** Hidden: JSON argv array of the launcher wrapping omp, placed before omp in the OSC 7577 resume report. */
	"--resume-prefix": "resumePrefix",
	"--output-schema": "outputSchema",
} as const;

/** Repeatable string flags and the `Args` list field collecting their values. */
const LIST_FIELDS = {
	"--config": "config",
	/** Workspace directories beyond cwd for this session. */
	"--add-dir": "addDir",
	"--hook": "hooks",
	/** Skill file or directory loaded in addition to discovered skills; repeatable. */
	"--skill": "skillPaths",
	"--extension": "extensions",
	"-e": "extensions",
	"--trusted-extension": "trustedExtensions",
	"--plugin-dir": "pluginDirs",
} as const;

/** Value-less launch flags and the `Args` field each sets. */
const BOOLEAN_FIELDS = {
	"--help": "help",
	"-h": "help",
	"--version": "version",
	"-v": "version",
	"--allow-home": "allowHome",
	"--continue": "continue",
	"-c": "continue",
	"--from-claude": "fromClaude",
	"--from-codex": "fromCodex",
	"--from-agy": "fromAgy",
	"--no-session": "noSession",
	"--no-tools": "noTools",
	"--no-lsp": "noLsp",
	"--no-pty": "noPty",
	"--no-judge": "noJudge",
	"--no-spotlight": "noSpotlight",
	"--offline": "offline",
	"--hide-thinking": "hideThinking",
	"--advisor": "advisor",
	/** Print mode: wake the session with background-job results before exiting, even when `async.printWake` is off. */
	"--wait-async": "waitAsync",
	"--external-thinking": "externalThinking",
	"--prewalk": "prewalk",
	"--no-prewalk": "noPrewalk",
	"--plan-yolo": "planYolo",
	"--print": "print",
	"-p": "print",
	"--print-thoughts": "printThoughts",
	"--no-extensions": "noExtensions",
	"--no-skills": "noSkills",
	"--no-rules": "noRules",
	"--no-context-files": "noContextFiles",
	"--no-title": "noTitle",
	/** RPC modes only: run extensions without a UI; `rpc-ui` tool UI remains enabled. */
	"--no-ui": "noUi",
	"--auto-approve": "autoApprove",
	"--yolo": "autoApprove",
} as const;

type FieldsOf<T extends Record<string, string>, V> = { [K in T[keyof T]]?: V };

/** `Args` fields set directly by a table-driven flag. */
export type TableFlagFields = FieldsOf<typeof STRING_FIELDS, string> &
	FieldsOf<typeof LIST_FIELDS, string[]> &
	FieldsOf<typeof BOOLEAN_FIELDS, boolean>;

export const BOOLEAN_FLAGS: Readonly<Record<string, (typeof BOOLEAN_FIELDS)[keyof typeof BOOLEAN_FIELDS]>> =
	BOOLEAN_FIELDS;

/** One setter per flag of `table`, built by `make` from the flag's field. */
function settersFor<F>(table: Record<string, F>, make: (field: F) => StringSetter): Record<string, StringSetter> {
	const setters: Record<string, StringSetter> = {};
	for (const flag in table) setters[flag] = make(table[flag]);
	return setters;
}

/** Setter storing `parse(value)` in `field`. */
function assign<K extends keyof Args>(
	field: K,
	parse: (value: string, flag: string, deps: ParseDeps) => NonNullable<Args[K]>,
): StringSetter {
	return (result, value, flag, deps) => {
		result[field] = parse(value, flag, deps);
	};
}

/** Rethrow a settings parser's error as a usage error naming the flag. */
function withFlagError<T>(parse: (value: string) => T): (value: string, flag: string) => T {
	return (value, flag) => {
		try {
			return parse(value);
		} catch (error) {
			throw new CliUsageError(`${flag}: ${(error as Error).message}`);
		}
	};
}

const commaList = (value: string): string[] => value.split(",").map(s => s.trim());

/** Records an out-of-set value instead of throwing: a same-named extension flag may shadow the built-in. */
function recordInvalid(result: Args, flag: string, value: string, expected: readonly string[]): void {
	result.invalidFlagValues.push(
		`Invalid ${flag} value: ${JSON.stringify(value)}. Expected one of: ${expected.join(", ")}.`,
	);
}

function oneOf<K extends "mode" | "approvalMode" | "outputSchemaMode">(
	field: K,
	values: readonly NonNullable<Args[K]>[],
): StringSetter {
	return (result, value, flag) => {
		const match = values.find(candidate => candidate === value);
		if (match === undefined) recordInvalid(result, flag, value, values);
		else result[field] = match;
	};
}

const MODES: readonly Mode[] = ["text", "json", "rpc", "rpc-ui", "acp"];
// Mirrors `APPROVAL_MODES` in ../tools/approval, which reaches pi-utils at runtime.
const APPROVAL_MODES: readonly ApprovalMode[] = ["always-ask", "always-ask-cached", "write", "yolo"];

const OUTPUT_SCHEMA_MODES: readonly StructuredSubagentSchemaMode[] = ["strict", "permissive"];

const MAX_TIME_DURATION_RE = /^(\d+(?:\.\d+)?)([smh])$/;
const MAX_TIME_UNIT_SECONDS: Record<string, number> = { s: 1, m: 60, h: 3600 };

function parseMaxTimeSeconds(value: string): number {
	const trimmed = value.trim();
	const duration = MAX_TIME_DURATION_RE.exec(trimmed);
	const seconds = duration ? Number(duration[1]) * MAX_TIME_UNIT_SECONDS[duration[2]] : Number(trimmed);
	if (Number.isFinite(seconds) && seconds > 0) return seconds;
	throw new CliUsageError(
		`Invalid --max-time value: ${JSON.stringify(value)}. Expected a positive number of seconds or duration like "5s", "10m", "1h".`,
	);
}

function parseCostUsd(value: string, flag: string): number {
	const usd = Number(value.trim());
	if (Number.isFinite(usd) && usd > 0) return usd;
	throw new CliUsageError(
		`Invalid ${flag} value: ${JSON.stringify(value)}. Expected a positive USD amount, e.g. 0.50.`,
	);
}

const POSITIVE_INTEGER_RE = /^\d+$/;

function parseMaxToolCalls(value: string, flag: string): number {
	const trimmed = value.trim();
	const count = POSITIVE_INTEGER_RE.test(trimmed) ? Number(trimmed) : Number.NaN;
	if (Number.isSafeInteger(count) && count > 0) return count;
	throw new CliUsageError(
		`Invalid ${flag} value: ${JSON.stringify(value)}. Expected a positive integer tool-call count, e.g. 150.`,
	);
}

/** Setters for string-valued flags: a flag consumes a value iff it is here or in {@link OPTIONAL_FLAGS}. */
export const STRING_SETTERS: Record<string, StringSetter> = {
	...settersFor(STRING_FIELDS, field => assign(field, value => value)),
	...settersFor(LIST_FIELDS, field => (result, value) => {
		(result[field] ??= []).push(value);
	}),
	"--mode": oneOf("mode", MODES),
	"--goal": assign("goal", value => {
		if (!value.trim()) throw new CliUsageError("--goal requires a non-empty objective.");
		return value.trim();
	}),
	"--max-time": assign("maxTime", parseMaxTimeSeconds),
	"--warn-cost": assign("warnCost", parseCostUsd),
	"--max-cost": assign("maxCost", parseCostUsd),
	"--max-tool-calls": assign("maxToolCalls", parseMaxToolCalls),
	"--service-tier": assign("serviceTier", value => {
		if (isServiceTierOpenAISettingValue(value)) return value;
		throw new CliUsageError(
			`Invalid --service-tier value: ${JSON.stringify(value)}. Expected one of: ${SERVICE_TIER_OPENAI_VALUES.join(", ")}.`,
		);
	}),
	"--spinner-interval": assign("spinnerInterval", withFlagError(parseSpinnerInterval)),
	"--max-fps": assign("maxFps", withFlagError(parseMaxFps)),
	"--motion": assign("motion", withFlagError(parseMotionMode)),
	// `cli.ts` reads it before this parse (the first frame paints before the command loads);
	// validated here so a bad value fails the launch.
	"--prepaint": (result, value, flag) => {
		if (parsePrepaintMode(value) === undefined) recordInvalid(result, flag, value, PREPAINT_MODES);
	},

	"--models": assign("models", commaList),
	// Names are validated after session tool discovery, once extension/MCP tools are known.
	"--tools": assign("tools", (value, _flag, deps) => deps.normalizeToolNames(commaList(value).filter(Boolean))),
	"--thinking": (result, value, flag, deps) => {
		const thinking = deps.parseThinking(value);
		if (thinking === undefined) recordInvalid(result, flag, value, deps.thinkingEfforts);
		else result.thinking = thinking;
	},
	"--skills": assign("skills", commaList),
	"--only-mcp": assign("onlyMcp", value => commaList(value).filter(Boolean)),
	"--approval-mode": oneOf("approvalMode", APPROVAL_MODES),
	"--output-schema-mode": oneOf("outputSchemaMode", OUTPUT_SCHEMA_MODES),
};

const setResume: OptionalFlagConfig["set"] = (result, value) => {
	result.resume = value ?? true;
};
const RESUME_FLAG: OptionalFlagConfig = { set: setResume, rejectEmpty: true };

/** Optional-value flags. */
export const OPTIONAL_FLAGS: Record<string, OptionalFlagConfig> = {
	"--resume": RESUME_FLAG,
	"-r": RESUME_FLAG,
	"--session": RESUME_FLAG,
	// `--restore` selects its session as `--resume` does; a bare `--restore` keeps a session
	// `--session`/`--resume` already named, so flag order does not matter.
	"--restore": {
		set: (result, value) => {
			if (value !== undefined || typeof result.resume !== "string") setResume(result, value);
			result.restore = true;
		},
		rejectEmpty: true,
	},
};

/** A session arg naming a file rather than an id. */
export function isSessionPathArg(arg: string): boolean {
	return arg.includes("/") || arg.includes("\\") || arg.endsWith(".jsonl");
}

/** Whether an optional-value flag consumes `next`. */
export function optionalFlagTakes(config: OptionalFlagConfig, next: string | undefined): boolean {
	return next !== undefined && !next.startsWith("-") && !(config.rejectEmpty === true && next.length === 0);
}

export const STRING_VALUE_FLAGS: ReadonlySet<string> = new Set(Object.keys(STRING_SETTERS));

export const OPTIONAL_VALUE_FLAGS: ReadonlySet<string> = new Set(Object.keys(OPTIONAL_FLAGS));

/**
 * Long-form value-less flags: the bootstrap tells them (`omp --print --profile work`) from unknown
 * long options that may be extension string flags consuming the next token.
 */
export const VALUELESS_FLAGS: ReadonlySet<string> = new Set(
	Object.keys(BOOLEAN_FLAGS).filter(flag => flag.startsWith("--")),
);

/**
 * Built-in string flags common boolean extensions shadow: they take a value-like successor
 * (`--plan opus`), but a flag-looking one stays a flag (`--plan --profile work`).
 */
export const EXTENSION_SHADOWABLE_STRING_FLAGS: ReadonlySet<string> = new Set(["--plan"]);

/** Marker the profile bootstrap leaves where stripping `--profile`/`--alias` would join argv tokens. */
export const PROFILE_BOOTSTRAP_BOUNDARY_ARG = "--omp-profile-boundary";

/** Whether a bare long option (`--xxx`, no `=`) is unknown, so possibly an extension string flag. */
export function isUnknownLongValueCandidate(arg: string): boolean {
	return (
		arg.startsWith("--") &&
		!arg.includes("=") &&
		!STRING_VALUE_FLAGS.has(arg) &&
		!OPTIONAL_VALUE_FLAGS.has(arg) &&
		!VALUELESS_FLAGS.has(arg)
	);
}

/** Whether option `flag` consumes the next argv token as `parseArgs` does (`omp --model acp`). */
export function flagConsumesValue(flag: string, next: string | undefined): boolean {
	if (next === undefined || (flag.startsWith("--") && flag.includes("="))) return false;
	const valueLike = !next.startsWith("-");
	// Checked before STRING_VALUE_FLAGS, which also contains them.
	if (EXTENSION_SHADOWABLE_STRING_FLAGS.has(flag)) return valueLike;
	// Known string flags consume any successor (`--system-prompt --foo` ⇒ the prompt is `--foo`).
	if (STRING_VALUE_FLAGS.has(flag)) return true;
	if (OPTIONAL_VALUE_FLAGS.has(flag)) return optionalFlagTakes(OPTIONAL_FLAGS[flag], next);
	return valueLike && isUnknownLongValueCandidate(flag);
}

/** One-shot selectors a relaunch drops besides the {@link OPTIONAL_FLAGS} (all session selectors). */
const ONE_SHOT_LAUNCH_FLAGS: Readonly<Record<string, true>> = {
	"--continue": true,
	"-c": true,
	"--fork": true,
	"--from-claude": true,
	"--from-codex": true,
	"--from-agy": true,
	"--goal": true,
	// The relaunch reopens its session with `--restore`, which `--session-id` cannot accompany.
	"--session-id": true,
};

/**
 * Rewrite the launch argv for a relaunch of this session (`/restart`, `/fork pane|window`): keeps
 * configuration flags, drops one-shot selectors, flags in `drop` (re-supplied by the caller), and
 * positionals (already in the transcript); the caller adds the `--restore` that reopens the session.
 * When `droppedValues` is supplied, records the last value supplied to each dropped `drop` flag.
 */
export function restartArgv(
	argv: string[],
	drop?: Readonly<Record<string, true>>,
	droppedValues?: Map<string, string>,
): string[] {
	const kept: string[] = [];
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--") break; // end-of-options: the rest is literal prompt text
		if (!arg.startsWith("-")) continue; // positional: prompt message, @file, or subcommand
		const consumesNext = flagConsumesValue(arg, argv[i + 1]);
		const eqIdx = arg.startsWith("--") ? arg.indexOf("=") : -1;
		const flag = eqIdx === -1 ? arg : arg.slice(0, eqIdx);
		const isCallerDrop = drop !== undefined && Object.hasOwn(drop, flag);
		if (Object.hasOwn(OPTIONAL_FLAGS, flag) || Object.hasOwn(ONE_SHOT_LAUNCH_FLAGS, flag) || isCallerDrop) {
			const value = eqIdx !== -1 ? arg.slice(eqIdx + 1) : consumesNext ? argv[++i] : undefined;
			if (isCallerDrop && droppedValues !== undefined && value !== undefined) {
				droppedValues.set(flag, value);
			}
			continue;
		}
		kept.push(arg);
		if (consumesNext) kept.push(argv[++i]);
	}
	return kept;
}
