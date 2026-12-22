/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The extension link browser: the session's replies on the alternate screen, so extension links (registered link
 * schemes) that scrolled into the terminal's history can still be picked. The terminal draws the replies' prose
 * with each link label tagged (type the tag or click the label), scrolled by keys and wheel, opening at the bottom;
 * Tern (which clicks such links in the transcript itself) gets a card listing them. Terminal look:
 * `omp.overlay.linkBrowser` (`src/ui/styles/pickers/link-browser.ts`).
 */
import { computed, type JSXNode, type KeyEvent, read, type Reactive, signal, type UiNode } from "@oh-my-pi/pi-tui";
import { isDirective, lexMarkdown, type Token, type Tokens } from "@oh-my-pi/pi-tui/text/markdown/lexer";
import "../../styles/pickers/link-browser";
import { type LinkBrowserTerm, linkBrowserMeasure } from "../../styles/pickers/link-browser";
import { matchesSelectCancel, selectKeyId } from "../../../config/keybindings/matchers";

/** One reply's prose (its text blocks, as the transcript draws them). */
export interface LinkReply {
	/** Stable across redraws of the same reply (its entry id). */
	readonly id: string;
	readonly text: string;
}

/** An extension link of a reply: its label and URL, in reading order. */
export interface ExtensionLink {
	readonly label: string;
	readonly url: string;
}

export interface LinkBrowserProps {
	/** The replies, oldest first; a host redrawing a reply replaces its text. */
	readonly replies: Reactive<readonly LinkReply[]>;
	/** Registered extension link schemes (lowercase, without `:`). */
	readonly schemes: Reactive<readonly string[]>;
	/** Terminal rows the browser fills. */
	readonly rows: Reactive<number>;
	/** A link was picked: raise `link_activate` for `url`. */
	onActivate(url: string): void;
	onClose(): void;
}

/** The extension links of `text` in reading order (Markdown draws each as its label alone). */
export function extensionLinks(text: string, schemes: readonly string[]): ExtensionLink[] {
	const links: ExtensionLink[] = [];
	if (schemes.length === 0) return links;
	const visit = (tokens: readonly Token[] | undefined): void => {
		for (const token of tokens ?? []) {
			if (token.type === "link") {
				const link = token as Tokens.Link;
				const colon = link.href.indexOf(":");
				if (colon > 0 && schemes.includes(link.href.slice(0, colon).toLowerCase()))
					links.push({ label: link.text, url: link.href });
				continue;
			}
			if (token.type === "code" || token.type === "codespan") continue;
			if (token.type === "table") {
				const table = token as Tokens.Table;
				for (const cell of [...table.header, ...table.rows.flat()]) visit(cell.tokens);
				continue;
			}
			if (isDirective(token)) visit(token.titleTokens);
			if ("tokens" in token && Array.isArray(token.tokens)) visit(token.tokens as Token[]);
			if (token.type === "list") visit((token as Tokens.List).items);
		}
	};
	visit(lexMarkdown(text));
	return links;
}

/** Whether any reply draws an extension link (the host opens the browser only then). */
export function hasExtensionLinks(replies: readonly LinkReply[], schemes: readonly string[]): boolean {
	return replies.some(reply => extensionLinks(reply.text, schemes).length > 0);
}

/** The extension link browser. */
export function LinkBrowser(props: LinkBrowserProps): JSXNode {
	/** First body row shown; Infinity: the bottom. */
	const offset = signal(Number.POSITIVE_INFINITY);
	/** Tag letters typed so far. */
	const typed = signal("");
	let sheet: UiNode | undefined;

	const measure = () => (sheet ? linkBrowserMeasure(sheet) : undefined);

	/** Scroll by `delta` rows from where the last paint showed the body. */
	const scroll = (delta: number | "top" | "bottom"): void => {
		const max = measure()?.max ?? 0;
		const from = Math.min(offset(), max);
		offset.set(delta === "top" ? 0 : delta === "bottom" ? max : Math.max(0, Math.min(max, from + delta)));
	};

	const onKey = (key: KeyEvent): boolean => {
		if (key.kind === "release") return false;
		if (matchesSelectCancel(key)) {
			props.onClose();
			return true;
		}
		const shown = measure();
		const page = Math.max(1, (shown?.visible ?? 1) - 1);
		const moves: Record<string, number | "top" | "bottom"> = {
			up: -1,
			down: 1,
			pageUp: -page,
			pageDown: page,
			home: "top",
			end: "bottom",
		};
		const move = moves[selectKeyId(key)];
		if (move !== undefined) scroll(move);
		else if (/^[a-z]$/.test(key.id) && shown && !shown.crowded) {
			const next = typed() + key.id;
			const matching = shown.tags.filter(hint => hint.tag.startsWith(next));
			const picked = matching.length === 1 && matching[0]!.tag === next ? matching[0] : undefined;
			typed.set(matching.length === 0 || picked ? "" : next);
			if (picked) props.onActivate(picked.url);
		}
		return true;
	};

	const links = computed(() => {
		const schemes = read(props.schemes);
		return read(props.replies).flatMap(reply => extensionLinks(reply.text, schemes));
	});
	/** Pick link `item` (its index among every reply's extension links). */
	const activate = (item: string): void => {
		const link = links()[Number(item)];
		if (link) props.onActivate(link.url);
	};

	const term = computed((): LinkBrowserTerm => ({
		role: "omp.overlay.linkBrowser",
		replies: read(props.replies).map(reply => reply.text),
		schemes: read(props.schemes),
		offset: offset(),
		typed: typed(),
		height: read(props.rows),
	}));

	return (
		<card
			role="omp.overlay.linkBrowser"
			head="Extension links"
			term={term}
			ref={node => {
				sheet = node;
			}}
			onKey={onKey}
			onAction={(act, event) => {
				if (act === "scroll") scroll(Number(event.value) || 0);
				else if (act === "pick" && event.value) props.onActivate(event.value);
			}}
			onActivate={activate}
			onSelect={activate}
		>
			<text
				key="note"
				spans={[{ s: "muted", t: "Pick an extension link anywhere in the transcript" }]}
				wrap="word"
			/>
			<list key="links" actions={{ click: "activate" }} empty={[{ s: "muted", t: "No extension links" }]}>
				{() =>
					links().map((link, index) => (
						<item key={String(index)} label={link.label} detail={[{ s: "dim", t: link.url }]} />
					))
				}
			</list>
		</card>
	);
}
