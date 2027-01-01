/**
 * `/prompt` text: the current effective prompt the model starts its next request from, in send
 * order — the system prompt blocks (base prompt, context files, skills listing, memory, …), the
 * active tools, a placeholder where the chat history sits, and a slot for the next user message.
 * Skills that the rendered prompt does not list are named at the end, so it is clear what the
 * model does not see.
 *
 * What the model really receives (system prompt text, tool names) is rendered unstyled. The
 * framing this view adds — headings, notes and placeholders — is passed through a
 * {@link PromptViewStyle} so the TUI can color it apart from the real prompt text.
 *
 * Read-only: history is counted through `convertMessagesForContextView`, the hook-free conversion
 * `/context` uses, never `convertMessagesToLlm` (which runs extension `context` handlers and can
 * force a prompt-head event).
 */
import { sanitizeText } from "@oh-my-pi/pi-utils";
import type { AgentSession } from "../../session/agent-session";
import { claimPromptSources } from "../../session/context-usage";
import { convertMessagesForContextView } from "../../session/messages";
import { replaceTabs } from "../../utils/text-width";

export interface PromptToolSummary {
	name: string;
	description: string;
}

export interface PromptHiddenSkill {
	name: string;
	reason: string;
}

/** How the tool definitions reach the model on the current model's wire. */
export type PromptToolSchemaMode = "native" | "stripped" | "in-band" | "server-managed";

/** ANSI styling for the parts of this view that are not the prompt itself. */
export interface PromptViewStyle {
	/** Section rules and the header line. */
	heading(text: string): string;
	/** Framing notes and placeholders (history, next input, empty sections). */
	note(text: string): string;
	/** The not-listed-skills section, which is explicitly not in the model's context. */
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
	/** The effective system prompt blocks (`session.systemPrompt`). */
	systemPrompt: readonly string[];
	/** Token count of the joined system prompt, when known. */
	systemTokens?: number;
	tools: readonly PromptToolSummary[];
	/** How the model receives the tools; defaults to native tool definitions. */
	toolSchemas?: PromptToolSchemaMode;
	/** Number of messages in the request history, after hook-free conversion to the provider's shape. */
	historyCount: number;
	/** Role breakdown of the history, e.g. `18 user · 20 assistant · 4 tool results`. */
	historyBreakdown?: string;
	/** Discovered skills the rendered system prompt does not list. */
	hiddenSkills: readonly PromptHiddenSkill[];
}

const TOOL_DESCRIPTION_LIMIT = 100;

/** Terminal-safe prompt text: line endings normalized, control escapes stripped, tabs expanded. */
export function sanitizePromptText(value: string): string {
	return replaceTabs(sanitizeText(value.replace(/\r\n?/g, "\n")));
}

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
		case "in-band":
			return `${count} · definitions are rendered in-band in the system prompt above`;
		case "server-managed":
			return `${count} · tool schemas are managed by the provider, not carried as prompt context`;
		default:
			return `${count} · schemas are sent as native tool definitions (descriptions shown as one-line summaries)`;
	}
}

