import { beforeAll, describe, expect, it } from "bun:test";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { MCPTool } from "@oh-my-pi/pi-coding-agent/mcp/tool-bridge";
import type { MCPToolDefinition } from "@oh-my-pi/pi-coding-agent/mcp/types";
import { formatOutputNotice, type OutputMeta } from "@oh-my-pi/pi-coding-agent/tools/output-meta-format";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { toolText } from "./helpers/tool-text";
import { createMockConnection, createMockTransport } from "./mcp-test-utils";

beforeAll(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true, cwd: process.cwd() });
}, 15_000);

function makeDefinition(): MCPToolDefinition {
	return {
		name: "search_events",
		description: "Search Sentry events",
		inputSchema: {
			type: "object",
			properties: { query: { type: "string" } },
			required: ["query"],
		},
	};
}

describe("MCP tool rendering", () => {
	it.each([
		[false, "tool.mcp", '{"ok":true}', "ok: true"],
		[true, "status.error", "Error: denied", "Error: denied"],
	] as const)("replaces the pending header when the call completes (error: %s)", (isError, icon, text, body) => {
		const connection = createMockConnection({ tools: {} }, createMockTransport(new Map()));
		const tool = new MCPTool({ ...connection, name: "sentry" }, makeDefinition());
		const rendered = toolText({
			name: tool.name,
			args: { query: "level:error" },
			result: {
				content: [{ type: "text", text }],
				details: { serverName: "sentry", mcpToolName: "search_events", isError },
				isError,
			},
			width: 160,
		});
		const symbols = currentTheme().symbols;
		expect(rendered).toContain(`${symbols.symbol(icon)} sentry/search_events`);
		expect(rendered).toContain(body);
		expect(rendered).not.toContain(symbols.symbol("status.pending"));
	});

	it("strips the spill notice from the body and surfaces the artifact link once", () => {
		const meta: OutputMeta = {
			truncation: {
				direction: "tail",
				truncatedBy: "bytes",
				totalLines: 100,
				totalBytes: 8000,
				outputLines: 4,
				outputBytes: 160,
				maxBytes: 1024,
				shownRange: { start: 97, end: 100 },
				artifactId: "7",
			},
		};
		// Mirror what the spill wrapper emits: the truncated body with the
		// LLM-facing notice appended (via formatOutputNotice) plus meta.truncation.
		const body = "event 97\nevent 98\nevent 99\nevent 100";
		const rendered = toolText({
			name: "mcp__evk_peek",
			args: {},
			result: {
				content: [{ type: "text", text: body + formatOutputNotice(meta) }],
				details: { serverName: "evk", mcpToolName: "peek", meta },
			},
			expanded: true,
			width: 160,
		});

		expect(rendered).toContain("event 97");
		expect(rendered).toContain("event 100");
		expect(rendered).toContain("local://7.log");
		// The link appears exactly once, proving the inline notice was not echoed twice.
		expect(rendered.split("local://7.log").length - 1).toBe(1);
	});
});
