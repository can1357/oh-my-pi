import { expect, it } from "bun:test";
import {
	listResources,
	listResourceTemplates,
	readResource,
	serverSupportsResourceSubscriptions,
	serverSupportsResources,
} from "@oh-my-pi/pi-coding-agent/mcp/client";
import type {
	MCPResourceReadResult,
	MCPResourcesListResult,
	MCPResourceTemplatesListResult,
} from "@oh-my-pi/pi-coding-agent/mcp/types";
import { createMockConnection, createMockTransport } from "./mcp-test-utils";

it("does not list resources or templates when resources are unsupported", async () => {
	const capabilities = { tools: {} };
	const conn = createMockConnection(capabilities, createMockTransport(new Map()));
	expect(serverSupportsResources(capabilities)).toBe(false);
	expect(await listResources(conn)).toEqual([]);
	expect(await listResourceTemplates(conn)).toEqual([]);
});

it("paginates resources and caches the complete list", async () => {
	const a = { uri: "file:///a.txt", name: "a" };
	const b = { uri: "file:///b.txt", name: "b" };
	const pages: MCPResourcesListResult[] = [{ resources: [a], nextCursor: "next" }, { resources: [b] }];
	const conn = createMockConnection({ resources: {} }, createMockTransport(new Map([["resources/list", pages]])));
	const resources = await listResources(conn);
	expect(resources).toEqual([a, b]);
	expect(conn.resources).toBe(resources);
	expect(await listResources(conn)).toBe(resources);
});

it("loads and caches resource templates", async () => {
	const page: MCPResourceTemplatesListResult = {
		resourceTemplates: [{ uriTemplate: "file:///{path}", name: "path" }],
	};
	const transport = createMockTransport(new Map([["resources/templates/list", [page]]]));
	const conn = createMockConnection({ resources: {} }, transport);
	const templates = await listResourceTemplates(conn);
	expect(templates).toEqual(page.resourceTemplates);
	expect(conn.resourceTemplates).toBe(templates);
	expect(await listResourceTemplates(conn)).toBe(templates);
});

it("reads resource contents by URI", async () => {
	const uri = "file:///a.txt";
	const reply: MCPResourceReadResult = { contents: [{ uri, mimeType: "text/plain", text: "hello" }] };
	let params: Record<string, unknown> | undefined;
	const transport = createMockTransport(new Map([["resources/read", [reply]]]), (_method, value) => {
		params = value;
	});
	expect(await readResource(createMockConnection({ resources: {} }, transport), uri)).toEqual(reply);
	expect(params).toEqual({ uri });
});

it("requires explicit subscribe support even when resources can be listed", () => {
	for (const resources of [{}, { subscribe: true }]) {
		expect(serverSupportsResources({ resources })).toBe(true);
		expect(serverSupportsResourceSubscriptions({ resources })).toBe(resources.subscribe === true);
	}
	expect(serverSupportsResourceSubscriptions({})).toBe(false);
});
