import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { errorMessage, prompt } from "@oh-my-pi/pi-utils";
import { sanitizeSkillName, writeManagedSkill } from "../autolearn/managed-skills";
import { cfgAutolearnEnabled } from "../autolearn/settings";
import { isNameClaimedByAuthoredSkill } from "../extensibility/skills";
import { isGlobalMemoryScopeAvailable } from "../memory-backend/global-scope";
import { localBackend } from "../memory-backend/local-backend";
import { cfgMemoryBackend } from "../memory-backend/settings";
import learnDescription from "../prompts/tools/learn.md" with { type: "text" };
import type { ToolSession } from ".";
import {
	hasRecallBackend,
	rememberToolFact,
	requireCognee,
	requireHindsight,
	requireMnemopi,
} from "./memory-tool-support";

const lessonFields = {
	memory: type("string").describe("the durable, self-contained lesson to remember (what, when, why)"),
	"context?": type("string").describe("optional source context for the lesson"),
};

const skillField = {
	"skill?": type({
		action: "'create' | 'update'",
		name: type("string").describe("kebab-case skill name"),
		description: type("string").describe("one-line description of when to use the skill"),
		body: type("string").describe("the SKILL.md body in markdown (no frontmatter)"),
	}).describe("also create or enhance a managed skill in the same call"),
};

const learnSchemaBase = type({ ...lessonFields, ...skillField });

/** Offered only where every project recalls a global item; see {@link isGlobalMemoryScopeAvailable}. */
const learnSchemaWithScope = type({
	...lessonFields,
	"scope?": type("'project' | 'global'").describe(
		"storage scope; defaults to project, global is for durable cross-project knowledge",
	),
	...skillField,
});

type LearnSchema = typeof learnSchemaBase | typeof learnSchemaWithScope;

export type LearnParams = typeof learnSchemaWithScope.infer;

function textResult(text: string, details: Record<string, unknown>, isError?: true): AgentToolResult {
	return { content: [{ type: "text", text }], ...(isError && { isError }), details };
}

function isClaimedSkillName(name: string): boolean {
	let safeName: string;
	try {
		safeName = sanitizeSkillName(name);
	} catch {
		return false;
	}
	return isNameClaimedByAuthoredSkill(safeName);
}

/**
 * The `skill` payload a call actually requests, or `undefined` for a lesson-only call.
 *
 * Strict tool schemas make `skill` required-nullable, and some models spell "absent" as an
 * object of blank strings rather than `null`; any non-blank field still goes to skill validation.
 */
function requestedSkill(skill: LearnParams["skill"]): LearnParams["skill"] {
	// `approval` sees unvalidated args, so only a string counts as blank.
	const blank = (value: unknown) => typeof value === "string" && value.trim() === "";
	return skill && !(blank(skill.name) && blank(skill.description) && blank(skill.body)) ? skill : undefined;
}

/**
 * Persists a lesson to long-term memory and, given a `skill` payload, mints/enhances a managed skill.
 * Gated behind `autolearn.enabled` plus a `hindsight`, `cognee`, `mnemopi`, or `local` memory backend.
 */
export class LearnTool implements AgentTool<LearnSchema> {
	readonly name = "learn";
	/** A global lesson reaches every project's recall, so it needs the same approval as a file write. */
	readonly approval = (args: unknown) => {
		const params = args as Partial<LearnParams>;
		return requestedSkill(params.skill) ||
			params.scope === "global" ||
			cfgMemoryBackend.get(this.session.settings) === "local"
			? "write"
			: "read";
	};
	readonly label = "Learn";
	get description(): string {
		return prompt.render(learnDescription, { globalScope: isGlobalMemoryScopeAvailable(this.session) });
	}
	get parameters(): LearnSchema {
		return isGlobalMemoryScopeAvailable(this.session) ? learnSchemaWithScope : learnSchemaBase;
	}
	readonly strict = true;
	readonly loadMode = "essential" as const;
	readonly summary = "Capture a reusable lesson to memory (and optionally a managed skill)";