/** Render the plain-text `/prompt` view. Pure: all session data arrives through {@link PromptViewInput}. */
export function formatPromptView(input: PromptViewInput, style: PromptViewStyle = plainPromptViewStyle): string {
	const lines: string[] = [];

	const header = [
		input.modelLabel ? `model ${sanitizePromptText(input.modelLabel)}` : undefined,
		input.contextLabel ? sanitizePromptText(input.contextLabel) : undefined,
	]
		.filter((part): part is string => Boolean(part))
		.join(" · ");
	if (header) {
		lines.push(style.heading(`Current effective prompt — ${header}`));
		lines.push(
			style.note(
				"[Current effective prompt; per-turn hooks (before_agent_start) and provider transforms (e.g. snapcompact images) may still change the next request.]",
			),
			"",
		);
	}

	const blocks = input.systemPrompt.filter(block => block.trim() !== "").map(sanitizePromptText);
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
			// Only native wire specs carry their own (summary) descriptions here; stripped specs put
			// the catalog in the system prompt, in-band definitions are in the prompt text, and
			// server-managed schemas are not part of the prompt context at all.
			const name = sanitizePromptText(tool.name);
			const description =
				toolMode === "native" ? summarizeToolDescription(sanitizePromptText(tool.description)) : "";
			lines.push(description ? `  ${name} — ${description}` : `  ${name}`);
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
		lines.push(heading("NOT IN THE MODEL'S CONTEXT", `${count} not listed`, style));
		lines.push(style.hidden("Not listed in the system prompt above; still callable with /skill:<name>:"));
		for (const skill of input.hiddenSkills) {
			lines.push(style.hidden(`  ${sanitizePromptText(skill.name)} (${sanitizePromptText(skill.reason)})`));
		}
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

/** Names of skills the rendered system prompt actually lists (its `skills` prompt sources). */
function listedSkillNames(systemPrompt: readonly string[], session: AgentSession): Set<string> {
	const { byBlock } = claimPromptSources(systemPrompt, session.systemPromptSources);
	const listed = new Set<string>();
	for (const sources of byBlock.values()) {
		for (const source of sources) {
			if (source.kind === "skills") listed.add(source.label);
		}
	}
	return listed;
}

function skillAbsenceReason(
	skill: { name: string; hide?: boolean },
	context: {
		listingPresent: boolean;
		promptHiddenNames: ReadonlySet<string>;
		sessionHiddenNames: ReadonlySet<string>;
		manualGlobs: readonly Bun.Glob[];
	},
): string {
	const manual = context.manualGlobs.some(glob => glob.match(skill.name));
	if (manual) return "hidden by skills.manualSkills";
	if (skill.hide === true) return "hidden by its SKILL.md (hide / disableModelInvocation)";
	if (context.promptHiddenNames.has(skill.name) || context.sessionHiddenNames.has(skill.name)) {
		return "hidden for this session";
	}
	if (!context.listingPresent) return "no skills listing in this prompt (skillful off, or no active skill:// reader)";
	return "not listed in this prompt";
}

/**
 * Build the `/prompt` view from a live session: the current effective system prompt, the pinned
 * tool head requests send, the hook-free converted history count, and the discovered skills the
 * rendered prompt does not list.
 *
 * Read-only: conversion uses `convertMessagesForContextView` (no extension `context` hooks, no
 * prompt-head event), and nothing is folded or refreshed here.
 */
export async function buildSessionPromptView(session: AgentSession, style?: PromptViewStyle): Promise<string> {
	const systemPrompt = [...session.systemPrompt];
	const systemText = systemPrompt.join("\n\n");
	const systemTokens = systemText.trim() === "" ? 0 : session.agent.tokenizer.countTokens(systemText);

	const model = session.model;
	// The pinned tool head a request sends (`contextTools()` returns the committed wire head,
	// falling back to the live normalized roster) — not the raw live getters after a commit.
	const toolDefinitions = session.agent.contextTools() ?? session.agent.state.tools;
	const tools = toolDefinitions.map(tool => ({
		name: tool.name,
		description: tool.description ?? "",
	}));

	let normalizedCount = 0;
	try {
		normalizedCount = session.agent.normalizedTools().length;
	} catch {
		normalizedCount = 0;
	}
	// Under an owned in-band dialect, full definitions are rendered in-band (in the system prompt)
	// and `normalizedTools()` is empty; `prunesToolDescriptions()` is false there too.
	const inBand = session.agent.wireTools?.dialect !== undefined || (tools.length > 0 && normalizedCount === 0);
	const toolSchemas: PromptToolSchemaMode =
		model?.toolSchemasInContext === false
			? "server-managed"
			: inBand
				? "in-band"
				: session.agent.prunesToolDescriptions(model)
					? "stripped"
					: "native";

	// Hook-free: `convertMessagesToLlm` runs extension `context` handlers and can force a prompt
	// head event; the viewer path keeps /prompt read-only.
	const historyMessages = convertMessagesForContextView(session.agent.state.messages, model).map(
		entry => entry.message,
	);

	const listedSkills = listedSkillNames(systemPrompt, session);
	const visibility = session.snapshotSkillVisibility();
	const manualPatterns = session.skillsSettings?.manualSkills ?? [];
	const hiddenSkills: PromptHiddenSkill[] = [];
	for (const skill of session.skills) {
		// A skill the printed prompt lists belongs to the prompt above; live hide flags may lag the fold.
		if (listedSkills.has(skill.name)) continue;
		hiddenSkills.push({
			name: skill.name,
			reason: skillAbsenceReason(skill, {
				listingPresent: listedSkills.size > 0,
				promptHiddenNames: visibility?.promptHiddenNames ?? new Set<string>(),
				sessionHiddenNames: visibility?.hiddenNames ?? session.hiddenSkillNames,
				manualGlobs: manualPatterns.map(pattern => new Bun.Glob(pattern)),
			}),
		});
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
			historyCount: historyMessages.length,
			historyBreakdown: historyRoleBreakdown(historyMessages),
			hiddenSkills,
		},
		style,
	);
}
