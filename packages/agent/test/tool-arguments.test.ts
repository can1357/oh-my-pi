import { expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { type AgentTool, validateAgentToolArguments } from "@oh-my-pi/pi-agent-core";

it("hands a lenient tool its failed call with aliases renamed and JSON containers decoded", () => {
	// Like `todo`, the tool repairs its own schema mismatches, so they reach execute().
	const tool: AgentTool = {
		name: "notes",
		label: "notes",
		description: "notes",
		parameters: type({ op: "'append'", path: "string", "items?": type("string").array() }),
		lenientArgValidation: true,
		execute: async () => ({ content: [] }),
	};
	// `op` is missing, so validation fails.
	const args = validateAgentToolArguments(tool, {
		type: "toolCall",
		id: "call",
		name: "notes",
		arguments: { file_path: "a.md", items: '["x","y"]' },
	});
	expect(args).toEqual({ path: "a.md", items: ["x", "y"] });
});
