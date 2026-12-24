/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Collaboration blocks: a guest's prompt as a user bubble headed by its
 * sender, and the join link with its QR code.
 *
 * Terminal looks: `src/ui/styles/figures/collab.ts`.
 */
import { sanitizeText } from "@oh-my-pi/pi-utils";
import { computed, type JSXNode, type Reactive, read } from "@oh-my-pi/pi-tui";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { SecretObfuscator } from "../../../secrets/obfuscator";
import { providerTextView } from "../provider-text";
import { encodeQr, qrHalfBlocks } from "./qr";

/** A collab guest's prompt as the session records it (`customType: "collab"`). */
export interface CollabPromptMessage {
	readonly content: string | readonly { readonly type: string; readonly text?: string }[];
	readonly details?: { readonly from?: string };
}

/** Terminal facts of a collab prompt card. */
export type CollabPromptTerm = {
	readonly sender: string;
};

/** A guest's prompt: `«sender» ›` over the prompt's Markdown (text parts only). */
export function CollabPrompt(props: {
	readonly message: CollabPromptMessage;
	readonly obfuscator?: () => SecretObfuscator | undefined;
	/** Name of the chat topic the prompt belongs to, for a host that marks topics. */
	readonly topic?: Reactive<string | undefined>;
}): JSXNode {
	const message = props.message;
	const sender = sanitizeText(message.details?.from ?? "").trim() || "guest";
	const text =
		typeof message.content === "string"
			? message.content
			: message.content.map(part => (part.type === "text" ? (part.text ?? "") : "")).join("");
	const view = providerTextView(text, props.obfuscator?.());
	const term: CollabPromptTerm = { sender };
	// Compared by value: a new grouping describes again only the prompts whose topic changed.
	const topic = computed(() => read(props.topic));
	return (
		<card
			role="omp.user.collab"
			chatPart="prompt"
			tone="user"
			topic={topic}
			head={[{ t: `«${sender}» ›`, s: "accent strong" }]}
			term={term}
		>
			<md text={view?.text ?? text} marks={view?.marks} term={view && { chips: view.termChips }} />
		</card>
	);
}

/** Terminal facts of a collab QR block: the symbol drawn dark-on-light. */
export type CollabQrTerm = {
	readonly url: string;
	readonly rows: readonly string[];
};

/** The join link as a QR code (error correction M) under the link. */
export function CollabQrCode(props: {
	readonly url: string;
	/** The terminal's appearance (default: the active theme's): a dark one inks the light modules natively. */
	readonly dark?: Reactive<boolean>;
}): JSXNode {
	const symbol = encodeQr(props.url, "M");
	const term: CollabQrTerm = { url: props.url, rows: qrHalfBlocks(symbol, "dark") };
	const native = computed(() =>
		qrHalfBlocks(symbol, (props.dark === undefined ? currentTheme().dark : read(props.dark)) ? "light" : "dark").join(
			"\n",
		),
	);
	return (
		<col role="omp.collab.qrcode" term={term}>
			<text spans={[{ t: props.url.replace(/^https?:\/\//, ""), s: "accent link", href: props.url }]} wrap="none" />
			<code text={native} lang="text" wrap={false} />
		</col>
	);
}
