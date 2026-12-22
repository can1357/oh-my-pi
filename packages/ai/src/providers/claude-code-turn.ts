/**
 * Claude Code's per-request attribution on first-party OAuth requests.
 *
 * Claude Code 2.1.336 stamps each Messages request with where it sits in the
 * session: its class (`x-claude-code-request-class`, `x-claude-1p-request-class`),
 * the user prompt an agent-loop request serves (`x-claude-code-prompt-id`; billing
 * `cc_prompt_id`, `cc_turn_origin`, `cc_prompt_index`, `cc_turn_index`), the
 * response it follows (billing `cc_prev_req`; body `diagnostics.previous_message_id`
 * under `cache-diagnosis-2026-04-07`), and the tools the session has called
 * (`x-claude-code-sandy-plover`). omp derives the same facts from the
 * conversation each request carries.
 *
 * @example
 * const turn = resolveClaudeCodeTurn(context.messages, { agentRequest: true, sessionId });
 * headers = { ...headers, ...claudeCodeTurnHeaders(turn) };
 * billingHeader += claudeCodeBillingFields(turn);
 */
import type { Message } from "../types";
import { applyClaudeToolPrefix } from "./anthropic-identity";

/** `x-claude-code-request-class`: an agent-loop turn, or a side query (title, summary, side question). */
export type ClaudeCodeRequestClass = "main" | "auxiliary";

/** Attribution of one request; see the module docs for where each field lands. */
export interface ClaudeCodeTurn {
	requestClass: ClaudeCodeRequestClass;
	/** UUID of the prompt an agent-loop request serves; stable across that prompt's tool loop. */
	promptId?: string;
	/** Who started the prompt: `human`, `auto_continuation`, or `peer` (another agent). */
	turnOrigin?: "human" | "auto_continuation" | "peer";
	/** Human prompts and prompts of any origin, counted through the current one. */
	position?: { promptIndex: number; turnIndex: number };
	/** `request-id` of the conversation's last answered request. */
	previousRequestId?: string;
	/** `msg_` id of the conversation's last response. */
	previousMessageId?: string;
	/** `x-claude-code-sandy-plover`: JSON list of the wire tool names the conversation has called. */
	toolsUsed: string;
}

const FIRST_PARTY_REQUEST_CLASS: Record<ClaudeCodeRequestClass, string> = {
	main: "main",
	auxiliary: "summary-extraction",
};

/** Claude Code's caps on the tools-used header: entries, bytes per name, bytes in total. */
const TOOLS_USED_MAX_ENTRIES = 64;
const TOOLS_USED_MAX_NAME_BYTES = 256;
const TOOLS_USED_MAX_BYTES = 7168;

/** The shapes Claude Code validates before stamping a previous id. */
const REQUEST_ID_PATTERN = /^req_[A-Za-z0-9_-]{1,36}$/;
const MESSAGE_ID_PATTERN = /^msg_[A-Za-z0-9_]{1,64}$/;

/**
 * Derive a request's attribution from the conversation it sends.
 *
 * Prompts are user messages (steers excluded) and synthetic developer messages
 * that start a run; tool results never start one. Side queries carry only the
 * class and the tools used, as Claude Code's do.
 */
export function resolveClaudeCodeTurn(
	messages: readonly Message[],
	options: {
		agentRequest: boolean;
		sessionId?: string;
		/** The request sends tool names as the conversation holds them, without the wire prefix. */
		unprefixedToolNames?: boolean;
	},
): ClaudeCodeTurn {
	const toolsUsed = toolsUsedHeader(messages, options.unprefixedToolNames !== true);
	if (!options.agentRequest) return { requestClass: "auxiliary", toolsUsed };

	let promptIndex = 0;
	let turnIndex = 0;
	let prompt: { timestamp: number; origin: NonNullable<ClaudeCodeTurn["turnOrigin"]> } | undefined;
	let previousRequestId: string | undefined;
	let previousMessageId: string | undefined;
	for (const message of messages) {
		if (message.role === "assistant") {
			if (message.stopReason === "error") continue;
			if (message.requestId && REQUEST_ID_PATTERN.test(message.requestId)) previousRequestId = message.requestId;
			if (message.responseId && MESSAGE_ID_PATTERN.test(message.responseId)) {
				previousMessageId = message.responseId;
			}
			continue;
		}
		const origin = promptOrigin(message);
		if (!origin) continue;
		turnIndex++;
		if (origin === "human") promptIndex++;
		prompt = { timestamp: message.timestamp, origin };
	}
	return {
		requestClass: "main",
		...(prompt && {
			promptId: promptUuid(options.sessionId ?? "", prompt.timestamp, turnIndex),
			turnOrigin: prompt.origin,
			position: { promptIndex, turnIndex },
		}),
		previousRequestId,
		previousMessageId,
		toolsUsed,
	};
}

