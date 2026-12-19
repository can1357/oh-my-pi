import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as os from "node:os";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import type { CustomToolContext } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools/types";
import { MCPTool, PROGRESS_UPDATE_INTERVAL_MS } from "@oh-my-pi/pi-coding-agent/mcp/tool-bridge";
import type {
	MCPRequestOptions,
	MCPServerConnection,
	MCPToolCallResult,
	MCPTransport,
} from "@oh-my-pi/pi-coding-agent/mcp/types";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import type { MCPToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/mcp";
import type { MCPProgress } from "@oh-my-pi/pi-coding-agent/tools/mcp-progress";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

const definition = { name: "progress_tool", inputSchema: { type: "object" as const } };
const result: MCPToolCallResult = {
	content: [{ type: "text", text: "done" }],
	isError: true,
	structuredContent: { rows: [1], cursor: "next:opaque" },
};
let auth: AuthStorage;
let context: CustomToolContext;

beforeEach(async () => {
	auth = await AuthStorage.create(":memory:");
	context = {
		sessionManager: SessionManager.inMemory(),
		modelRegistry: new ModelRegistry(auth, undefined, { cacheDbPath: ":memory:" }),
		model: undefined,
		isIdle: () => true,
		hasQueuedMessages: () => false,
		abort: () => {},
	};
	// Progress updates are throttled; tests drive the interval instead of waiting it out.
	vi.useFakeTimers();
});

afterEach(() => {
	vi.useRealTimers();
	auth.close();
});

function connectionFor(handler: (options?: MCPRequestOptions) => MCPToolCallResult): MCPServerConnection {
	return {
		name: "progress-server",
		config: { type: "stdio", command: "fixture" },
		capabilities: { tools: {} },
		serverInfo: { name: "fixture", version: "1" },
		_source: { provider: "fixture", providerName: "Fixture", path: "/fixture", level: "native" },
		transport: {
			connected: true,
			request: (async (_method, _params, options) => handler(options)) as MCPTransport["request"],
			async notify() {},
			async close() {},
		},
	};
}

/** Report progress as a server pacing its notifications at least one update interval apart. */
function report(options: MCPRequestOptions | undefined, step: MCPProgress): void {
	options?.onProgress?.(step);
	vi.advanceTimersByTime(PROGRESS_UPDATE_INTERVAL_MS);
}

function withSteps(steps: MCPProgress[]): MCPServerConnection {
	return connectionFor(options => {
		for (const step of steps) report(options, step);
		return result;
	});
}

/** Executes `tool` once, collecting every progress partial. */
async function collect(tool: MCPTool, id = "progress") {
	const updates: AgentToolResult<MCPToolDetails>[] = [];
	const final = await tool.execute(id, {}, partial => updates.push(partial), context);
	return { final, updates, texts: updates.map(update => (update.content[0] as { text: string }).text) };
}

describe("MCP tools/call progress updates", () => {
	it("emits coalesced progress partials without changing the final result", async () => {
		const connection = withSteps([
			{ progress: 1, message: "Fetching\n\trows" },
			{ progress: 2, message: "Fetching rows" },
			{ progress: 3, total: 4, message: "Fetching rows" },
			{ progress: 4, total: 4 },
			{ progress: 5 },
		]);
		const tool = new MCPTool(connection, definition);
		const { final, updates, texts } = await collect(tool);
		const baseline = await tool.execute("no-progress", {}, undefined, context);

		expect(texts).toEqual(["Fetching rows", "Fetching rows (3/4)", "4/4", "5"]);
		expect(updates[0]?.details).toEqual({
			serverName: connection.name,
			mcpToolName: definition.name,
			provider: "fixture",
			providerName: "Fixture",
			progress: { progress: 1, message: "Fetching\n\trows" },
		});
		expect(
			updates.every(update => !Object.hasOwn(update, "isError") && !Object.hasOwn(update.details!, "isError")),
		).toBe(true);
		expect(final).toEqual(baseline);
		expect(final.isError).toBe(true);
		expect<unknown>(final.details?.structuredContent).toEqual(result.structuredContent);
		expect(final.details).not.toHaveProperty("progress");
		// Coalescing belongs to one execute call, not to the reusable tool instance.
		expect((await collect(tool, "next")).updates).toHaveLength(4);
	});

	it("caps and sanitizes a multiline server message in the partial's text, keeping the count", async () => {
		const message = `first\n\t${"x".repeat(400)}`;
		const { texts } = await collect(
			new MCPTool(
				withSteps([
					{ progress: 1, message },
					{ progress: 2, total: 3, message },
				]),
				definition,
			),
		);
		expect(texts).toHaveLength(2);
		for (const text of texts) {
			expect(text).toStartWith("first ");
			expect(text).not.toMatch(/[\n\t]/);
			expect(visibleWidth(text)).toBeLessThanOrEqual(200);
		}
		expect(texts[1]).toEndWith(" (2/3)");
	});

	it("shows home paths in the partial's text as ~ and keeps the raw message in details", async () => {
		const message = `Indexing ${os.homedir()}/private/repo`;
		const { texts, updates } = await collect(
			new MCPTool(withSteps([{ progress: 1, total: 2, message }]), definition),
		);
		expect(texts).toEqual(["Indexing ~/private/repo (1/2)"]);
		expect(updates[0]?.details?.progress).toEqual({ progress: 1, total: 2, message });
	});

	it.each(["auth", "connection"] as const)("retains progress on a %s retry", async failure => {
		const first = connectionFor(options => {
			report(options, { progress: 1, message: "initial" });
			if (failure === "connection") throw new Error("Transport closed");
			return {
				content: [{ type: "text", text: "authorize" }],
				isError: true,
				_meta: { "mcp/www_authenticate": ["Bearer realm=fixture"] },
			};
		});
		const next = withSteps([{ progress: 2, message: "retry" }]);
		const { texts } = await collect(new MCPTool(first, definition, async () => next));
		expect(texts).toEqual(["initial", "retry"]);
	});

	it("coalesces a progress burst to its newest step and drops one still waiting when the call ends", async () => {
		const tool = new MCPTool(
			connectionFor(options => {
				for (const progress of [1, 2, 3]) options?.onProgress?.({ progress, total: 9 });
				vi.advanceTimersByTime(PROGRESS_UPDATE_INTERVAL_MS);
				for (const progress of [4, 5]) options?.onProgress?.({ progress, total: 9 });
				return result;
			}),
			definition,
		);
		const { updates } = await collect(tool);
		vi.advanceTimersByTime(PROGRESS_UPDATE_INTERVAL_MS * 2);
		expect(updates.map(update => update.content[0])).toEqual([
			{ type: "text", text: "1/9" },
			{ type: "text", text: "3/9" },
		]);
	});
});
