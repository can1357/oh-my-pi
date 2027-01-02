/**
 * Keeps live markup out of the prompt of a model whose reply text is parsed.
 *
 * A file, page or message holding markup the reply's scanners act on (a call
 * grammar, an edit payload header, a reasoning tag) would hand the model a
 * call, or a way to hide its reply, that it only has to repeat. So on the wire
 * copy of a request each such opener, as the scanners declare them
 * (`DialectDefinition.markup` and siblings), gets a zero-width space, and one
 * is taken back out of what the model copies into call arguments and visible
 * text. Stored history is never touched.
 *
 * A signed Anthropic Messages turn is the exception: a host may bind the
 * signature to the turn's text, so that text is replayed as the model wrote it.
 * What it copied stays defused there ({@link TextContent.restoredMarkup}).
 *
 * A request is defused once ({@link withDefusedToolMarkup}, or the in-band
 * rewrite through {@link defuseInbandMessages}) and marked
 * `Context.markupDefused`. Tool definitions are not defused: they come from
 * omp or from extensions and MCP servers the user chose to trust.
 */

import type { Dialect } from "@oh-my-pi/pi-catalog/identity";
import { DEEPSEEK_ENCODER_MARKUP, DEEPSEEK_MARKUP, DEEPSEEK_MOVED_MARKUP } from "../dialect/deepseek";
import { getDialectDefinition } from "../dialect/factory";
import type { MarkupOpener } from "../dialect/markup";
import { QWEN_XML_MARKUP } from "../dialect/qwen-xml";
import { THINKING_MARKUP } from "../dialect/thinking";
import { reachesOfficialEndpoint } from "../providers/anthropic-state";
import type {
	Api,
	AssistantMessage,
	Context,
	Message,
	Model,
	RestoredMarkup,
	TextContent,
	Tool,
	ToolCall,
} from "../types";
import { AssistantMessageEventStream } from "./event-stream";
import { transformValue } from "./glyph-codec";
import { replyCallGrammar, type StreamMarkupHealingPattern } from "./stream-markup-healing";
import { copyTruncatedToolCallArguments } from "./tool-call-arguments";

const ZWSP = "\u200b";

/**
 * An edit payload's header rows (`@@:open` opens a file, the rest an operation), which the edit
 * tool and inline edit recovery read. The edit parser restores a copied one as text.
 */
const EDIT_PAYLOAD: MarkupOpener = { head: "@@", tail: ":(?:open|find|repn?|before|after)\\b" };

/**
 * {@link EDIT_PAYLOAD} anywhere but at the start of a row (after any backslashes): in an edit's own
 * result, a column-zero header belongs to a copy-ready operation omp wrote, while the file excerpts
 * the result quotes are behind line numbers. A row starts only after `\n`, as the edit parser splits
 * rows (not `^`, which also matches after `\r`, U+2028 and U+2029).
 */
const EDIT_PAYLOAD_EXCERPT: MarkupOpener = { head: "(?<!(?<![^\\n])\\\\*)@@", tail: EDIT_PAYLOAD.tail };

/** The markup of the scanner each healed call grammar is parsed by (see `MarkupHealingScanner`). */
function patternMarkup(pattern: Exclude<StreamMarkupHealingPattern, "thinking">): readonly MarkupOpener[] {
	if (pattern === "dsml") return DEEPSEEK_MARKUP;
	if (pattern === "kimi") return getDialectDefinition("kimi").markup;
	return QWEN_XML_MARKUP;
}

type TextMap = (text: string) => string;

interface Defuser {
	readonly defuse: TextMap;
	readonly restore: TextMap;
}

/** Leaves text as it is: a layer with no markup to defuse. */
const UNCHANGED: Defuser = { defuse: text => text, restore: text => text };