	constructor(private readonly session: ToolSession) {}

	static createIf(session: ToolSession): LearnTool | null {
		if (!cfgAutolearnEnabled.get(session.settings)) return null;
		const stores = cfgMemoryBackend.get(session.settings) === "local" || hasRecallBackend(session);
		return stores ? new LearnTool(session) : null;
	}

	async execute(toolCallId: string, params: LearnParams, signal?: AbortSignal): Promise<AgentToolResult> {
		const memoryMessage = await this.#storeLesson(toolCallId, params, signal);
		const skill = requestedSkill(params.skill);
		if (!skill) return textResult(`${memoryMessage}.`, { skill: null });

		// A managed skill resolves below an authored one of the same name, so minting it would never surface.
		if (skill.action === "create" && isClaimedSkillName(skill.name)) {
			return textResult(
				`${memoryMessage}. Did not create managed skill "${skill.name}": an authored skill of that name already exists, and managed skills cannot override authored ones. Choose a different name.`,
				{ skill: null, shadowed: true },
				true,
			);
		}
		try {
			await writeManagedSkill({
				...skill,
				origin: { generator: "learn", sessionId: this.session.getSessionId?.(), project: this.session.cwd },
			});
		} catch (err) {
			throw new Error(`${memoryMessage}, but the managed skill could not be written: ${errorMessage(err)}`);
		}
		const verb = skill.action === "create" ? "Created" : "Updated";
		try {
			await this.session.refreshSkills?.();
		} catch (err) {
			throw new Error(
				`${memoryMessage}. ${verb} managed skill "${skill.name}", but refreshing session skills failed: ${errorMessage(err)}`,
			);
		}
		return textResult(`${memoryMessage}. ${verb} managed skill "${skill.name}".`, {
			skill: skill.name,
			action: skill.action,
		});
	}

	/** Stores (or queues) the lesson and returns how; throws when nothing was stored, so no skill is written. */
	async #storeLesson(toolCallId: string, params: LearnParams, signal?: AbortSignal): Promise<string> {
		const backend = cfgMemoryBackend.get(this.session.settings);
		if (params.scope === "global" && backend !== "mnemopi" && backend !== "hindsight" && backend !== "cognee") {
			throw new Error(`Global memory scope is not available with the ${backend} memory backend.`);
		}
		if (backend === "mnemopi") {
			const state = requireMnemopi(this.session);
			// Resolved before writing, so an unsupported scoping mode is not reported as a storage failure.
			const target = params.scope === "global" ? state.getGlobalRetainTarget() : undefined;
			try {
				await rememberToolFact(
					state,
					params.memory,
					{ tool: "learn", importance: 0.8, context: params.context },
					target,
				);
			} catch (error) {
				throw new Error(`Mnemopi did not store the lesson: ${errorMessage(error)}`, { cause: error });
			}
			return "Lesson stored";
		}
		if (backend === "local") {
			const result = await localBackend.save?.(
				{ agentDir: this.session.settings.getAgentDir(), cwd: this.session.cwd },
				{ content: params.memory, context: params.context, source: "coding-agent-learn", importance: 0.8 },
			);
			if (!result || result.stored === 0) throw new Error("Lesson was empty after sanitization; nothing stored.");
			return "Lesson stored";
		}
		if (backend === "cognee") {
			const state = requireCognee(this.session);
			if (params.scope === "global") state.assertGlobalRetainAvailable();
			try {
				await state.retain(
					[{ content: params.memory, context: params.context, scope: params.scope }],
					"learn",
					signal,
				);
			} catch (error) {
				throw new Error(`Cognee did not store the lesson: ${errorMessage(error)}`, { cause: error });
			}
			return "Lesson queued for retention";
		}
		const state = requireHindsight(this.session);
		// Throws before queueing when global scope has no destination or the outbox cannot persist the lesson.
		await state.enqueueRetain(toolCallId, [{ content: params.memory, context: params.context, scope: params.scope }]);
		return "Lesson queued for retention";
	}
}
