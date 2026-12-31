/**
 * `/prompt` text: the request the model reads on its next turn, in the order it is sent —
 * the system prompt blocks (base prompt, context files, skills listing, memory, …), the active
 * tools, a placeholder where the chat history sits, and a slot for the next user message.
 * Skills the listing hides (manual-only, `hide`, or hidden for this session) are named at the
 * end, so it is clear what the model does not see.
 *
 * What the model really receives (system prompt text, tool names) is rendered unstyled. The
 * framing this view adds — headings, notes and placeholders — is passed through a
 * {@link PromptViewStyle} so the TUI can color it apart from the real prompt text.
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

/** How the tool definitions reach the model on the current model's wire. */
export type PromptToolSchemaMode = "native" | "stripped" | "server-managed";

/** ANSI styling for the parts of this view that are not the prompt itself. */
export interface PromptViewStyle {
	/** Section rules and the header line. */
	heading(text: string): string;
	/** Framing notes and placeholders (history, next input, empty sections). */
	note(text: string): string;
	/** The hidden-skills section, which is explicitly not in the model's context. */
	hidden(text: string): string;
}

/** Pass-through style: plain text for logs, text/ACP hosts and tests. */
export const plainPromptViewStyle: PromptViewStyle = {
	heading: text => text,
	note: text => text,
	hidden: text => text,
};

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
	/** How the model receives the tools; defaults to native tool definitions. */
	toolSchemas?: PromptToolSchemaMode;
	/** Number of messages in the request history, after conversion to the provider's message shape. */
	historyCount: number;
	/** Role breakdown of the history, e.g. `18 user · 20 assistant · 4 tool results`. */
	historyBreakdown?: string;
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

function heading(title: string, detail: string | undefined, style: PromptViewStyle): string {
	return style.heading(detail ? `── ${title} ─ ${detail} ──` : `── ${title} ──`);
}

function toolsDetail(tools: readonly PromptToolSummary[], mode: PromptToolSchemaMode): string {
	if (tools.length === 0) return "none active";
	const count = `${tools.length} active`;
	switch (mode) {
		case "stripped":
			return `${count} · descriptions ride in the system prompt; wire specs are sent without them`;
		case "server-managed":
			return `${count} · tool schemas are managed by the provider, not carried as prompt context`;
		default:
			return `${count} · schemas are sent as native tool definitions`;
	}
}

/** Render the plain-text `/prompt` view. Pure: all session data arrives through {@link PromptViewInput}. */
export function formatPromptView(input: PromptViewInput, style: PromptViewStyle = plainPromptViewStyle): string {
	const lines: string[] = [];

	const header = [input.modelLabel ? `model ${input.modelLabel}` : undefined, input.contextLabel]
		.filter((part): part is string => Boolean(part))
		.join(" · ");
	if (header) lines.push(style.heading(`What the model reads on its next request — ${header}`), "");

	const blocks = input.systemPrompt.filter(block => block.trim() !== "");
	const systemDetail = [
		`${blocks.length} ${plural(blocks.length, "block", "blocks")}`,
		input.systemTokens !== undefined ? `~${input.systemTokens.toLocaleString("en-US")} tokens` : undefined,
	]
		.filter((part): part is string => Boolean(part))
		.join(" · ");
	lines.push(heading("SYSTEM PROMPT", systemDetail, style));
	if (blocks.length === 0) lines.push(style.note("(The system prompt is empty.)"));
	else lines.push(blocks.join("\n\n"));
	lines.push("");

	const toolMode = input.toolSchemas ?? "native";
	lines.push(heading("TOOLS", toolsDetail(input.tools, toolMode), style));
	if (input.tools.length === 0) {
		lines.push(style.note("(No tools are active, so the model cannot call any.)"));
	} else {
		for (const tool of input.tools) {
			// Stripped wire specs carry no description of their own (the catalog above holds it),
			// and server-managed schemas are not part of the prompt context at all.
			const description = toolMode === "native" ? summarizeToolDescription(tool.description) : "";
			lines.push(description ? `  ${tool.name} — ${description}` : `  ${tool.name}`);
		}
	}
	lines.push("");

	if (input.historyCount === 0) {
		lines.push(heading("CHAT HISTORY", "empty", style));
		lines.push(style.note("[No earlier messages yet — this is the first request of the session.]"));
	} else {
		const count = `${input.historyCount} ${plural(input.historyCount, "message", "messages")}`;
		const detail = input.historyBreakdown ? `${count} (${input.historyBreakdown})` : count;
		lines.push(heading("CHAT HISTORY", detail, style));
		lines.push(
			style.note(
				`[Chat history goes here: the ${count} already exchanged (user, assistant, tool calls and tool outputs) are left out of this view because they are long. Inspect them with /context (per-entry previews) or /dump (full transcript).]`,
			),
		);
	}
	lines.push("");

	lines.push(heading("USER INPUT", undefined, style));
	lines.push(style.note("[Your next message goes here, as the final user turn of the request.]"));

	if (input.hiddenSkills.length > 0) {
		const count = input.hiddenSkills.length;
		lines.push("");
		lines.push(heading("NOT IN THE MODEL'S CONTEXT", `${count} hidden ${plural(count, "skill", "skills")}`, style));
		lines.push(style.hidden("Hidden from the skills listing above; still callable with /skill:<name>:"));
		for (const skill of input.hiddenSkills) lines.push(style.hidden(`  ${skill.name} (${skill.reason})`));
	}

	return lines.join("\n");
}

