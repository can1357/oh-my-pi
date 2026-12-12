/**
 * The session side of an append-only OpenAI Responses model (`isAppendOnlyResponsesModel`): its reasoning binds
 * to the input prefix, so until the branch compacts or resets, every request repeats the first accepted
 * request's leading developer items, tools, reasoning and `text.format`, and carries each later change as an
 * item appended to the conversation.
 *
 * The provider reads and reports the kept prefix through {@link AppendOnlyResponses.store}; the session keeps it
 * as an `openai-responses-prefix` custom entry per model and compaction epoch, so a restart, a cache lapse or a
 * switch back to the model continues it. A request that keeps no prefix still keeps the system prompt: while none is
 * kept, its entry holds only the system prompt it sent. Prompt changes and added tools are hidden custom messages
 * (`system-prompt-change`, `additional-tools`) placed in the transcript before the user turn they reach.
 */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { Model, Tool } from "@oh-my-pi/pi-ai";
import type {
	OpenAIResponsesPrefix,
	OpenAIResponsesPrefixStore,
	OpenAIResponsesSystemPrompt,
} from "@oh-my-pi/pi-ai/providers/openai-responses-prefix";
import { isAppendOnlyResponsesModel } from "@oh-my-pi/pi-ai/providers/openai-shared";
import { normalizeSystemPrompts } from "@oh-my-pi/pi-ai/utils";
import { isRecord, prompt, structuredCloneJSON } from "@oh-my-pi/pi-utils";
import systemPromptChangeTemplate from "../prompts/system/system-prompt-change.md" with { type: "text" };
import type { CustomMessage } from "./messages";
import { diffPromptSections, type PromptSectionChange, promptSectionKey, promptSections } from "./prompt-sections";
import type { SessionEntry } from "./session-entries";
import type { SessionManager } from "./session-manager";

/** Custom entry: an append-only model's kept prefix for one compaction epoch, as its latest change left it. */
export const OPENAI_RESPONSES_PREFIX_CUSTOM_TYPE = "openai-responses-prefix";
/** Hidden custom message: the sections of an append-only model's system prompt that changed. */
export const SYSTEM_PROMPT_CHANGE_MESSAGE_TYPE = "system-prompt-change";
/** Hidden custom message: tools an append-only model gets declared at this place in its input. */
export const ADDITIONAL_TOOLS_MESSAGE_TYPE = "additional-tools";

/** Which model and compaction epoch a record or a hidden append-only message belongs to. */
export interface AppendOnlyScope {
	/** {@link appendOnlyModelKey} of the model. */
	modelKey: string;
	/** Id of the branch's latest compaction or reset boundary when it was written; empty before the first. */
	epoch: string;
}

export interface SystemPromptChangeDetails extends AppendOnlyScope {
	changes: PromptSectionChange[];
}

export interface AdditionalToolsDetails extends AppendOnlyScope {
	/** The added declarations, as the main loop declares them. */
	tools: Tool[];
}

type PrefixRecord = OpenAIResponsesPrefix & AppendOnlyScope;
/** A record that holds only the system prompt a request that kept no prefix sent. */
type PromptRecord = OpenAIResponsesSystemPrompt & AppendOnlyScope;
type KeptRecord = PrefixRecord | PromptRecord;

/** The model as the provider's prompt cache knows it: a different API, host or id starts another prefix. */
export function appendOnlyModelKey(model: Model): string {
	return `${model.provider}/${model.id} ${model.api} ${model.baseUrl}`;
}

/** The scope of a hidden `system-prompt-change` or `additional-tools` message; undefined for any other message. */
export function appendOnlyMessageScope(message: AgentMessage): AppendOnlyScope | undefined {
	if (message.role !== "custom") return undefined;
	if (
		message.customType !== SYSTEM_PROMPT_CHANGE_MESSAGE_TYPE &&
		message.customType !== ADDITIONAL_TOOLS_MESSAGE_TYPE
	) {
		return undefined;
	}
	const details = message.details;
	return isRecord(details) && typeof details.modelKey === "string" && typeof details.epoch === "string"
		? { modelKey: details.modelKey, epoch: details.epoch }
		: undefined;
}

function isStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every(item => typeof item === "string");
}

function isKeptRecord(value: unknown): value is KeptRecord {
	if (!isRecord(value) || typeof value.modelKey !== "string" || typeof value.epoch !== "string") return false;
	if (!isStringArray(value.systemPrompt)) return false;
	if (value.builtSystemPrompt !== undefined && !isStringArray(value.builtSystemPrompt)) return false;
	if (value.toolNames === undefined) return true;
	return (
		isStringArray(value.toolNames) &&
		(value.tools === undefined || Array.isArray(value.tools)) &&
		(value.effort === undefined || (isRecord(value.effort) && Array.isArray(value.effort.transitions)))
	);
}

/** Whether `record` keeps the request fields too, not only the system prompt. */
function keepsFields(record: KeptRecord): record is PrefixRecord {
	return "toolNames" in record;
}

