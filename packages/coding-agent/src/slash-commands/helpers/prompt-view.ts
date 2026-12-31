/**
 * `/prompt` text: the request the model reads on its next turn, in the order it is sent —
 * the system prompt blocks (base prompt, context files, skills listing, memory, …), the active
 * tools, a placeholder where the chat history sits, and a slot for the next user message.
 * Skills the listing hides (manual-only, `hide`, or hidden for this session) are named at the
 * end, so it is clear what the model does not see.
 */
import type { AgentSession } from "../../session/agent-session";

export interface PromptToolSummary {
	name: string;
	description: string;
}

export interface PromptHiddenSkill {
	name: string;
	reason: string;
}

export interface PromptViewInput {
	/** `provider/model` of the model the next request goes to, when one is selected. */
	modelLabel?: string;
	/** One line of context usage, e.g. `12,345 / 200,000 tokens used (6%)`. */
	contextLabel?: string;
	/** The system prompt blocks exactly as they are sent (`session.systemPrompt`). */
	systemPrompt: readonly string[];
	/** Token count of the joined system prompt, when known. */
	systemTokens?: number;
	tools: readonly PromptToolSummary[];
	historyCount: number;
	hiddenSkills: readonly PromptHiddenSkill[];
}

const TOOL_DESCRIPTION_LIMIT = 100;

/** Single-line, length-capped text for one tool row. */
export function summarizeToolDescription(description: string, limit: number = TOOL_DESCRIPTION_LIMIT): string {
	const collapsed = description.replace(/\s+/g, " ").trim();
	if (collapsed.length <= limit) return collapsed;
	return `${collapsed.slice(0, limit - 1).trimEnd()}…`;
}

function plural(count: number, one: string, many: string): string {
	return count === 1 ? one : many;
}

function heading(title: string, detail?: string): string {
	return detail ? `── ${title} ─ ${detail} ──` : `── ${title} ──`;
}

/** Render the plain-text `/prompt` view. Pure: all session data arrives through {@link PromptViewInput}. */
export function formatPromptView(input: PromptViewInput): string {
	const lines: string[] = [];

	const header = [input.modelLabel ? `model ${input.modelLabel}` : undefined, input.contextLabel]
		.filter((part): part is string => Boolean(part))
		.join(" · ");
	if (header) lines.push(`What the model reads on its next request — ${header}`, "");

	const blocks = input.systemPrompt.filter(block => block.trim() !== "");
	const systemDetail = [
		`${blocks.length} ${plural(blocks.length, "block", "blocks")}`,
		input.systemTokens !== undefined ? `~${input.systemTokens.toLocaleString("en-US")} tokens` : undefined,
	]
		.filter((part): part is string => Boolean(part))
		.join(" · ");
	lines.push(heading("SYSTEM PROMPT", systemDetail));
	if (blocks.length === 0) lines.push("(The system prompt is empty.)");
	else lines.push(blocks.join("\n\n"));
	lines.push("");

	const toolsDetail =
		input.tools.length === 0
			? "none active"
			: `${input.tools.length} active · schemas are sent as native tool definitions`;
	lines.push(heading("TOOLS", toolsDetail));
	if (input.tools.length === 0) {
		lines.push("(No tools are active, so the model cannot call any.)");
	} else {
		for (const tool of input.tools) {
			const description = summarizeToolDescription(tool.description);
			lines.push(description ? `  ${tool.name} — ${description}` : `  ${tool.name}`);
		}
	}
	lines.push("");

	if (input.historyCount === 0) {
		lines.push(heading("CHAT HISTORY", "empty"));
		lines.push("[No earlier messages yet — this is the first request of the session.]");
	} else {
		const count = `${input.historyCount} ${plural(input.historyCount, "message", "messages")}`;
		lines.push(heading("CHAT HISTORY", count));
		lines.push(
			`[Chat history goes here: the ${count} already exchanged (user, assistant, tool calls and tool outputs) are left out of this view because they are long. Inspect them with /context (per-entry previews) or /dump (full transcript).]`,
		);
	}
	lines.push("");

	lines.push(heading("USER INPUT"));
	lines.push("[Your next message goes here, as the final user turn of the request.]");

	if (input.hiddenSkills.length > 0) {
		const count = input.hiddenSkills.length;
		lines.push("");
		lines.push(heading("NOT IN THE MODEL'S CONTEXT", `${count} hidden ${plural(count, "skill", "skills")}`));
		lines.push("Hidden from the skills listing above; still callable with /skill:<name>:");
		for (const skill of input.hiddenSkills) lines.push(`  ${skill.name} (${skill.reason})`);
	}

	return lines.join("\n");
}

/**
 * Build the `/prompt` view from a live session: the current system prompt, the active tools, the
 * number of messages in the transcript, and the skills the listing hides.
 */
export function buildSessionPromptView(session: AgentSession): string {
	const systemPrompt = [...session.systemPrompt];
	const systemText = systemPrompt.join("\n\n");
	const systemTokens = systemText.trim() === "" ? 0 : session.agent.tokenizer.countTokens(systemText);
	const tools = session.agent.state.tools.map(tool => ({
		name: tool.name,
		description: tool.description ?? "",
	}));

	const hiddenNames = session.hiddenSkillNames;
	const manualPatterns = session.skillsSettings?.manualSkills ?? [];
	const manualGlobs = manualPatterns.map(pattern => new Bun.Glob(pattern));
	const hiddenSkills: PromptHiddenSkill[] = [];
	for (const skill of session.skills) {
		if (hiddenNames.has(skill.name)) {
			hiddenSkills.push({ name: skill.name, reason: "hidden for this session" });
		} else if (skill.hide === true) {
			const manual = manualGlobs.some(glob => glob.match(skill.name));
			hiddenSkills.push({
				name: skill.name,
				reason: manual ? "hidden by skills.manualSkills" : "hidden by its SKILL.md (hide / disableModelInvocation)",
			});
		}
	}

	const model = session.model;
	const usage = session.getContextUsage();
	const contextLabel = usage
		? `${usage.tokens.toLocaleString("en-US")} / ${usage.contextWindow.toLocaleString("en-US")} tokens used (${Math.round(usage.percent)}%)`
		: undefined;

	return formatPromptView({
		modelLabel: model ? `${model.provider}/${model.id}` : undefined,
		contextLabel,
		systemPrompt,
		systemTokens,
		tools,
		historyCount: session.messages.length,
		hiddenSkills,
	});
}
