import { expect, it } from "bun:test";
import { embeddingFailureNotifier, MNEMOPI_NOTICE_SOURCE } from "@oh-my-pi/pi-coding-agent/mnemopi/embedding-notice";

const baseUrl = "https://embeddings.example.com/v1";
const model = "embed-model";

it("deduplicates repeat embedding failures but surfaces a new status or failure reason", () => {
	const notices: Array<[string, string, string | undefined]> = [];
	const notify = embeddingFailureNotifier({
		emitNotice: (level, message, source) => notices.push([level, message, source]),
	});
	const unauthorized = { baseUrl, model, status: 401, message: "The credential is invalid\n\tor expired." };
	const timeout = { baseUrl, model, message: "The operation timed out." };
	for (const failure of [
		unauthorized,
		unauthorized,
		timeout,
		timeout,
		{ ...timeout, message: "Missing embeddings" },
	]) {
		notify(failure);
	}
	expect(notices).toEqual([
		["warning", expect.stringContaining(`HTTP 401 from ${baseUrl}, model ${model}`), MNEMOPI_NOTICE_SOURCE],
		["warning", expect.stringContaining("The operation timed out."), MNEMOPI_NOTICE_SOURCE],
		["warning", expect.stringContaining("Missing embeddings"), MNEMOPI_NOTICE_SOURCE],
	]);
	expect(notices[0][1]).toContain("recall falls back to keyword search: The credential is invalid or expired.");
});

it("strips credentials and terminal controls from notices emitted to stdout or stderr", () => {
	const messages: string[] = [];
	const notify = embeddingFailureNotifier({ emitNotice: (_level, message) => messages.push(message) });
	notify({
		baseUrl: "https://alice:hunter2@embeddings.example.com/v1?api_key=sk-live-1234567890ab",
		model: "test\u001b[2Jmodel\nWarning: forged",
		status: 401,
		message: "Incorrect API key provided: sk-proj-abcdef1234567890",
	});
	expect(messages).toHaveLength(1);
	expect(messages[0]).toContain("embeddings.example.com/v1");
	expect(messages[0]).not.toMatch(/alice|hunter2|sk-live-1234567890ab|sk-proj-abcdef1234567890|\u001b|\n/);
});