function isSectionChange(value: unknown): value is PromptSectionChange {
	return (
		isRecord(value) &&
		typeof value.name === "string" &&
		typeof value.ordinal === "number" &&
		(value.text === undefined || typeof value.text === "string")
	);
}

/** The details of `message` when it is a hidden append-only message of `customType` for `scope`. */
function detailsIn(
	message: AgentMessage,
	customType: string,
	scope: AppendOnlyScope,
): Record<string, unknown> | undefined {
	if (message.role !== "custom" || message.customType !== customType || !isRecord(message.details)) return undefined;
	const { modelKey, epoch } = message.details;
	return modelKey === scope.modelKey && epoch === scope.epoch ? message.details : undefined;
}

/** `entry` as a kept-prefix record of compaction epoch `epoch`, also one that holds only the system prompt. */
function keptRecordIn(entry: SessionEntry, epoch: string): KeptRecord | undefined {
	return entry.type === "custom" &&
		entry.customType === OPENAI_RESPONSES_PREFIX_CUSTOM_TYPE &&
		isKeptRecord(entry.data) &&
		entry.data.epoch === epoch
		? entry.data
		: undefined;
}

/**
 * Whether the latest compaction epoch of `branch` keeps an append-only model's prefix, whichever model is active now,
 * also when every request of the epoch kept only the system prompt: that prefix holds every item its requests sent,
 * so a pass that rewrites one (a prune) breaks it.
 */
export function keepsAppendOnlyPrefix(branch: readonly SessionEntry[]): boolean {
	const boundary = branch.findLastIndex(entry => entry.type === "compaction" || entry.type === "reset_boundary");
	const epoch = boundary < 0 ? "" : branch[boundary].id;
	for (let index = boundary + 1; index < branch.length; index++) {
		if (keptRecordIn(branch[index], epoch)) return true;
	}
	return false;
}

interface BranchScan {
	branch: readonly SessionEntry[];
	scanned: number;
	epoch: string;
	records: Map<string, KeptRecord>;
}

/** The kept prefixes of the active branch's current compaction epoch, one per append-only model. */
export class AppendOnlyResponses {
	#scan: BranchScan | undefined;

	constructor(private readonly sessionManager: SessionManager) {}

