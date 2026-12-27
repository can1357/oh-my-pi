/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Framed extension and hook messages: a card headed by the message's type
 * with its text as Markdown, or whatever the extension's renderer returns.
 *
 * - The renderer is asked again whenever the expansion changes; when it
 *   returns nothing or throws, the card shows (a broken renderer must not
 *   hide its persisted message).
 * - With `collapseAfterLines`, the card is collapsible and clamps the body
 *   while collapsed.
 * - `/live` delegations show as a compact callout; the user's finished spoken
 *   turn ({@link SpokenTurnBlock}) reads as a right-aligned bubble.
 *
 * Terminal look: `omp.custom*` / `omp.hook` (`src/ui/styles/messages/frame.ts`).
 */
import { computed, type JSXNode, type Reactive, untrack } from "@oh-my-pi/pi-tui";
import { replaceTabs } from "@oh-my-pi/pi-tui/text/width";
import type { TspTone } from "@oh-my-pi/pi-wire";
import { LIVE_DELEGATION_MESSAGE_TYPE } from "../../../session/transcript/messages";
import type { SecretObfuscator } from "../../../secrets/obfuscator";
import { cardExpansion } from "../expansion";
import { providerDisplayText, providerMarkdown } from "../provider-text";

/** The message a frame shows. */
export interface FramedMessage {
	readonly customType: string;
	readonly content:
		| string
		| readonly ({ readonly type: string; readonly text?: string } | { readonly type: string })[];
}

/** An extension's renderer: nodes for the message, or undefined for the default card. */
export type FrameRenderer = (expanded: boolean) => JSXNode | undefined;

/** How a framed message is presented. */
export interface MessageFrameProps {
	readonly message: FramedMessage;
	readonly role: string;
	/** Symbol key of the glyph before the type in the terminal header (`icon.package`). */
	readonly icon?: string;
	/** A literal glyph before the type (instead of `icon`). */
	readonly glyph?: string;
	/** Theme color of the outline (default `borderMuted`). */
	readonly borderColor?: string;
	/** Clamp the body to this many lines while collapsed (and make the card collapsible). */
	readonly collapseAfterLines?: number;
	readonly renderer?: FrameRenderer;
	/** Names the secrets of the text omp draws itself; a renderer's nodes stay as they are. */
	readonly obfuscator?: () => SecretObfuscator | undefined;
	readonly expanded: Reactive<boolean>;
	readonly onToggle?: (expanded: boolean) => void;
}

const BORDER_TONE: Readonly<Record<string, TspTone>> = {
	border: "neutral",
	borderAccent: "accent",
	accent: "accent",
	userMessageText: "user",
	borderMuted: "muted",
	muted: "muted",
	dim: "muted",
	success: "success",
	error: "error",
	warning: "warning",
};

/** The text parts of a message's content, one per line. */
export function messageText(content: FramedMessage["content"]): string {
	if (typeof content === "string") return content;
	return content
		.flatMap(part => (part.type === "text" && "text" in part && typeof part.text === "string" ? [part.text] : []))
		.join("\n");
}

/** A framed message. */
export function MessageFrame(props: MessageFrameProps): JSXNode {
	const { expanded, toggle } = cardExpansion(props.expanded, props.onToggle);
	const rendered = computed(() => {
		const renderer = props.renderer;
		if (!renderer) return undefined;
		const open = expanded();
		return untrack(() => {
			try {
				return renderer(open) ?? undefined;
			} catch {
				return undefined;
			}
		});
	});
	const text = messageText(props.message.content);
	const collapse = props.collapseAfterLines;
	const tag = props.message.customType;
	return () => {
		const custom = rendered();
		if (custom !== undefined) {
			return untrack(() => (
				<col role={props.role} onToggle={toggle}>
					{custom}
				</col>
			));
		}
		return untrack(() => (
			<card
				role={props.role}
				tone={props.borderColor ? BORDER_TONE[props.borderColor] : undefined}
				head={[{ t: tag, s: "customMessageLabel strong" }]}
				collapsible={collapse !== undefined}
				collapsed={() => (collapse !== undefined ? !expanded() : undefined)}
				preview={collapse !== undefined ? { lines: collapse } : undefined}
				term={() => ({
					glyph: props.glyph,
					icon: props.icon,
					tag,
					border: props.borderColor ?? "borderMuted",
					collapseAfterLines: collapse,
				})}
				onToggle={toggle}
			>
				<md {...providerMarkdown(text, props.obfuscator?.())} />
			</card>
		));
	};
}

/** An extension's custom message (`custom` role; legacy hook messages and live delegations included). */
export function CustomMessageBlock(props: {
	message: FramedMessage & { readonly role?: string };
	expanded: Reactive<boolean>;
	renderer?: FrameRenderer;
	obfuscator?: () => SecretObfuscator | undefined;
	onToggle?: (expanded: boolean) => void;
}): JSXNode {
	if (props.message.customType === LIVE_DELEGATION_MESSAGE_TYPE) {
		const text = providerDisplayText(replaceTabs(messageText(props.message.content)), props.obfuscator?.());
		return (
			<col role="omp.custom.delegation">
				<text
					key="request"
					wrap="word"
					spans={[
						{ t: "Delegated to agent · ", s: "muted strong" },
						{ t: text, s: "muted em" },
					]}
				/>
			</col>
		);
	}
	const hook = props.message.role === "hookMessage";
	return (
		<MessageFrame
			message={props.message}
			role={hook ? "omp.hook" : "omp.custom"}
			icon={hook ? "icon.extensionHook" : "icon.package"}
			renderer={props.renderer}
			obfuscator={props.obfuscator}
			expanded={props.expanded}
			onToggle={props.onToggle}
		/>
	);
}

/** What the user said in a `/live` call, shown in a right-aligned bubble once final. */
export function SpokenTurnBlock(props: { text: string }): JSXNode {
	return (
		<row role="omp.user.spoken" justify="end">
			<text wrap="word" spans={[{ t: replaceTabs(props.text), s: "customMessageLabel em" }]} />
		</row>
	);
}

/** Lines of a hook message's body shown before the fold while collapsed. */
const HOOK_COLLAPSED_LINES = 5;

/** A hook's message. */
export function HookMessageBlock(props: {
	message: FramedMessage;
	expanded: Reactive<boolean>;
	renderer?: FrameRenderer;
	obfuscator?: () => SecretObfuscator | undefined;
	onToggle?: (expanded: boolean) => void;
}): JSXNode {
	return (
		<MessageFrame
			message={props.message}
			role="omp.hook"
			collapseAfterLines={HOOK_COLLAPSED_LINES}
			renderer={props.renderer}
			obfuscator={props.obfuscator}
			expanded={props.expanded}
			onToggle={props.onToggle}
		/>
	);
}
