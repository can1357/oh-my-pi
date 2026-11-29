import { expect, test } from "bun:test";
import { readRpcInputFrames } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-input";

test("reports a bad RPC line and keeps reading commands after it (#5194)", async () => {
	const input = new Blob([
		"this is not json\n",
		`${JSON.stringify({ type: "get_state", id: "probe" })}\n`,
		`${JSON.stringify({ type: "get_messages_page", id: "page-probe", limit: 1 })}\n`,
	]).stream();
	const frames: unknown[] = [];
	const parseErrors: string[] = [];

	await readRpcInputFrames(
		input,
		frame => frames.push(frame),
		message => parseErrors.push(message),
	);

	expect(parseErrors).toHaveLength(1);
	expect(parseErrors[0]).toContain("Failed to parse command");
	expect(frames).toEqual([
		{ type: "get_state", id: "probe" },
		{ type: "get_messages_page", id: "page-probe", limit: 1 },
	]);
});
