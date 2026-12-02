import { expect, it } from "bun:test";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import {
	createSnapcompactSavingsRecorder,
	readSnapcompactSavingsJournal,
} from "@oh-my-pi/pi-coding-agent/session/snapcompact-savings-journal";
import { TempDir } from "@oh-my-pi/pi-utils";

function model() {
	const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!bundled) throw new Error("Missing bundled journal fixture model");
	return bundled;
}

it("records attributed savings once per tool result, even if later requests re-image it", async () => {
	using dir = TempDir.createSync("@omp-snapcompact-journal-");
	const journal = dir.join("savings.jsonl");
	const session = dir.join("session.jsonl");
	const selected = model();
	const record = createSnapcompactSavingsRecorder(() => session, journal);
	await record([{ toolCallId: "call_1", savedTokens: 5000 }], selected);
	await record(
		[
			{ toolCallId: "call_1", savedTokens: 5000 },
			{ toolCallId: "call_2", savedTokens: 4000 },
		],
		selected,
	);

	const attribution = { session, provider: selected.provider, model: selected.id, ts: expect.any(Number) };
	expect(await readSnapcompactSavingsJournal(journal)).toMatchObject([
		{ ...attribution, toolCallId: "call_1", savedTokens: 5000 },
		{ ...attribution, toolCallId: "call_2", savedTokens: 4000 },
	]);
});

it("does not create a journal without a session or for non-positive savings", async () => {
	using dir = TempDir.createSync("@omp-snapcompact-journal-");
	const journal = dir.join("savings.jsonl");
	const selected = model();
	await createSnapcompactSavingsRecorder(() => null, journal)([{ toolCallId: "call_1", savedTokens: 5000 }], selected);
	await createSnapcompactSavingsRecorder(() => dir.join("session.jsonl"), journal)(
		[
			{ toolCallId: "zero", savedTokens: 0 },
			{ toolCallId: "negative", savedTokens: -10 },
		],
		selected,
	);
	expect(await Bun.file(journal).exists()).toBe(false);
	expect(await readSnapcompactSavingsJournal(journal)).toEqual([]);
});