/** The attribution headers Claude Code sends after `x-app`, in its order; `x-client-request-id` is fresh per call. */
export function claudeCodeTurnHeaders(turn: ClaudeCodeTurn): Record<string, string> {
	return {
		"x-claude-1p-request-class": FIRST_PARTY_REQUEST_CLASS[turn.requestClass],
		...(turn.promptId && { "x-claude-code-prompt-id": turn.promptId }),
		"x-claude-code-request-class": turn.requestClass,
		"x-claude-code-sandy-plover": turn.toolsUsed,
		"x-client-request-id": crypto.randomUUID(),
	};
}

/** Billing-header fields that follow `cch`, each ` key=value;` as Claude Code writes them. */
export function claudeCodeBillingFields(turn: ClaudeCodeTurn): string {
	let fields = "";
	if (turn.previousRequestId) fields += ` cc_prev_req=${turn.previousRequestId};`;
	if (turn.promptId) fields += ` cc_prompt_id=${turn.promptId};`;
	if (turn.turnOrigin) fields += ` cc_turn_origin=${turn.turnOrigin};`;
	if (turn.position) {
		fields += ` cc_prompt_index=${turn.position.promptIndex}; cc_turn_index=${turn.position.turnIndex};`;
	}
	return fields;
}

/** The request `diagnostics` field: agent-loop requests only, `null` before the first response. */
export function claudeCodeDiagnostics(turn: ClaudeCodeTurn): { previous_message_id: string | null } | undefined {
	return turn.requestClass === "main" ? { previous_message_id: turn.previousMessageId ?? null } : undefined;
}

function promptOrigin(message: Message): ClaudeCodeTurn["turnOrigin"] {
	if (message.role === "user") {
		if (message.steering) return undefined;
		if (message.synthetic) return "auto_continuation";
		return message.attribution === "agent" ? "peer" : "human";
	}
	if (message.role === "developer" && message.synthetic) {
		return message.userInitiated ? "human" : "auto_continuation";
	}
	return undefined;
}

/** A v4-shaped UUID derived from the prompt, so every request of its tool loop names the same prompt. */
function promptUuid(sessionId: string, timestamp: number, turnIndex: number): string {
	const hex = Bun.SHA256.hash(`claude-code-prompt\0${sessionId}\0${timestamp}\0${turnIndex}`, "hex");
	const variant = ((Number.parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function toolsUsedHeader(messages: readonly Message[], prefixed: boolean): string {
	const seen = new Set<string>();
	const entries: string[] = [];
	let bytes = 2;
	for (const message of messages) {
		if (message.role !== "assistant") continue;
		for (const block of message.content) {
			if (block.type !== "toolCall") continue;
			const name = prefixed ? applyClaudeToolPrefix(block.name) : block.name;
			if (seen.has(name) || Buffer.byteLength(name) > TOOLS_USED_MAX_NAME_BYTES) continue;
			const entry = JSON.stringify({ name });
			const entryBytes = Buffer.byteLength(entry) + (entries.length > 0 ? 1 : 0);
			if (entries.length === TOOLS_USED_MAX_ENTRIES || bytes + entryBytes > TOOLS_USED_MAX_BYTES) {
				return `[${entries.join(",")}]`;
			}
			seen.add(name);
			entries.push(entry);
			bytes += entryBytes;
		}
	}
	return `[${entries.join(",")}]`;
}
