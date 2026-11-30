import { expect, it } from "bun:test";
import { getPrompt, listPrompts, serverSupportsPrompts } from "@oh-my-pi/pi-coding-agent/mcp/client";
import type { MCPGetPromptResult, MCPPromptsListResult } from "@oh-my-pi/pi-coding-agent/mcp/types";
import { createMockConnection, createMockTransport } from "./mcp-test-utils";

it("does not list when prompts are unsupported", async () => {
	const capabilities = { tools: {} };
	expect(serverSupportsPrompts(capabilities)).toBe(false);
	expect(await listPrompts(createMockConnection(capabilities, createMockTransport(new Map())))).toEqual([]);
});

it("paginates prompts and caches the complete list", async () => {
	const first = { name: "greet" };
	const second = { name: "review" };
	const pages: MCPPromptsListResult[] = [{ prompts: [first], nextCursor: "next" }, { prompts: [second] }];
	const transport = createMockTransport(new Map([["prompts/list", pages]]));
	const conn = createMockConnection({ prompts: {} }, transport);
	const prompts = await listPrompts(conn);
	expect(prompts).toEqual([first, second]);
	expect(conn.prompts).toBe(prompts);
	expect(await listPrompts(conn)).toBe(prompts);
});

const args = { code: "const x = 1" };
it.each([
	["missing", undefined, { name: "review" }],
	["empty", {}, { name: "review" }],
	["provided", args, { name: "review", arguments: args }],
] as const)("gets a prompt with %s arguments", async (_name, args, expected) => {
	const reply: MCPGetPromptResult = { messages: [{ role: "user", content: { type: "text", text: "Hello!" } }] };
	let params: Record<string, unknown> | undefined;
	const transport = createMockTransport(new Map([["prompts/get", [reply]]]), (_method, value) => {
		params = value;
	});
	expect(await getPrompt(createMockConnection({ prompts: {} }, transport), "review", args)).toEqual(reply);
	expect(params).toEqual(expected);
});
