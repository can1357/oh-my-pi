import { asRecord, isRecord, logger, tryParseJson } from "@oh-my-pi/pi-utils";
import { callMCP } from "../mcp/json-rpc";
import type { ExaSearchResponse, MCPTool } from "./types";

function isMcpTool(value: unknown): value is MCPTool {
	if (!isRecord(value)) return false;
	return (
		typeof value.name === "string" &&
		(value.description === undefined || typeof value.description === "string") &&
		isRecord(value.inputSchema)
	);
}

function toolsFromMcpResult(result: unknown): MCPTool[] {
	if (!isRecord(result) || !Array.isArray(result.tools)) return [];
	return result.tools.filter(isMcpTool);
}

function isSearchResponse(data: unknown): data is ExaSearchResponse {
	return (
		typeof data === "object" &&
		data !== null &&
		("results" in data || "statuses" in data || "costDollars" in data || "searchTime" in data)
	);
}

/**
 * Normalize tools/call payloads across MCP servers.
 *
 * Exa currently returns different shapes depending on deployment/environment:
 * - direct payload in result
 * - structured payload under result.structuredContent / result.data / result.result
 * - JSON payload embedded as text in result.content[]
 */
export function normalizeMcpToolPayload(payload: unknown): unknown {
	const candidates: unknown[] = [];
	const root = asRecord(payload);

	if (root) {
		if (root.structuredContent !== undefined) candidates.push(root.structuredContent);
		if (root.data !== undefined) candidates.push(root.data);
		if (root.result !== undefined) candidates.push(root.result);
		candidates.push(root);

		const content = root.content;
		if (Array.isArray(content)) {
			for (const item of content) {
				const part = asRecord(item);
				if (!part) continue;
				const text = part.text;
				if (typeof text !== "string" || text.trim().length === 0) continue;
				const parsed = tryParseJson(text);
				if (parsed !== null) candidates.push(parsed);
			}
		}
	} else {
		candidates.push(payload);
	}

	for (const candidate of candidates) {
		if (isSearchResponse(candidate)) {
			return candidate;
		}
	}

	return payload;
}

/** Fetch available tools from Exa MCP */
export async function fetchExaTools(apiKey: string | null, toolNames: string[]): Promise<MCPTool[]> {
	const params = new URLSearchParams();
	if (apiKey) params.set("exaApiKey", apiKey);
	params.set("toolNames", toolNames.join(","));
	const url = `https://mcp.exa.ai/mcp?${params.toString()}`;
	const response = await callMCP(url, "tools/list");

	if (response.error) {
		logger.error("MCP tools/list error", { toolNames, error: response.error });
		throw new Error(`MCP error: ${response.error.message}`);
	}

	return toolsFromMcpResult(response.result);
}
