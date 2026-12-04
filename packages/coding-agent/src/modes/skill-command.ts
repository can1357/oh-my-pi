import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { ImageContent, TextContent } from "@oh-my-pi/pi-ai";
import { flattenRichText, type RichTextPart } from "@oh-my-pi/pi-wire";
import { richTextToPlainCopy } from "../atoms/format";
import { type BuiltSkillPromptMessage, getSkillSlashCommandName, parseSkillInvocation } from "../extensibility/skills";
import { type CustomMessage, SKILL_PROMPT_MESSAGE_TYPE, type SkillPromptDetails } from "../session/messages";
import type { AgentSession } from "../session/agent-session";
import type { DroppedPrompt } from "../session/agent-session-types";
import type { InteractiveModeContext } from "./types";

type SkillCommandHost = Pick<
	InteractiveModeContext,
	| "skillCommands"
	| "showError"
	| "renderOptimisticSkillMessage"
	| "clearOptimisticSkillMessage"
	| "optimisticSkillMessagePending"
	| "restoreDroppedPrompt"
> & {
	session: Pick<InteractiveModeContext["session"], "buildUserSkillPrompt" | "promptCustomMessage" | "isStreaming">;
};

type SkillPromptMessage = Pick<
	CustomMessage<SkillPromptDetails>,
	"customType" | "content" | "display" | "details" | "attribution"
> & {
	customType: typeof SKILL_PROMPT_MESSAGE_TYPE;
	content: string | (TextContent | ImageContent)[];
	display: true;
	details: SkillPromptDetails;
	attribution: "user";
};

type SkillPromptOptions = {
	streamingBehavior: "steer" | "followUp";
	queueChipText: string;
};

interface InvokeSkillCommandOptions {
	propagateErrors?: boolean;
	queueOnly?: boolean;
	images?: ImageContent[];
	imageLinks?: (string | undefined)[];
	richText?: readonly RichTextPart[];
	/**
	 * Paint the built row before the awaited dispatch so a slow preflight (memory
	 * recall, `before_agent_start` hooks, auto-thinking, pre-prompt compaction)
	 * does not leave the submission invisible (issue #8895).
	 */
	optimistic?: boolean;
	/** With `queueOnly`: called with the messages the skill prompt pushed onto a queue (see `PromptOptions.onPromptQueued`). */
	onPromptQueued?: (queued: readonly AgentMessage[]) => void;
	/**
	 * If a branch drops the skill and the session hands nothing back, the caller chooses when to call `handBack`.
	 * The hand-back returns the skill ahead of any draft, after a newer submission waiting for its attachments.
	 */
	onPromptDropped?: (handBack: () => void) => void;
	/**
	 * Without `queueOnly`: prompts that must run after the skill, in order (see `PromptOptions.followUps`).
	 * If the skill fails before reaching the session, it goes back to the editor with them as one list.
	 */
	followUps?: DroppedPrompt["followUps"];
}

/** Built custom-message payload and delivery options for a `/skill:` command. */
export interface BuiltSkillCommandPrompt {
	message: SkillPromptMessage;
	options: SkillPromptOptions;
}

/** Keep attachment atoms in the draft even when images arrived through an out-of-band input. */
export function createSkillPromptMessage(built: BuiltSkillPromptMessage, images?: ImageContent[]): SkillPromptMessage {
	let details = built.details;
	if (images?.length && details.richText) {
		const slots = new Set<number>();
		const collect = (parts: readonly RichTextPart[]): void => {
			for (const part of parts) {
				if (typeof part === "string") continue;
				if (part.type === "paste") collect(flattenRichText(part.content));
				else if (part.type === "image" || part.type === "video") slots.add(part.n);
			}
		};
		collect(details.richText);
		let richText: RichTextPart[] | undefined;
		for (let n = 1; n <= images.length; n++) {
			if (slots.has(n)) continue;
			richText ??= [...details.richText];
			if (richText.length) richText.push(" ");
			richText.push({ type: "image", n });
		}
		if (richText) details = { ...details, richText };
	}
	const content: SkillPromptMessage["content"] = images?.length
		? built.message
			? [{ type: "text", text: built.message }, ...images]
			: images
		: built.message;
	return { customType: SKILL_PROMPT_MESSAGE_TYPE, content, display: true, details, attribution: "user" };
}

/** Return true when `text` invokes a registered `/skill:<name>` command. */
export function isKnownSkillCommand(ctx: SkillCommandHost, text: string, richText?: readonly RichTextPart[]): boolean {
	const parsed = parseSkillInvocation(text, richText);
	return parsed !== undefined && ctx.skillCommands.has(getSkillSlashCommandName({ name: parsed.name }));
}

/**
 * Build the user-attributed custom message for a registered `/skill:<name>` command. `context` (CLI stdin or
 * `@file` text) joins the invocation's args so the skill sees it; it never selects the skill.
 */
