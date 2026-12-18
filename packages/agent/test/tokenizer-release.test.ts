/**
 * A Tokenizer's native message counter holds its JS hooks as GC roots for as
 * long as the counter lives, and the Tokenizer holds the counter. Every session
 * and subagent builds Tokenizers, so one that outlived its owner would stay in
 * memory, with its caches, for the rest of the process.
 */
import { expect, test } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Tokenizer } from "../src/tokenizer";
import type { AgentMessage } from "../src/types";

const TOKENIZERS = 8;

/** Text plus an image block, so counting it runs the counter's image hook. */
const MESSAGE: AgentMessage = {
	role: "user",
	content: [
		{ type: "text", text: "What does this screenshot show?" },
		{ type: "image", data: "A".repeat(4_000), mimeType: "image/png" },
	],
	timestamp: 0,
};

function bundled(provider: string, id: string): Model {
	const model = getBundledModel(provider, id);
	if (!model) throw new Error(`Expected bundled ${provider}/${id}`);
	return model;
}

/** Builds Tokenizers for `model` and counts with each; kept out of the test body so no strong local binding survives. */
function countedTokenizerRefs(model: Model | null): WeakRef<Tokenizer>[] {
	const refs: WeakRef<Tokenizer>[] = [];
	for (let i = 0; i < TOKENIZERS; i++) {
		const tokenizer = new Tokenizer(model);
		tokenizer.countMessage(MESSAGE);
		refs.push(new WeakRef(tokenizer));
	}
	return refs;
}

/**
 * How many of `refs`' targets survive full collections across a few event-loop turns. Bun's conservative stack
 * scan can pin the most recently dropped object in a stale native stack slot (deterministically so on Windows),
 * so a caller settles several targets and tolerates one survivor, as `coding-agent`'s test `liveAfterGc` does.
 */
async function liveAfterGc(refs: WeakRef<object>[]): Promise<number> {
	let live = refs.length;
	for (let turn = 0; turn < 20 && live > 0; turn++) {
		// A WeakRef target stays alive until the task that dereferenced it ends; a zero-length sleep ends
		// that task (no wall-clock wait; fake timers cannot end a task).
		await Bun.sleep(0);
		Bun.gc(true);
		live = refs.filter(ref => ref.deref() !== undefined).length;
	}
	return live;
}

test.each([
	["no model", null],
	["a Claude model", bundled("anthropic", "claude-opus-5-5")],
	["an OpenAI model", bundled("openai", "gpt-5.6")],
] as const)("collects a Tokenizer for %s once nobody holds it", async (_case, model) => {
	// One survivor is allowed: the conservative stack scan can pin the last object dropped.
	expect(await liveAfterGc(countedTokenizerRefs(model))).toBeLessThanOrEqual(1);
});
