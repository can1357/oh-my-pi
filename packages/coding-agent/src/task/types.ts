import type { AgentSource } from "./task-details";
export { TASK_SUBAGENT_PROGRESS_CHANNEL, TASK_SUBAGENT_LIFECYCLE_CHANNEL } from "./session-observer-registry";
export type { SubagentProgressPayload, SubagentLifecyclePayload, SubagentRunEnd } from "./session-observer-registry";
import { type BaseType, type FluentType, type } from "@oh-my-pi/omptype";
import { $env, isRecord } from "@oh-my-pi/pi-utils";

import type { ServiceTierInheritSettingValue } from "../config/service-tier";
import type { AgentSessionEvent } from "../session/agent-session";
import type { ConfiguredThinkingLevel } from "../utils/render-utils";

const parseNumber = (value: string | undefined, defaultValue: number): number => {
	if (value) {
		try {
			const number = Number.parseInt(value, 10);
			if (!Number.isNaN(number) && number > 0) {
				return number;
			}
		} catch {}
	}
	return defaultValue;
};

/** Maximum output bytes per agent */
export const MAX_OUTPUT_BYTES = parseNumber($env.PI_TASK_MAX_OUTPUT_BYTES, 500_000);

/** Maximum output lines per agent */
export const MAX_OUTPUT_LINES = parseNumber($env.PI_TASK_MAX_OUTPUT_LINES, 5000);

/** EventBus channel for raw subagent events */
export const TASK_SUBAGENT_EVENT_CHANNEL = "task:subagent:event";

/** Payload emitted on TASK_SUBAGENT_EVENT_CHANNEL */
export interface SubagentEventPayload {
	id: string;
	event: AgentSessionEvent;
}

// Keep this explicit: ArkType serializes `unknown` as a boolean subschema, which llama.cpp grammars reject.
const outputSchemaInputSchema = type("object | boolean | string | null");
// Coarse per-spawn thinking effort; must stay in sync with TASK_EFFORTS in ../thinking.
const effortRule = '"lo" | "med" | "hi"' as const;

/**
 * Keep a batch item's `model` key through undeclared-key deletion: argument
 * validation re-attaches only root keys, so without this an undeclared
 * `tasks[].model` (per-call model disabled) is deleted before execute()
 * instead of reaching the preflight refusal, leaving the child on its own
 * model while the caller believes it pinned another. Other stale item keys are
 * still deleted, and the wire schema is unchanged.
 */
function keepItemModelKey<T, I>(item: FluentType<T, I>): FluentType<unknown, I> {
	return item.onUndeclaredKey("ignore").pipe((input: unknown): unknown => {
		const out: unknown = item(input);
		if (out instanceof type.errors || !isRecord(out) || !isRecord(input)) return out;
		if (Object.hasOwn(input, "model") && !Object.hasOwn(out, "model")) out.model = input.model;
		return out;
	});
}

export const taskItemSchema = type({
	"name?": "string",
	agent: "string = 'task'",
	task: "string",
	solutionSpace: "string",
	"outputSchema?": outputSchemaInputSchema,
	"schemaMode?": '"permissive" | "strict"',
	"tools?": "string[]",
	"+": "delete",
});
const taskItemSchemaIsolated = type({
	"name?": "string",
	agent: "string = 'task'",
	task: "string",
	solutionSpace: "string",
	"outputSchema?": outputSchemaInputSchema,
	"schemaMode?": '"permissive" | "strict"',
	"tools?": "string[]",
	"isolated?": "boolean",
	"+": "delete",
});

export const taskSchema = type({
	"name?": "string",
	agent: "string = 'task'",
	task: "string",
	solutionSpace: "string",
	"outputSchema?": outputSchemaInputSchema,
	"schemaMode?": '"permissive" | "strict"',
	"tools?": "string[]",
	"isolated?": "boolean",
	"+": "delete",
});
const taskSchemaNoIsolation = type({
	"name?": "string",
	agent: "string = 'task'",
	task: "string",
	solutionSpace: "string",
	"outputSchema?": outputSchemaInputSchema,
	"schemaMode?": '"permissive" | "strict"',
	"tools?": "string[]",
	"+": "delete",
});
function guardBatchAgent(schema: BaseType): BaseType {
	// Inspect the input before undeclared-key deletion can erase the requested agent.
	return schema.in
		.narrow((params, ctx) => {
			if (params !== null && typeof params === "object" && Object.hasOwn(params, "agent")) {
				return ctx.reject("a batch with `agent` specified in `tasks[].agent`, not at the top level");
			}
			return true;
		})
		.pipe(schema);
}

const taskSchemaBatch = guardBatchAgent(
	type.raw({
		context: "string",
		tasks: keepItemModelKey(taskItemSchemaIsolated).array(),
		"+": "delete",
	}),
);
const taskSchemaBatchNoIsolation = guardBatchAgent(
	type.raw({
		context: "string",
		tasks: keepItemModelKey(taskItemSchema).array(),
		"+": "delete",
	}),
);
const ALL_TASK_SCHEMAS = [taskSchema, taskSchemaNoIsolation, taskSchemaBatch, taskSchemaBatchNoIsolation] as const;

