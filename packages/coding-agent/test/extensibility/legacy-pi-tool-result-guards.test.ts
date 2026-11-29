import { expect, it } from "bun:test";
import * as shim from "@oh-my-pi/pi-coding-agent/extensibility/legacy-pi-coding-agent-shim";

// Issue #8161: pi-lean-ctx imports the `is<Tool>ToolResult` guards from the legacy package root.
it("narrows a tool_result event by tool name", () => {
	const guards = {
		bash: shim.isBashToolResult,
		edit: shim.isEditToolResult,
		find: shim.isFindToolResult,
		grep: shim.isGrepToolResult,
		ls: shim.isLsToolResult,
		read: shim.isReadToolResult,
		write: shim.isWriteToolResult,
	};
	for (const guardName in guards) {
		const guard = guards[guardName as keyof typeof guards];
		for (const toolName in guards) {
			const event: shim.ToolResultEvent = {
				type: "tool_result",
				toolCallId: "call-1",
				input: {},
				content: [],
				isError: false,
				toolName,
				details: undefined,
			};
			expect(guard(event)).toBe(guardName === toolName);
		}
	}
});
