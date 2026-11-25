import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { getAgentDir } from "@oh-my-pi/pi-utils";
import { deleteManagedSkill, sanitizeSkillName, writeManagedSkill } from "../autolearn/managed-skills";
import { cfgAutolearnEnabled } from "../autolearn/settings";
import { assertVisibleSkillIsAddressable, isNameClaimedByAuthoredSkill } from "../extensibility/skills";
import manageSkillDescription from "../prompts/tools/manage-skill.md" with { type: "text" };
import type { ToolSession } from ".";

const manageSkillSchema = type({
	action: "'create' | 'update' | 'delete'",
	name: type("string").describe("kebab-case skill name"),
	"scope?": type("'project' | 'global'").describe(
		"where the skill lives: global (every session) or project (only this repository); omitted: create → global, update/delete → the visible copy",
	),
	"description?": type("string").describe(
		"one-line description of when to use the skill (required for create/update)",
	),
	"body?": type("string").describe("the SKILL.md body in markdown, no frontmatter (required for create/update)"),
}).narrow(
	(p, ctx) =>
		p.action === "delete" ||
		(p.description !== undefined && p.body !== undefined) ||
		// A narrow, not a discriminated union: strict mode and Anthropic tool schemas need a single root object.
		ctx.mustBe('used with both "description" and "body" for "create" and "update"'),
);

export type ManageSkillParams = typeof manageSkillSchema.infer;

/** Direct create/update/delete of isolated managed skills, gated behind `autolearn.enabled`. */
export class ManageSkillTool implements AgentTool<typeof manageSkillSchema> {
	readonly name = "manage_skill";
	readonly approval = "write" as const;
	readonly label = "Manage Skill";
	readonly description = manageSkillDescription;
	readonly parameters = manageSkillSchema;
	readonly strict = true;
	readonly loadMode = "essential" as const;
	readonly summary = "Create, update, or delete an isolated managed skill";

	constructor(private readonly session: ToolSession) {}

	static createIf(session: ToolSession): ManageSkillTool | null {
		if (!cfgAutolearnEnabled.get(session.settings)) return null;
		return new ManageSkillTool(session);
	}

	async execute(_id: string, params: ManageSkillParams): Promise<AgentToolResult> {
		const location = { scope: params.scope, cwd: this.session.cwd };
		if (!params.scope && params.action !== "create") assertVisibleSkillIsAddressable(sanitizeSkillName(params.name));
		if (params.action === "delete") {
			const scope = await deleteManagedSkill(params.name, location);
			await this.session.refreshSkills?.();
			return {
				content: [{ type: "text", text: `Deleted ${scope} managed skill "${params.name}".` }],
				details: { action: "delete", name: params.name, scope },
			};
		}

		// Unreachable past the schema narrow; proves the strings to `writeManagedSkill`.
		if (!params.description || !params.body) {
			throw new Error(`"${params.action}" requires both "description" and "body".`);
		}
		// A managed skill resolves below an authored one of the same (sanitized) name, so it would never surface.
		if (params.action === "create" && isNameClaimedByAuthoredSkill(sanitizeSkillName(params.name))) {
			return {
				content: [
					{
						type: "text",
						text: `Cannot create managed skill "${params.name}": an authored skill of that name already exists, and managed skills cannot override authored ones. Choose a different name.`,
					},
				],
				isError: true,
				details: { action: "create", name: params.name, scope: params.scope ?? "global", shadowed: true },
			};
		}
		const { path: skillPath, scope } = await writeManagedSkill(
			{
				action: params.action,
				name: params.name,
				description: params.description,
				body: params.body,
				origin: { generator: "manage_skill", sessionId: this.session.getSessionId?.(), project: this.session.cwd },
			},
			location,
		);
		await this.session.refreshSkills?.();
		const relativePath = path.relative(getAgentDir(), skillPath);
		const verb = params.action === "create" ? "Created" : "Updated";
		return {
			content: [{ type: "text", text: `${verb} ${scope} managed skill "${params.name}" (${relativePath}).` }],
			details: { action: params.action, name: params.name, scope },
		};
	}
}
