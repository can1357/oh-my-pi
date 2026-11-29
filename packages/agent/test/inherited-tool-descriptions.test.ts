import { expect, it } from "bun:test";
import { clearDialectPerTest, okTool, recordingAgent } from "./helpers/uagent2";

clearDialectPerTest();

it("sends the owner's wording only for same-schema tools, until the fork's own wording changes", async () => {
	const { agent: owner } = recordingAgent([okTool("read", "owner read"), okTool("grep", "owner grep")]);
	const { agent: fork, contexts } = recordingAgent([okTool("read", "fork read"), okTool("grep", "fork grep", true)]);
	fork.inheritToolDescriptions(owner.normalizedTools());

	await fork.prompt("first");
	fork.setTools([okTool("read", "fork read, reworded"), okTool("grep", "fork grep", true)]);
	await fork.prompt("second");

	expect(
		contexts.map(context => Object.fromEntries((context.tools ?? []).map(tool => [tool.name, tool.description]))),
	).toEqual([
		// The fork's `grep` declares an argument the owner's lacks, so it keeps its own spec.
		{ read: "owner read", grep: "fork grep" },
		// A reworded fork tool no longer matches the pin and sends its own wording.
		{ read: "fork read, reworded", grep: "fork grep" },
	]);
});