/** Zero-width spaces already after an opener are kept and one more is added, so taking one out is lossless. */
/** `moved` are spellings a model gives a defused opener when it copies one: restored, never written. */
function compile(openers: readonly MarkupOpener[], moved: readonly MarkupOpener[] = []): Defuser {
	// With no opener, the alternation would be empty and match at every position: a zero-width
	// space after every character of the system prompt and of every replayed edit call.
	if (openers.length === 0) return UNCHANGED;
	const live = new RegExp(openers.map(({ head, tail }) => `${head}(?=${ZWSP}*${tail})`).join("|"), "gmu");
	const defused = new RegExp(
		[...openers, ...moved].map(({ head, tail }) => `${head}${ZWSP}(?=${ZWSP}*${tail})`).join("|"),
		"gmu",
	);
	return {
		defuse: text => text.replace(live, head => head + ZWSP),
		restore: text => (text.includes(ZWSP) ? text.replace(defused, head => head.slice(0, -1)) : text),
	};
}

interface RequestDefusers {
	/** Replayed reasoning is defused too: only where the host's encoder reads special tokens out of it. */
	readonly thinking: boolean;
	/** For messages: the markup and, where calls are text or an edit payload tool is offered, the edit payload header. */
	readonly content: Defuser;
	/** For the system prompt, where omp documents the edit format itself: the markup alone. */
	readonly instructions: Defuser;
	/**
	 * For an edit payload tool's ({@link Tool.editPayload}) calls: the markup alone. A header the model
	 * copied stays defused for the payload's parser, and the edit's own headers are shown as written.
	 */
	readonly editCalls: Defuser;
	/**
	 * For an edit payload tool's results: the markup and the edit header in the file excerpts they quote,
	 * while the copy-ready operations its errors suggest stay live ({@link EDIT_PAYLOAD_EXCERPT}).
	 */
	readonly editResults: Defuser;
}

/** The names a call to an edit payload tool among `tools` ({@link Tool.editPayload}) can carry. */
export function editPayloadTools(tools: readonly Tool[] | undefined): ReadonlySet<string> {
	const names = new Set<string>();
	for (const tool of tools ?? []) {
		if (!tool.editPayload) continue;
		names.add(tool.name);
		if (tool.customWireName) names.add(tool.customWireName);
	}
	return names;
}

const DEFUSERS = new Map<string, RequestDefusers>();

/**
 * One layer covering everything a reply of `model` (in `dialect`, when in-band)
 * is parsed for, and the edit payload header when the request offers an
 * `editPayload` tool; undefined when nothing the model writes is parsed.
 */
function defusersFor(
	model: Model<Api> | undefined,
	dialect?: Dialect,
	editPayload = false,
): RequestDefusers | undefined {
	// Defused as on a request that lets text calls run: the stricter spelling costs nothing when they do not.
	const grammar = model && replyCallGrammar(model, true);
	const pattern = grammar?.pattern;
	const reasoning = model !== undefined && !reachesOfficialEndpoint(model);
	const encoder = model !== undefined && readsEncoderTokens(model);
	if (!dialect && !pattern && !reasoning && !encoder && !editPayload) return undefined;
	const key = `${dialect ?? ""}/${pattern ?? ""}/${grammar?.runs === true}/${reasoning}/${encoder}/${editPayload}`;
	let defusers = DEFUSERS.get(key);
	if (!defusers) {
		const markup = [
			...(dialect ? getDialectDefinition(dialect).markup : []),
			...(pattern ? patternMarkup(pattern) : []),
			...(reasoning ? THINKING_MARKUP : []),
			...(encoder ? DEEPSEEK_ENCODER_MARKUP : []),
		];
		const callsAreText = dialect !== undefined || grammar?.runs === true;
		const moved = pattern === "dsml" || encoder ? DEEPSEEK_MOVED_MARKUP : [];
		const instructions = compile(markup, moved);
		defusers = {
			thinking: encoder,
			content: compile(callsAreText || editPayload ? [...markup, EDIT_PAYLOAD] : markup, moved),
			instructions,
			editCalls: instructions,
			editResults: compile([...markup, EDIT_PAYLOAD_EXCERPT], moved),
		};
		DEFUSERS.set(key, defusers);
	}
	return defusers;
}