	/** Reads the branch's entries appended since the last call; a different branch is read from its start. */
	#read(): BranchScan {
		const branch = this.sessionManager.getBranchView();
		let scan = this.#scan;
		if (scan?.branch !== branch) {
			scan = { branch, scanned: 0, epoch: "", records: new Map() };
			this.#scan = scan;
		}
		for (; scan.scanned < branch.length; scan.scanned++) {
			const entry = branch[scan.scanned];
			if (entry.type === "compaction" || entry.type === "reset_boundary") {
				scan.epoch = entry.id;
				scan.records.clear();
			} else {
				const record = keptRecordIn(entry, scan.epoch);
				if (record) scan.records.set(record.modelKey, record);
			}
		}
		return scan;
	}

	/** Id of the active branch's latest compaction or reset boundary; empty before the first. */
	get epoch(): string {
		return this.#read().epoch;
	}

	/** `model`'s kept system prompt in the current epoch, once a request there was accepted. */
	#kept(model: Model): KeptRecord | undefined {
		return isAppendOnlyResponsesModel(model) ? this.#read().records.get(appendOnlyModelKey(model)) : undefined;
	}

	/** `model`'s kept prefix in the current epoch, once a request there that keeps the fields was accepted. */
	#keptPrefix(model: Model): PrefixRecord | undefined {
		const kept = this.#kept(model);
		return kept && keepsFields(kept) ? kept : undefined;
	}

	/** Drops the branch view on session disposal. */
	clear(): void {
		this.#scan = undefined;
	}

	/**
	 * The prefix store of a main request to `model`; undefined unless the model is append-only. `previous` and
	 * `previousSystemPrompt` are read when the provider asks. A store whose session or epoch has moved on by the time
	 * its request is accepted records nothing.
	 */
	store(model: Model): OpenAIResponsesPrefixStore | undefined {
		if (!isAppendOnlyResponsesModel(model)) return undefined;
		const modelKey = appendOnlyModelKey(model);
		const { epoch } = this.#read();
		const sessionId = this.sessionManager.getSessionId();
		const current = () => {
			const scan = this.#read();
			return scan.epoch === epoch ? scan.records.get(modelKey) : undefined;
		};
		const append = (kept: OpenAIResponsesSystemPrompt) => {
			if (this.sessionManager.getSessionId() !== sessionId || this.#read().epoch !== epoch) return;
			const record: KeptRecord = { modelKey, epoch, ...structuredCloneJSON(kept) };
			this.sessionManager.appendCustomEntry(OPENAI_RESPONSES_PREFIX_CUSTOM_TYPE, record);
		};
		return {
			get previous() {
				const kept = current();
				return kept && keepsFields(kept) ? kept : undefined;
			},
			get previousSystemPrompt() {
				return current();
			},
			record: append,
			recordSystemPrompt: append,
		};
	}

	/**
	 * The hidden message naming each section of `systemPrompt`, the prompt the next request to `model` is built
	 * with, that differs from the kept prompt as earlier changes in `messages` amended it. Undefined when nothing
	 * changed or nothing is kept yet: the epoch's first request sends the prompt itself.
	 */
	promptChange(
		model: Model,
		systemPrompt: readonly string[],
		messages: readonly AgentMessage[],
	): CustomMessage<SystemPromptChangeDetails> | undefined {
		const kept = this.#kept(model);
		if (!kept) return undefined;
		const scope: AppendOnlyScope = { modelKey: kept.modelKey, epoch: kept.epoch };
		// A payload hook's edit of the sent items is not the session's: changes are told against the prompt they
		// were built from.
		const toldPrompt = kept.builtSystemPrompt ?? kept.systemPrompt;
		const told = new Map(promptSections(toldPrompt).map(section => [promptSectionKey(section), section]));
		for (const message of messages) {
			const details = detailsIn(message, SYSTEM_PROMPT_CHANGE_MESSAGE_TYPE, scope);
			if (!details || !Array.isArray(details.changes)) continue;
			for (const change of details.changes) {
				if (!isSectionChange(change)) continue;
				const key = promptSectionKey(change);
				if (change.text === undefined) told.delete(key);
				else told.set(key, { name: change.name, ordinal: change.ordinal, text: change.text });
			}
		}
		const changes = diffPromptSections(told.values(), promptSections(normalizeSystemPrompts(systemPrompt)));
		if (changes.length === 0) return undefined;
		return {
			role: "custom",
			customType: SYSTEM_PROMPT_CHANGE_MESSAGE_TYPE,
			content: prompt.render(systemPromptChangeTemplate, {
				changes: changes.map(({ name, ordinal, text }) => ({
					name,
					ordinal,
					removed: text === undefined,
					text: text ?? "",
				})),
			}),
			details: { ...scope, changes },
			attribution: "agent",
			display: false,
			timestamp: Date.now(),
		};
	}

	/**
	 * The hidden message declaring each of `tools`, the next request's declarations, that neither the kept
	 * declarations nor an earlier addition in `messages` declare. Undefined when there is none or nothing is kept.
	 * The native `video_read` is never among them: an `additional_tools` item cannot carry it, so the provider declares
	 * it on the first request that keeps the prefix.
	 */
	toolAddition(
		model: Model,
		tools: readonly Tool[],
		messages: readonly AgentMessage[],
	): CustomMessage<AdditionalToolsDetails> | undefined {
		const kept = this.#keptPrefix(model);
		if (!kept) return undefined;
		const scope: AppendOnlyScope = { modelKey: kept.modelKey, epoch: kept.epoch };
		const declared = new Set(kept.toolNames);
		for (const message of messages) {
			const details = detailsIn(message, ADDITIONAL_TOOLS_MESSAGE_TYPE, scope);
			if (!details || !Array.isArray(details.tools)) continue;
			for (const tool of details.tools) if (isRecord(tool) && typeof tool.name === "string") declared.add(tool.name);
		}
		const added = tools.filter(tool => !declared.has(tool.name) && tool.native?.type !== "video_read");
		if (added.length === 0) return undefined;
		return {
			role: "custom",
			customType: ADDITIONAL_TOOLS_MESSAGE_TYPE,
			content: `Tools added: ${added.map(tool => tool.name).join(", ")}`,
			details: { ...scope, tools: structuredCloneJSON(added) },
			attribution: "agent",
			display: false,
			timestamp: Date.now(),
		};
	}

	/**
	 * Whether `model`'s requests still declare `name`, in the kept declarations or an earlier addition in
	 * `messages`. A call to such a tool that is no longer active is refused, not routed to another tool.
	 */
	declares(model: Model, name: string, messages: readonly AgentMessage[]): boolean {
		const kept = this.#keptPrefix(model);
		if (!kept) return false;
		if (kept.toolNames.includes(name)) return true;
		const scope: AppendOnlyScope = { modelKey: kept.modelKey, epoch: kept.epoch };
		return messages.some(message => {
			const tools = detailsIn(message, ADDITIONAL_TOOLS_MESSAGE_TYPE, scope)?.tools;
			return Array.isArray(tools) && tools.some(tool => isRecord(tool) && tool.name === name);
		});
	}

	/**
	 * `messages` without hidden append-only messages from before the branch's latest compaction or reset: a kept
	 * message of an earlier epoch describes a prompt and declarations the new epoch no longer has.
	 */
	withoutEarlierEpochs(messages: AgentMessage[]): AgentMessage[] {
		const { epoch } = this.#read();
		const current = (message: AgentMessage) => {
			const scope = appendOnlyMessageScope(message);
			return scope === undefined || scope.epoch === epoch;
		};
		return messages.every(current) ? messages : messages.filter(current);
	}
}