function historyRoleBreakdown(messages: ReadonlyArray<{ role: string }>): string {
	const counts = { user: 0, assistant: 0, toolResults: 0, developer: 0 };
	for (const message of messages) {
		switch (message.role) {
			case "user":
				counts.user++;
				break;
			case "assistant":
				counts.assistant++;
				break;
			case "toolResult":
				counts.toolResults++;
				break;
			case "developer":
				counts.developer++;
				break;
		}
	}
	const parts: string[] = [];
	if (counts.user > 0) parts.push(`${counts.user} user`);
	if (counts.assistant > 0) parts.push(`${counts.assistant} assistant`);
	if (counts.toolResults > 0) {
		parts.push(`${counts.toolResults} tool ${plural(counts.toolResults, "result", "results")}`);
	}
	if (counts.developer > 0) parts.push(`${counts.developer} developer`);
	return parts.join(" · ");
}

/**
 * Build the `/prompt` view from a live session: the current system prompt, the active tools, how
 * many messages the converted history carries, and the skills the listing hides.
 *
 * The history count uses `convertMessagesToLlm`, the same conversion `/dump`'s
 * `llm-request.json` snapshots, so messages the provider never sees (or that a custom message
 * expands into several) are counted as they go on the wire, not as stored.
 */
export async function buildSessionPromptView(session: AgentSession, style?: PromptViewStyle): Promise<string> {
	const systemPrompt = [...session.systemPrompt];
	const systemText = systemPrompt.join("\n\n");
	const systemTokens = systemText.trim() === "" ? 0 : session.agent.tokenizer.countTokens(systemText);
	const tools = session.agent.state.tools.map(tool => ({
		name: tool.name,
		description: tool.description ?? "",
	}));

	const model = session.model;
	const toolSchemas: PromptToolSchemaMode =
		model?.toolSchemasInContext === false
			? "server-managed"
			: session.agent.prunesToolDescriptions(model)
				? "stripped"
				: "native";

	let historyCount = session.messages.length;
	let historyBreakdown: string | undefined;
	try {
		const llmMessages = await session.convertMessagesToLlm(session.messages);
		historyCount = llmMessages.length;
		historyBreakdown = historyRoleBreakdown(llmMessages);
	} catch {
		// Conversion unavailable (e.g. a session being torn down): fall back to the stored count.
	}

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

	const usage = session.getContextUsage();
	const contextLabel = usage
		? `${usage.tokens.toLocaleString("en-US")} / ${usage.contextWindow.toLocaleString("en-US")} tokens used (${Math.round(usage.percent)}%)`
		: undefined;

	return formatPromptView(
		{
			modelLabel: model ? `${model.provider}/${model.id}` : undefined,
			contextLabel,
			systemPrompt,
			systemTokens,
			tools,
			toolSchemas,
			historyCount,
			historyBreakdown,
			hiddenSkills,
		},
		style,
	);
}