type DynamicTaskSchema = (typeof ALL_TASK_SCHEMAS)[number];
export type TaskSchema = typeof taskSchema;
/** Active task tool parameter schema for the current isolation / batch flags */
export type TaskToolSchemaInstance = DynamicTaskSchema | BaseType;

const TASK_AGENT_NAME_PATTERN = /^[A-Za-z0-9_-]+$/;
const taskSchemaCache = new Map<string, BaseType>();

function taskAgentSchemaRule(defaultAgent: string): string {
	const trimmed = defaultAgent.trim();
	if (TASK_AGENT_NAME_PATTERN.test(trimmed)) {
		return `string = '${trimmed}'`;
	}
	return "string";
}

function createTaskSchema(options: {
	isolationEnabled: boolean;
	batchEnabled: boolean;
	defaultAgent: string;
	effortEnabled: boolean;
	evalToolsEnabled: boolean;
	structured: boolean;
	steps: boolean;
	perCallModel: boolean;
}): BaseType {
	const agent = taskAgentSchemaRule(options.defaultAgent);
	const taskFields = options.steps ? { steps: "string[]" } : { task: "string" };
	const effortField = options.effortEnabled ? { "effort?": effortRule } : {};
	const schemaFields = options.structured
		? { "outputSchema?": outputSchemaInputSchema, "schemaMode?": '"permissive" | "strict"' }
		: {};
	const toolsField = options.evalToolsEnabled ? { "tools?": "string[]" } : {};
	// `model` is declared only when the caller may send it: a per-call selector
	// while `task.perCallModel` allows task calls. An
	// undeclared `model` still reaches preflight (root keys survive lenient
	// validation; batch items keep it via keepItemModelKey) and is refused there.
	const gatedFields = options.perCallModel ? { "model?": "string" } : {};
	if (options.batchEnabled) {
		if (options.isolationEnabled) {
			const item = type.raw({
				"name?": "string",
				agent,
				...taskFields,
				solutionSpace: "string",
				...effortField,
				...schemaFields,
				...toolsField,
				...gatedFields,
				"isolated?": "boolean",
				"+": "delete",
			});
			return guardBatchAgent(
				type.raw({
					context: "string",
					tasks: keepItemModelKey(item).array(),
					"+": "delete",
				}),
			);
		}
		const item = type.raw({
			"name?": "string",
			agent,
			...taskFields,
			solutionSpace: "string",
			...effortField,
			...schemaFields,
			...toolsField,
			...gatedFields,
			"+": "delete",
		});
		return guardBatchAgent(
			type.raw({
				context: "string",
				tasks: keepItemModelKey(item).array(),
				"+": "delete",
			}),
		);
	}
	if (options.isolationEnabled) {
		return type.raw({
			"name?": "string",
			agent,
			...taskFields,
			solutionSpace: "string",
			...effortField,
			...schemaFields,
			...toolsField,
			...gatedFields,
			"isolated?": "boolean",
			"+": "delete",
		});
	}
	return type.raw({
		"name?": "string",
		agent,
		...taskFields,
		solutionSpace: "string",
		...effortField,
		...schemaFields,
		...toolsField,
		...gatedFields,
		"+": "delete",
	});
}

/** Build the task wire schema for the current settings and spawn policy. */
export function getTaskSchema(options: {
	isolationEnabled: boolean;
	batchEnabled: boolean;
	effortEnabled?: boolean;
	/** Advertise the `tools` field for eval-defined tools (`eval.tools.enabled`, default on). */
	evalToolsEnabled?: boolean;
	/** Advertise `outputSchema`/`schemaMode` (`task.structured`); default on. */
	structured?: boolean;
	/** Advertise `steps` instead of `task` (`task.steps`); default off. */
	steps?: boolean;
	defaultAgent?: string;
	/** Advertise the per-call `model` field (`task.perCallModel` allows task calls); default off. */
	perCallModel?: boolean;
}): TaskToolSchemaInstance {
	const defaultAgent = options.defaultAgent ?? "task";
	const effortEnabled = options.effortEnabled ?? false;
	const evalToolsEnabled = options.evalToolsEnabled ?? true;
	const structured = options.structured ?? true;
	const steps = options.steps ?? false;
	const perCallModel = options.perCallModel ?? false;
	if (defaultAgent === "task" && !effortEnabled && evalToolsEnabled && structured && !steps && !perCallModel) {
		if (options.batchEnabled) return options.isolationEnabled ? taskSchemaBatch : taskSchemaBatchNoIsolation;
		return options.isolationEnabled ? taskSchema : taskSchemaNoIsolation;
	}
	const key = `${options.isolationEnabled ? "iso" : "flat"}:${options.batchEnabled ? "batch" : "single"}:${effortEnabled ? "effort" : "default"}:${evalToolsEnabled ? "tools" : "notools"}:${structured ? "structured" : "prose"}:${steps ? "steps" : "task"}:${perCallModel ? "model" : "nomodel"}:${defaultAgent}`;
	const cached = taskSchemaCache.get(key);
	if (cached) return cached;
	const schema = createTaskSchema({
		...options,
		steps,
		effortEnabled,
		evalToolsEnabled,
		structured,
		defaultAgent,
		perCallModel,
	});
	taskSchemaCache.set(key, schema);
	return schema;
}