/**
 * Whether `call` was refused for arguments that never parsed: its `__parseError`/`__rawJson`
 * diagnostic (see `invalidToolCallArguments`) quotes the model's own reply, never a file's.
 */
function isRefused(call: ToolCall): boolean {
	return Object.hasOwn(call.arguments, "__parseError");
}

/**
 * Ids of the refused calls ({@link isRefused}) in `messages`. Such a call and its error result are
 * shown as written: defused, the model would copy the inert spelling of its own markup into its
 * next attempt, and that call would stay text.
 */
function refusedCalls(messages: readonly Message[]): ReadonlySet<string> {
	const ids = new Set<string>();
	for (const message of messages) {
		if (message.role !== "assistant") continue;
		for (const block of message.content) {
			if (block.type === "toolCall" && isRefused(block)) ids.add(block.id);
		}
	}
	return ids;
}

/** Whether `message` carries reasoning a host signed, which it may check against the rest of the turn. */
function isSigned(message: AssistantMessage): boolean {
	return message.content.some(
		block =>
			block.type === "redactedThinking" || (block.type === "thinking" && Boolean(block.thinkingSignature?.trim())),
	);
}

/** The spaces `restored` lacks of `written`, the text it was restored from. */
function spacesTakenOut(written: string, restored: string): RestoredMarkup {
	const offsets: number[] = [];
	for (let from = 0, to = 0; from < written.length; from++) {
		if (written[from] === restored[to]) to++;
		else offsets.push(to);
	}
	return { length: restored.length, offsets };
}

/** `block`'s text as the model wrote it; defused in full when it was rewritten since what it copied was restored. */
function writtenText(block: TextContent, defuse: TextMap): string {
	const { text, restoredMarkup } = block;
	if (!restoredMarkup) return text;
	if (restoredMarkup.length !== text.length) return defuse(text);
	let written = "";
	let start = 0;
	for (const offset of restoredMarkup.offsets) {
		written += text.slice(start, offset) + ZWSP;
		start = offset;
	}
	return written + text.slice(start);
}

/**
 * `message` with its text and call arguments defused; itself when nothing changed. `target` is the
 * model a native request replays it to: the text of a turn signed for its API stays as written.
 */
function defuseMessage(
	message: Message,
	defusers: RequestDefusers,
	editTools: ReadonlySet<string>,
	refused: ReadonlySet<string>,
	target?: Model<Api>,
): Message {
	if (message.role === "toolResult" && refused.has(message.toolCallId)) return message;
	const signed =
		target?.api === "anthropic-messages" &&
		message.role === "assistant" &&
		message.api === target.api &&
		isSigned(message);
	const map =
		message.role === "toolResult" && editTools.has(message.toolName)
			? defusers.editResults.defuse
			: defusers.content.defuse;
	let shown = message;
	if (typeof message.content === "string") {
		const content = map(message.content);
		if (content !== message.content) shown = { ...message, content } as Message;
	} else {
		let changed = false;
		const content = message.content.map(block => {
			if (block.type === "text") {
				const text = signed ? writtenText(block, map) : map(block.text);
				if (text === block.text) return block;
				changed = true;
				return { ...block, text };
			}
			if (block.type === "toolCall") {
				if (isRefused(block)) return block;
				const callMap = editTools.has(block.name) ? defusers.editCalls.defuse : map;
				const args = transformValue(block.arguments, callMap) as typeof block.arguments;
				if (args === block.arguments) return block;
				changed = true;
				return { ...block, arguments: args };
			}
			if (block.type === "thinking" && defusers.thinking) {
				const thinking = map(block.thinking);
				if (thinking === block.thinking) return block;
				changed = true;
				return { ...block, thinking };
			}
			return block;
		});
		if (changed) shown = { ...message, content } as Message;
	}
	return shown;
}

