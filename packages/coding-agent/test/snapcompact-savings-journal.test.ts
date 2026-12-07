import { expect, it } from "bun:test";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { createSnapcompactSavingsRecorder } from "@oh-my-pi/pi-coding-agent/session/snapcompact-savings-journal";
import { TempDir } from "@oh-my-pi/pi-utils";

function model() {
	const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!bundled) throw new Error("Missing bundled journal fixture model");
	return bundled;
}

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
});