/**
 * Whether an agent at `taskDepth` may still spawn children — i.e. it currently
 * holds the `task` tool. Mirrors the task-tool availability gate;
 * `maxRecursionDepth < 0` disables the cap entirely.
 */
export function canSpawnAtDepth(maxRecursionDepth: number, taskDepth: number): boolean {
	return maxRecursionDepth < 0 || taskDepth < maxRecursionDepth;
}

/** A code review finding reported by the reviewer agent */
export interface ReviewFinding {
	title: string;
	body: string;
	priority: number;
	confidence: number;
	file_path: string;
	line_start: number;
	line_end: number;
}

/** Review summary submitted by the reviewer agent */
export interface ReviewSummary {
	overall_correctness: "correct" | "incorrect";
	explanation: string;
	confidence: number;
}

/** Structured review data extracted from reviewer agent */
export interface ReviewData {
	findings: ReviewFinding[];
	summary?: ReviewSummary;
}

/**
 * Persisted persona-selection stamp, as returned by `SessionManager.getLastAgentName()`.
 * - `string` — a named persona is active
 * - `null` — an explicit persona clear was recorded (null sentinel)
 * - `undefined` — no persona entry found (session has never selected one)
 */
export type PersonaStamp = string | null | undefined;

/**
 * How `AgentSession#applyAgentPersona` should apply a persona:
 * - `"cycle"` — user-initiated Tab cycle / explicit `--agent` startup: apply model,
 *   apply frontmatter thinking level (unless a model selector already set one explicitly),
 *   and record the change for resume.
 * - `"fresh"` — `/new` session: always resolves to the default persona. If that
 *   differs from the persona active a moment ago, apply its model/thinking level
 *   (the outgoing persona's model shouldn't stick to the new identity). If it's
 *   the same persona, leave the current model alone (preserves a manual override).
 * - `"restore"` — silent restoration (switchSession, branch navigation): no model change,
 *   no thinking-level change, no history recording.
 */
export type PersonaApplyMode = "cycle" | "fresh" | "restore";
/** Agent definition (bundled or discovered) */
export interface AgentDefinition {
	name: string;
	description: string;
	systemPrompt: string;
	tools?: string[];
	spawns?: string[] | "*";
	/**
	 * MCP servers (names as configured) whose tools, instructions and resources spawned sessions see,
	 * narrowed by the spawner's own. Absent = every server the spawner sees; empty = none.
	 */
	mcp?: string[];
	model?: string[];
	thinkingLevel?: ConfiguredThinkingLevel;
	/** Service tier the user tagged on a model mention (`^model:fast`); outranks `task.agentServiceTierOverrides`. */
	serviceTier?: ServiceTierInheritSettingValue;
	output?: unknown;
	blocking?: boolean;
	/** `true` = task spawns keep this agent's `output` schema, and with it the `yield` tool, even when `task.structured` is off. */
	structured?: boolean;
	autoloadSkills?: string[];
	/**
	 * Allowlist of parent skills this agent's subagents receive: exact names or `Bun.Glob` patterns, matched like
	 * `skills.includeSkills`. Absent = every parent skill; empty = none. `autoloadSkills` load regardless, unlisted.
	 */
	skills?: string[];
	/** When `false`, the agent's `read` tool returns verbatim file content instead of structural summaries. */
	readSummarize?: boolean;
	/** Rotation category: `"primary"` agents appear in Tab rotation; `"subagent"` agents are never rotated. Omitted ≡ `"subagent"`. */
	mode?: "primary" | "subagent";
	/** Tab-cycle position. Lower = earlier. Agents without order sort alphabetically after all ordered agents. */
	order?: number;
	/** When `false`, spawned sessions get no memory recall, memory tools, or autolearn, so they neither read nor write the memory bank. */
	memory?: boolean;
	/** Prewalk hand-off for the spawned session: `true` = switch to the default prewalk target at the first edit/write, string = custom target model pattern. */
	prewalk?: boolean | string;
	/** Advisor for spawned sessions of this agent: `true` = advise with the default advisor-role model, string = advise with that model pattern (optional `:level` suffix). Absent/`false` = no advisor. */
	advisor?: boolean | string;
	source: AgentSource;
	filePath?: string;
}
