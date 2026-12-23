import type { FormBlock, FormSection, HtmlForm, SwipeCard } from "./parse";

/**
 * Where the blocks a guest draws around an `ask` question sit. A leaf module, because the web guest imports it
 * and `data.ts` pulls in the AI package types.
 */
export interface AskContextLayout {
	blocks: FormBlock[];
	/** Position in `blocks` of each section's title (by the section) and each other block (by itself). */
	indices: Map<FormBlock | FormSection, number>;
	/** The card named `cardName`, whose blocks end `blocks`. */
	card?: SwipeCard;
}

export function askContextLayout(form: HtmlForm, cardName?: string): AskContextLayout {
	const blocks: FormBlock[] = [];
	const indices = new Map<FormBlock | FormSection, number>();
	const add = (key: FormBlock | FormSection, block: FormBlock): void => {
		indices.set(key, blocks.length);
		blocks.push(block);
	};
	for (const section of form.sections) {
		if (section.title.length > 0) add(section, { kind: "text", spans: section.title, heading: true });
		for (const block of section.blocks) if (block.kind !== "field") add(block, block);
	}
	const card = cardName ? form.cards.find(candidate => candidate.name === cardName) : undefined;
	if (card) for (const block of card.blocks) if (block.kind !== "field") add(block, block);
	return { blocks, indices, card };
}

/**
 * What a guest draws around an `ask` question, in order: each section's title as a heading, then its blocks
 * besides fields, then the blocks of the card named `cardName`. `askQuestionBlock` (`data.ts`) indexes into it.
 */
export function askContextBlocks(form: HtmlForm, cardName?: string): FormBlock[] {
	return askContextLayout(form, cardName).blocks;
}
