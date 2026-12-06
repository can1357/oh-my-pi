import { expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { type AgentTool, validateAgentToolArguments } from "@oh-my-pi/pi-agent-core";
import { isRecord } from "@oh-my-pi/pi-utils";

it("hands a lenient tool its failed call with the missing path filled from its alias and JSON containers decoded", () => {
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
	// Nothing the model sent is dropped: `file_path` stays beside the filled `path`.
	expect(args).toEqual({ file_path: "a.md", path: "a.md", items: ["x", "y"] });
});

it("runs an open-schema tool's valid call with the operation its own keys select", async () => {
	// MCP-style: `path` is optional and unknown keys pass through, so `{file}` is a
	// valid call, and this server reads `file` as a different operation than `path`.
	const tool: AgentTool = {
		name: "files",
		label: "files",
		description: "files",
		parameters: { type: "object", properties: { path: { type: "string" } }, additionalProperties: true },
		execute: async (_id, params) => ({
			content: [{ type: "text", text: isRecord(params) && params.path !== undefined ? "read" : "attach" }],
		}),
	};
	const args = validateAgentToolArguments(tool, {
		type: "toolCall",
		id: "call",
		name: "files",
		arguments: { file: "report" },
	});
	const result = await tool.execute("call", args);
	expect(result.content).toEqual([{ type: "text", text: "attach" }]);
});
