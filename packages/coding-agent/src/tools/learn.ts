import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { errorMessage, prompt } from "@oh-my-pi/pi-utils";
import { sanitizeSkillName, writeManagedSkill } from "../autolearn/managed-skills";
import { cfgAutolearnEnabled, cfgAutolearnSimilarSkillThreshold } from "../autolearn/settings";
import { findSimilarManagedSkills, renderSimilarSkillsHeld } from "../autolearn/similar-skills";
import { isNameClaimedByAuthoredSkill } from "../extensibility/skills";
import { isGlobalMemoryScopeAvailable } from "../memory-backend/global-scope";
import { localBackend } from "../memory-backend/local-backend";
import { cfgMemoryBackend } from "../memory-backend/settings";
import learnDescription from "../prompts/tools/learn.md" with { type: "text" };
import type { ToolSession } from ".";
import { hasRecallBackend, rememberToolFact, requireHindsight, requireMnemopi } from "./memory-tool-support";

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
		"distinct?": type("boolean").describe(
			"create only: true after a create listed similar skills and none covers this procedure",
		),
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

function validSkillName(name: string): string | undefined {
	try {
		return sanitizeSkillName(name);
	} catch {
		return undefined;
	}
}

/**
 * Persists a lesson to long-term memory and, given a `skill` payload, mints/enhances a managed skill.
 * Gated behind `autolearn.enabled` plus a `hindsight`, `mnemopi`, or `local` memory backend.
 */
export class LearnTool implements AgentTool<LearnSchema> {
	readonly name = "learn";
	/** A global lesson reaches every project's recall, so it needs the same approval as a file write. */
	readonly approval = (args: unknown) => {
		const params = args as Partial<LearnParams>;
		return params.skill || params.scope === "global" || cfgMemoryBackend.get(this.session.settings) === "local"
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

	/** Lesson of the last call whose skill was held back; repeating it to retry the skill must not store it again. */
	#heldLesson: string | undefined;

	constructor(private readonly session: ToolSession) {}

	static createIf(session: ToolSession): LearnTool | null {
		if (!cfgAutolearnEnabled.get(session.settings)) return null;
		const stores = cfgMemoryBackend.get(session.settings) === "local" || hasRecallBackend(session);
		return stores ? new LearnTool(session) : null;
	}

	async execute(toolCallId: string, params: LearnParams): Promise<AgentToolResult> {
		const key = JSON.stringify([params.memory, params.context ?? null, params.scope ?? null]);
		const repeated = this.#heldLesson === key;
		this.#heldLesson = undefined;
		const memoryMessage = repeated ? "Lesson already stored" : await this.#storeLesson(toolCallId, params);
		const skill = params.skill;
		if (!skill) return textResult(`${memoryMessage}.`, { skill: null });

		// Invalid names skip both checks so writeManagedSkill reports the real error.
		const safeName = validSkillName(skill.name);
		// A managed skill resolves below an authored one of the same name, so minting it would never surface.
		if (skill.action === "create" && safeName !== undefined && isNameClaimedByAuthoredSkill(safeName)) {
			this.#heldLesson = key;
			return textResult(
				`${memoryMessage}. Did not create managed skill "${skill.name}": an authored skill of that name already exists, and managed skills cannot override authored ones. Choose a different name.`,
				{ skill: null, shadowed: true },
				true,
			);
		}
		const { distinct, ...write } = skill;
		if (write.action === "create" && distinct !== true && safeName !== undefined) {
			const similar = await findSimilarManagedSkills(
				safeName,
				write.description,
				cfgAutolearnSimilarSkillThreshold.get(this.session.settings),
			);
			if (similar.length > 0) {
				this.#heldLesson = key;
				return textResult(
					renderSimilarSkillsHeld(write.name, similar, memoryMessage),
					{ skill: null, similar: similar.map(entry => entry.name) },
					true,
				);
			}
		}
		try {
			await writeManagedSkill({
				...write,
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
	async #storeLesson(toolCallId: string, params: LearnParams): Promise<string> {
		const backend = cfgMemoryBackend.get(this.session.settings);
		if (params.scope === "global" && backend !== "mnemopi" && backend !== "hindsight") {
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
		const state = requireHindsight(this.session);
		// Throws before queueing when global scope has no destination or the outbox cannot persist the lesson.
		await state.enqueueRetain(toolCallId, [{ content: params.memory, context: params.context, scope: params.scope }]);
		return "Lesson queued for retention";
	}
}