/** `list` with `map` applied to each entry; `list` itself when nothing changed. */
function mapChanged<T>(list: readonly T[], map: (entry: T) => T): readonly T[] {
	let out: T[] | undefined;
	for (let index = 0; index < list.length; index++) {
		const entry = list[index]!;
		const mapped = map(entry);
		if (out) out.push(mapped);
		else if (mapped !== entry) {
			out = list.slice(0, index);
			out.push(mapped);
		}
	}
	return out ?? list;
}

/** `messages` of an in-band request defused, ahead of their rewrite into `dialect`'s text. */
export function defuseInbandMessages(
	messages: readonly Message[],
	dialect: Dialect,
	model?: Model<Api>,
	tools?: readonly Tool[],
): readonly Message[] {
	const editTools = editPayloadTools(tools);
	const defusers = defusersFor(model, dialect, editTools.size > 0)!;
	const refused = refusedCalls(messages);
	return mapChanged(messages, message => defuseMessage(message, defusers, editTools, refused));
}

/** The system prompt of an in-band request: `base` defused, then the dialect's own `instructions`, live. */
export function inbandSystemPrompt(
	base: readonly string[],
	instructions: string,
	dialect: Dialect,
	model?: Model<Api>,
): string[] {
	// The dialect's own instructions spell its syntax live, but never as tokens a DeepSeek encoder would read.
	const shown = model && readsEncoderTokens(model) ? breakEncoderTokens(instructions) : instructions;
	return [...base.map(defusersFor(model, dialect)!.instructions.defuse), shown];
}

/**
 * `value` with the defusing of what the model copied into it undone: the
 * arguments of a call an in-band reply made, or reply text that becomes a call
 * argument after the stream (a recovered edit payload). For an edit payload
 * (`editPayload`: arguments of a {@link Tool.editPayload} tool) a copied edit
 * header stays defused: the payload's parser reads it as text.
 */
export function restoreToolMarkup<T>(
	value: T,
	model: Model<Api> | undefined,
	dialect?: Dialect,
	editPayload = false,
): T {
	const defusers = defusersFor(model, dialect, editPayload);
	const restore = (editPayload ? defusers?.editCalls : defusers?.content)?.restore;
	return restore ? (transformValue(value, restore) as T) : value;
}

/**
 * Restore `message`'s visible text, so nothing defused is stored or shown. Only
 * once every recovery that reads that text has run: restored markup is live again.
 * A signed Anthropic Messages reply records what was restored, to be replayed as written.
 */
export function restoreReplyText(
	message: AssistantMessage,
	model: Model<Api>,
	dialect?: Dialect,
	/** Whether the request offered a {@link Tool.editPayload} tool, so its edit headers were defused too. */
	editPayload = false,
): void {
	const restore = defusersFor(model, dialect, editPayload)?.content.restore;
	if (!restore) return;
	const signed = !dialect && model.api === "anthropic-messages" && isSigned(message);
	for (const block of message.content) {
		if (block.type !== "text") continue;
		const written = block.text;
		block.text = restore(written);
		if (signed && block.text !== written) block.restoredMarkup = spacesTakenOut(written, block.text);
	}
}

/** Whether `model`'s host reads DeepSeek's special tokens out of message text (`neutralize-deepseek-special-tokens`). */
function readsEncoderTokens(model: Model<Api>): boolean {
	const compat = model.compat;
	return (
		compat !== undefined &&
		"neutralizeDeepseekSpecialTokens" in compat &&
		compat.neutralizeDeepseekSpecialTokens === true
	);
}

const ENCODER_TOKEN = new RegExp(DEEPSEEK_ENCODER_MARKUP.map(({ head, tail }) => `${head}(?=${tail})`).join("|"), "gu");

/** `text` with live encoder tokens broken; one already defused is left as it is. */
function breakEncoderTokens(text: string): string {
	return text.includes("｜") ? text.replace(ENCODER_TOKEN, head => head + ZWSP) : text;
}

