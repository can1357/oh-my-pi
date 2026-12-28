/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * A user-invoked skill: a user-toned card headed by the skill chip (linked to
 * its SKILL.md) and the prompt's size, the user's draft always visible, and
 * the loaded skill prompt behind a disclosure.
 *
 * The terminal draws one of two layouts, chosen by where `/skill:<name>` sat
 * in the draft: a callout with a skill-colored rail when it led the draft
 * (the chip and size head it, the rest of the draft under them), or the
 * draft as a plain user bubble with the chip inline when it sat mid-prompt
 * (the callout then only holds the expanded prompt).
 *
 * Terminal look: `omp.skill` (`src/ui/styles/messages/skill.ts`).
 */
import { type JSXNode, type Reactive, read } from "@oh-my-pi/pi-tui";
import type { RichTextAtom } from "@oh-my-pi/pi-wire";
import { expandUnwrappedPastes, legacyTextToRichText, richTextToMarkdownView, richTextToSpans } from "../../../atoms";
import { buildAtomHovercard } from "../atom-hovercard";
import { skillPromptModelRichText, type SkillPromptDetails } from "../../../session/messages";
import type { GlowingKeyword } from "../../composer/magic-keywords";
import { cardExpansion } from "../expansion";
import { attachmentLinks } from "../image-links";
import { providerTextView } from "../provider-text";
import { keywordMarks } from "./user-message";

/** What a skill row shows. */
export interface SkillMessageProps {
	readonly content: string | readonly { readonly type: string; readonly text?: string }[];
	readonly details?: Partial<SkillPromptDetails>;
	/** Files of attached images by chip number − 1. */
	readonly imageLinks?: readonly (string | undefined)[];
	readonly expanded: Reactive<boolean>;
	readonly onToggle?: (expanded: boolean) => void;
	/** Magic keywords that glow in the draft (the enabled ones); none when absent. */
	readonly magicKeywords?: Reactive<readonly GlowingKeyword[]>;
}

function promptText(content: SkillMessageProps["content"]): string {
	if (typeof content === "string") return content;
	return content.flatMap(part => (part.type === "text" && part.text !== undefined ? [part.text] : [])).join("\n");
}

/** A skill invocation. */
export function SkillMessage(props: SkillMessageProps): JSXNode {
	const details = props.details;
	const name = details?.name?.trim() || "unknown";
	const token = `/skill:${name}`;
	const prompt = details?.prompt ?? (details?.args ? `${token} ${details.args}` : token);
	const skill: RichTextAtom = { type: "skill", name, path: details?.path };
	// Legacy drafts stored the selector as text. Resolve only the skill the dispatcher actually invoked.
	const richText =
		details?.richText ??
		legacyTextToRichText(prompt, {
			keepMath: true,
			skillPath: candidate => (candidate === name ? details?.path : undefined),
		});
	const prefix = richText[0];
	const startIndex = typeof prefix === "string" && /^\s*$/.test(prefix) ? 1 : 0;
	const first = richText[startIndex];
	const leading = typeof first === "object" && first.type === "skill" && first.name === name;
	const rest = leading ? richText.slice(startIndex + 1) : undefined;
	if (rest) {
		const start = rest[0];
		const end = rest[rest.length - 1];
		if (typeof start === "string") rest[0] = rest.length === 1 ? start.trim() : start.trimStart();
		if (rest.length > 1 && typeof end === "string") rest[rest.length - 1] = end.trimEnd();
	}
	const head = richTextToSpans(skill);
	const label = head[0]?.t;
	const lines =
		typeof details?.lineCount === "number"
			? `${details.lineCount} ${details.lineCount === 1 ? "line" : "lines"}`
			: undefined;
	if (lines) head.push({ t: `  ${lines}`, s: "muted" });
	const promptSource = promptText(props.content);
	const modelBody = skillPromptModelRichText(promptSource, details);
	const promptView = modelBody === undefined ? providerTextView(promptSource) : richTextToMarkdownView(modelBody);
	const text = promptView?.text ?? promptSource;
	const display = richTextToMarkdownView(expandUnwrappedPastes(attachmentLinks(rest ?? richText, props.imageLinks)), {
		hovercard: atom =>
			buildAtomHovercard(atom, {
				sourcePath:
					atom.type === "image" || atom.type === "video"
						? (atom.link ?? props.imageLinks?.[atom.n - 1])
						: undefined,
			}),
	});
	const { expanded, toggle } = cardExpansion(props.expanded, props.onToggle);
	return (
		<card
			role="omp.skill"
			tone="user"
			head={head}
			term={() => ({
				label,
				...(details?.path ? { path: details.path } : {}),
				lines,
				leading,
				draft: display.text,
				chips: display.termChips,
				prompt: text,
				promptChips: promptView?.termChips,
				expanded: expanded(),
				keywords: read(props.magicKeywords) ?? [],
			})}
		>
			{display.text && (
				<md
					text={display.text}
					marks={() => keywordMarks(display, display.marks, read(props.magicKeywords) ?? [])}
				/>
			)}
			<section
				key="prompt"
				head={[{ t: "prompt", s: "muted" }]}
				role="omp.skill.prompt"
				collapsible
				collapsed={() => !expanded()}
				onToggle={toggle}
			>
				{() => expanded() && text && <md text={text} marks={promptView?.marks} />}
			</section>
		</card>
	);
}