export async function buildSkillCommandPrompt(
	ctx: Pick<SkillCommandHost, "skillCommands"> & {
		session: Pick<SkillCommandHost["session"], "buildUserSkillPrompt">;
	},
	text: string,
	streamingBehavior: "steer" | "followUp",
	images?: ImageContent[],
	context?: string,
	richText?: readonly RichTextPart[],
): Promise<BuiltSkillCommandPrompt | undefined> {
	const parsed = parseSkillInvocation(text, richText ?? [text]);
	if (!parsed) return undefined;
	const skill = ctx.skillCommands.get(getSkillSlashCommandName({ name: parsed.name }));
	if (!skill) return undefined;

	const prefix = context?.trim();
	const input = prefix
		? {
				...parsed,
				args: parsed.args ? `${prefix}\n${parsed.args}` : prefix,
				...(parsed.argsRichText && {
					argsRichText: flattenRichText([prefix, parsed.argsRichText.length ? "\n" : "", parsed.argsRichText]),
				}),
			}
		: parsed;
	const built = await ctx.session.buildUserSkillPrompt(skill, input);
	const message = createSkillPromptMessage(built, images);
	return {
		message,
		options: {
			streamingBehavior,
			queueChipText: built.details.prompt ?? richTextToPlainCopy(built.details.richText ?? ""),
		},
	};
}

/**
 * Send a CLI prompt (positional or `-p`): a registered `/skill:<name>` in the positional text, which starts at
 * `commandStart`, runs that skill with the stdin/`@file` text before it as context. Only positional text selects a
 * skill; anything else is sent as a plain prompt.
 */
export async function submitCliPrompt(
	ctx: Pick<SkillCommandHost, "skillCommands"> & {
		session: Pick<AgentSession, "buildUserSkillPrompt" | "prompt" | "promptCustomMessage">;
	},
	text: string,
	options: { images?: ImageContent[]; streamingBehavior?: "steer" | "followUp"; commandStart?: number } = {},
): Promise<void> {
	const { commandStart = 0, ...promptOptions } = options;
	const built = await buildSkillCommandPrompt(
		ctx,
		text.slice(commandStart),
		options.streamingBehavior ?? "steer",
		options.images,
		text.slice(0, commandStart),
	);
	if (built) await ctx.session.promptCustomMessage(built.message, built.options);
	else await ctx.session.prompt(text, promptOptions);
}

/** Invoke a registered `/skill:<name>` command as a user-attributed custom message. */
export async function invokeSkillCommandFromText(
	ctx: SkillCommandHost,
	text: string,
	streamingBehavior: "steer" | "followUp",
	options?: InvokeSkillCommandOptions,
): Promise<boolean> {
	let optimistic = false;
	let reachedSession = false;
	try {
		const built = await buildSkillCommandPrompt(
			ctx,
			text,
			streamingBehavior,
			options?.images,
			undefined,
			options?.richText,
		);
		if (!built) {
			restoreUndeliveredList(ctx, text, options);
			return false;
		}
		// A branch dropped it before it reached the agent. The session hands a dropped prompt back itself only with
		// the follow-ups it holds behind it, so without them its input, as typed and with its images, goes back to the
		// editor here. A caller can delay the hand-back to keep its batch in order.
		const sessionHandsBack = !options?.queueOnly && (options?.followUps?.length ?? 0) > 0;
		const onPromptDropped = sessionHandsBack
			? undefined
			: () => {
					const dropped = { text, richText: options?.richText, images: options?.images, branchDropped: true };
					const handBack = () => ctx.restoreDroppedPrompt(dropped);
					if (options?.onPromptDropped) options.onPromptDropped(handBack);
					else handBack();
				};
		const promptOptions = options?.queueOnly
			? { ...built.options, queueOnly: true, onPromptQueued: options.onPromptQueued, onPromptDropped }
			: { ...built.options, followUps: options?.followUps, onPromptDropped };
		optimistic = options?.optimistic === true && !options?.queueOnly && !ctx.session.isStreaming;
		if (optimistic) {
			ctx.renderOptimisticSkillMessage(
				{ role: "custom", ...built.message, timestamp: Date.now() },
				{ imageLinks: options?.imageLinks },
			);
		}
		reachedSession = true;
		await ctx.session.promptCustomMessage(built.message, promptOptions);
		return true;
	} catch (err) {
		if (optimistic) ctx.clearOptimisticSkillMessage();
		if (!reachedSession) restoreUndeliveredList(ctx, text, options);
		if (options?.propagateErrors) {
			throw err;
		}
		ctx.showError(`Failed to load skill: ${err instanceof Error ? err.message : String(err)}`);
		return true;
	} finally {
		if (optimistic && ctx.optimisticSkillMessagePending) {
			// Dispatch resolved without a canonical skill message_start (aborted
			// preflight, or a streaming-race requeue): drop the pending row.
			ctx.clearOptimisticSkillMessage();
		}
	}
}

/** The session owns follow-ups it received; a list that never reached it goes back to the editor here. */
function restoreUndeliveredList(
	ctx: SkillCommandHost,
	text: string,
	options: InvokeSkillCommandOptions | undefined,
): void {
	if (!options?.followUps?.length) return;
	ctx.restoreDroppedPrompt({
		text: options.richText ? richTextToPlainCopy(options.richText) : text,
		...(options.richText && { richText: options.richText }),
		...(options.images?.length && { images: options.images }),
		followUps: options.followUps,
	});
}