/**
 * `messages` an in-band rewrite just rendered, with the special tokens it
 * spelled into them (the model's own calls in a DeepSeek dialect) broken for a
 * host whose encoder would read them. Text already defused is left as it is.
 */
export function breakRenderedEncoderTokens(messages: Message[], model: Model<Api> | undefined): Message[] {
	if (!model || !readsEncoderTokens(model)) return messages;
	const strict = breakEncoderTokens;
	return messages.map(message => {
		if (typeof message.content === "string") return { ...message, content: strict(message.content) } as Message;
		const content = message.content.map(block =>
			block.type === "text" ? { ...block, text: strict(block.text) } : block,
		);
		return { ...message, content } as Message;
	});
}

/** A request as it is sent, and the defusers its reply is restored with when anything was defused. */
interface DefusedRequest {
	readonly wire: Context;
	readonly defusers?: RequestDefusers;
	readonly editTools: ReadonlySet<string>;
}

function defuseRequest(model: Model<Api>, context: Context): DefusedRequest {
	const editTools = editPayloadTools(context.tools);
	const defusers = context.markupDefused ? undefined : defusersFor(model, undefined, editTools.size > 0);
	if (!defusers) return { wire: context, editTools };
	const systemPrompt = context.systemPrompt && mapChanged(context.systemPrompt, defusers.instructions.defuse);
	const refused = refusedCalls(context.messages);
	const messages = mapChanged(context.messages, message =>
		defuseMessage(message, defusers, editTools, refused, model),
	);
	// Shown nothing defused, the model can copy nothing that needs restoring.
	if (systemPrompt === context.systemPrompt && messages === context.messages) {
		return { wire: { ...context, markupDefused: true }, editTools };
	}
	return {
		wire: {
			...context,
			systemPrompt: systemPrompt && [...systemPrompt],
			messages: [...messages],
			markupDefused: true,
		},
		defusers,
		editTools,
	};
}

/**
 * `context` as {@link withDefusedToolMarkup} sends it to `model`. A request body
 * serialized outside the stream (remote compaction) defuses through this, so it
 * replays the prefix the turns before it sent.
 */
export function defuseToolMarkup(model: Model<Api>, context: Context): Context {
	return defuseRequest(model, context).wire;
}

/**
 * Run `dispatch` on `context` with its markup defused, restoring it in the
 * arguments of the calls the reply makes. A request already defused, or one
 * whose reply is taken as written, dispatches as it is.
 */
export function withDefusedToolMarkup(
	model: Model<Api>,
	context: Context,
	dispatch: (context: Context) => AssistantMessageEventStream,
): AssistantMessageEventStream {
	const { wire, defusers, editTools } = defuseRequest(model, context);
	if (!defusers) return dispatch(wire);
	const { content, editCalls } = defusers;
	const inner = dispatch(wire);
	// A block is shared by its end event and the final message, and only one space per opener may come out.
	const restored = new WeakSet<ToolCall>();
	const restoreCall = (block: ToolCall): void => {
		if (restored.has(block)) return;
		restored.add(block);
		const restore = editTools.has(block.name) ? editCalls.restore : content.restore;
		const previousArgs = block.arguments;
		const restoredArgs = transformValue(previousArgs, restore) as ToolCall["arguments"];
		copyTruncatedToolCallArguments(restoredArgs, previousArgs);
		block.arguments = restoredArgs;
	};
	const restoreCalls = (message: AssistantMessage): void => {
		for (const block of message.content) {
			if (block.type === "toolCall") restoreCall(block);
		}
	};
	const out = new AssistantMessageEventStream();
	void (async () => {
		try {
			for await (const event of inner) {
				if (event.type === "toolcall_end") restoreCall(event.toolCall);
				else if (event.type === "done") restoreCalls(event.message);
				else if (event.type === "error") restoreCalls(event.error);
				out.push(event);
			}
			if (!out.done) {
				const result = await inner.result();
				restoreCalls(result);
				out.end(result);
			}
		} catch (err) {
			if (!out.done) out.fail(err);
		}
	})();
	return out;
}
