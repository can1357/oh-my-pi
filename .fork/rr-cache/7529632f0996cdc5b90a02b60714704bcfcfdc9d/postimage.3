import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { errorMessage, prompt } from "@oh-my-pi/pi-utils";
import { sanitizeSkillName, writeManagedSkill } from "../autolearn/managed-skills";
import { cfgAutolearnEnabled } from "../autolearn/settings";
import { isNameClaimedByAuthoredSkill } from "../extensibility/skills";
import { archiveBackend } from "../memory-backend/archive/backend";
import { isGlobalMemoryScopeAvailable } from "../memory-backend/global-scope";
import { localBackend } from "../memory-backend/local-backend";
import { cfgMemoryBackend } from "../memory-backend/settings";
import learnDescription from "../prompts/tools/learn.md" with { type: "text" };
import type { ToolSession } from ".";
import { hasRecallBackend, requireHindsight, requireMnemopi } from "./memory-tool-support";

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
 * Persists a lesson to long-term memory and, given a `skill` payload, mints/enhances a managed skill.
 * Gated behind `autolearn.enabled` plus a `hindsight`, `mnemopi`, `local`, or `archive` memory backend.
 */
export class LearnTool implements AgentTool<LearnSchema> {
	readonly name = "autolearn_learn";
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

	constructor(private readonly session: ToolSession) {}

	static createIf(session: ToolSession): LearnTool | null {
		if (!cfgAutolearnEnabled.get(session.settings)) return null;
		const backend = cfgMemoryBackend.get(session.settings);
		const stores = backend === "local" || backend === "archive" || hasRecallBackend(session);
		return stores ? new LearnTool(session) : null;
	}

	async execute(toolCallId: string, params: LearnParams): Promise<AgentToolResult> {
		const memoryMessage = await this.#storeLesson(toolCallId, params);
		const skill = params.skill;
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
	async #storeLesson(toolCallId: string, params: LearnParams): Promise<string> {
		const backend = cfgMemoryBackend.get(this.session.settings);
		if (params.scope === "global" && backend !== "mnemopi" && backend !== "hindsight" && backend !== "archive") {
			throw new Error(`Global memory scope is not available with the ${backend} memory backend.`);
		}
		if (backend === "mnemopi") {
			const state = requireMnemopi(this.session);
			// Resolved before writing, so an unsupported scoping mode is not reported as a storage failure.
			const target = params.scope === "global" ? state.getGlobalRetainTarget() : undefined;
			try {
				state.rememberScoped(
					params.memory,
					{
						source: "coding-agent-learn",
						importance: 0.8,
						metadata: {
							session_id: state.sessionId,
							cwd: state.session.sessionManager.getCwd(),
							context: params.context ?? null,
							tool: "autolearn_learn",
						},
						scope: "bank",
						extract: true,
						extractEntities: true,
						veracity: "tool",
						memoryType: "fact",
					},
					target,
				);
			} catch (error) {
				throw new Error(`Mnemopi did not store the lesson: ${errorMessage(error)}`, { cause: error });
			}
			return "Lesson stored";
		}
		if (backend === "archive") {
			let result: Awaited<ReturnType<NonNullable<typeof archiveBackend.save>>> | undefined;
			try {
				result = await archiveBackend.save?.(
					{ agentDir: this.session.settings.getAgentDir(), cwd: this.session.cwd },
					{
						content: params.memory,
						context: params.context,
						scope: params.scope,
						source: "coding-agent-learn",
						importance: 0.8,
					},
				);
			} catch (error) {
				throw new Error(`Archive did not store the lesson: ${errorMessage(error)}`, { cause: error });
			}
			if (!result || result.stored === 0) {
				throw new Error("Lesson was empty after sanitization; nothing stored.");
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
