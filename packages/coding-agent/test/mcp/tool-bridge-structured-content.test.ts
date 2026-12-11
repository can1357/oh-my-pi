import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { AgentTool, AgentToolContext } from "@oh-my-pi/pi-agent-core";
import type { MCPToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/mcp";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { TempDir } from "@oh-my-pi/pi-utils";
import { resetSettingsForTest, Settings } from "../../src/config/settings";
import { bridgeValueFromToolResult } from "../../src/eval/js/tool-bridge";
import { createToolCommandHandler } from "../../src/exec/tool-command-host";
import type { CustomToolContext, CustomToolResult } from "../../src/extensibility/custom-tools/types";
import { CustomToolAdapter } from "../../src/extensibility/custom-tools/wrapper";
import { MCPTool } from "../../src/mcp/tool-bridge";
import type { MCPServerConnection, MCPToolCallParams, MCPToolCallResult } from "../../src/mcp/types";
import { SessionManager } from "../../src/session/session-manager";
import { wrapToolWithMetaNotice } from "../../src/tools/output-meta";
import { createToolCommandState } from "../../src/tools/registry";
import { toolText } from "../helpers/tool-text";
import { fileToolSession } from "../helpers/Ucodingagen26";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

function toolFor(result: MCPToolCallResult | ((params: MCPToolCallParams) => MCPToolCallResult)): MCPTool {
	const connection = {
		name: "rhizome-mcp",
		transport: {
			request: async (method: string, params: MCPToolCallParams) => {
				if (method === "tools/call") return typeof result === "function" ? result(params) : result;
				throw new Error(`unexpected method ${method}`);
			},
			close: async () => {},
		},
	} as unknown as MCPServerConnection;
	return new MCPTool(connection, { name: "list_issues", inputSchema: { type: "object" } });
}

const build = (result: MCPToolCallResult): Promise<CustomToolResult<MCPToolDetails>> =>
	toolFor(result).execute("call-1", {}, undefined, {} as CustomToolContext);

async function modelText(result: MCPToolCallResult): Promise<string> {
	const built = await build(result);
	return built.content.map(block => (block.type === "text" ? block.text : `[${block.type}]`)).join("\n");
}

const count = (text: string, needle: string) => text.split(needle).length - 1;
const text = (value: string) => ({ type: "text" as const, text: value });

/** The `details` an eval consumer sees for a tool result. */
function evalDetails(name: string, args: Record<string, unknown>, result: CustomToolResult<MCPToolDetails>) {
	const value = bridgeValueFromToolResult(name, args, result);
	if (typeof value !== "object" || !("details" in value)) throw new Error("missing tool details");
	return { value, details: value.details as MCPToolDetails };
}

/** On-disk session with a spill-configured tool context; closed via `await using`. */
async function spillSession(prefix: string, settings: Record<string, unknown>) {
	const temp = TempDir.createSync(prefix);
	const manager = SessionManager.create(temp.path(), temp.path());
	await manager.ensureOnDisk();
	const context = { sessionManager: manager, settings: Settings.isolated(settings) } as unknown as AgentToolContext;
	const persisted = async (toolCallId: string) => {
		await manager.flush();
		const lines = (await Bun.file(manager.getSessionFile()!).text()).trim().split("\n");
		return lines.map(line => JSON.parse(line)).find(entry => entry.message?.toolCallId === toolCallId)?.message;
	};
	return {
		manager,
		context,
		persisted,
		async [Symbol.asyncDispose]() {
			await manager.close();
			temp.removeSync();
		},
	};
}

const wrapMcp = (result: MCPToolCallResult) =>
	wrapToolWithMetaNotice(CustomToolAdapter.wrap(toolFor(result), () => ({}) as CustomToolContext));

function shellResult(result: MCPToolCallResult) {
	const tool = wrapMcp(result);
	const session = fileToolSession(process.cwd(), { isToolActive: name => name === "bash" });
	const tools = new Map([[tool.name, tool]]);
	session.toolCommands = createToolCommandState(session, tools, new Set(), new Set(tools.keys()));
	const handler = createToolCommandHandler({ session, toolCallId: "shell" });
	return handler({ name: tool.name, argv: [], cwd: session.cwd, stdin: "" });
}

describe("MCP bridge structuredContent", () => {
	it.each(['  {"error":"CONFLICT","id":9007199254740993}', '[{"error":"invalid field"}]'])(
		"marks the refusal for the model but preserves %s for shell and eval",
		async payload => {
			const refusal = { isError: true, content: [text(payload)] };
			const result = await build(refusal);
			const { value } = evalDetails("mcp__rhizome-mcp_list_issues", {}, result);
			expect(result.isError).toBe(true);
			expect(result.content).toEqual([text(`Error: ${payload}`)]);
			expect(value.hasError).toBe(true);
			expect(value.text).toBe(payload);
			expect(await shellResult(refusal)).toEqual({ stdout: "", stderr: `${payload}\n`, exitCode: 1 });
		},
	);

	it("keeps the error marker on bracketed diagnostics and mixed replies", async () => {
		const diagnostic = { isError: true, content: [text("[invalid field]")] };
		expect((await shellResult(diagnostic)).stderr).toBe("Error: [invalid field]\n");
		const mixed = { isError: true, content: [text("[]")], structuredContent: { retry: false } };
		const { value } = evalDetails("mcp__rhizome-mcp_list_issues", {}, await build(mixed));
		expect(value.text).toStartWith("Error: []");
		expect(value.text).toContain('"retry": false');
	});

	it("accepts structured content that is not an object", async () => {
		// The modern revision allows any JSON value here, `null` included.
		const empty = await build({ content: [text("done")], structuredContent: null });
		const listed = await build({ content: [text("two ids")], structuredContent: [7, 9] });

		expect(empty.isError).toBeFalsy();
		expect(empty.content).toEqual([text("done")]);
		expect(empty.details?.structuredContent).toBeUndefined();
		expect(listed.isError).toBeFalsy();
		expect(listed.content).toEqual([text("two ids"), text("```json\n[\n  7,\n  9\n]\n```")]);
	});

	it("surfaces structuredContent when content is a minimal ack or carries distinct/partial data", async () => {
		const ack = await modelText({
			content: [text("issues listed")],
			structuredContent: { next_actions: ["Inspect a claimable issue with get_work_context."] },
		});
		expect(ack).toContain("issues listed");
		expect(ack).toContain("Inspect a claimable issue with get_work_context.");

		const distinct = await modelText({
			content: [text("issues listed")],
			structuredContent: { result: ["first", "second"] },
		});
		expect(distinct).toContain("first");

		const partial = await modelText({
			content: [text('{"item":1}')],
			structuredContent: { result: [{ item: 1 }, { item: 2 }] },
		});
		expect(partial).toContain('"item": 2');
	});

	it("does not repeat structuredContent already echoed verbatim or SDK-wrapped in content", async () => {
		const payload = { lease_token: "abc123", expires_in: 900 };
		expect(
			count(
				await modelText({ content: [text(JSON.stringify(payload, null, 2))], structuredContent: payload }),
				"abc123",
			),
		).toBe(1);

		const marker = "PROBE-MARKER-7f3d-9a2c";
		const items = [
			{ marker, item: 1 },
			{ marker, item: 2 },
		];
		const list = await build({
			content: items.map(item => text(JSON.stringify(item))),
			structuredContent: { result: items },
		});
		expect(count(list.content.map(block => (block.type === "text" ? block.text : "")).join("\n"), marker)).toBe(2);
		expect(list.details?.structuredContent).toEqual({ result: items });
		for (const echoed of [marker, JSON.stringify(marker)]) {
			expect(
				count(await modelText({ content: [text(echoed)], structuredContent: { result: marker } }), marker),
			).toBe(1);
		}
	});

	it("lets an eval consumer advance pages using opaque cursors rather than display text", async () => {
		const cursor = "next:λ/```json";
		const tool = toolFor(params => {
			const next = params.arguments?.cursor;
			if (next !== undefined && next !== cursor) throw new Error("invalid cursor");
			return {
				content: [text("Page returned; this text is not a data API.")],
				structuredContent: {
					items: next === undefined ? ["first"] : ["second"],
					next_cursor: next === undefined ? cursor : null,
				},
			};
		});
		const items: string[] = [];
		let next: string | null | undefined;
		do {
			const args = next === undefined ? {} : { cursor: next };
			const page = evalDetails(tool.name, args, await tool.execute("page", args, undefined, {} as CustomToolContext))
				.details.structuredContent!;
			items.push(...(page.items as string[]));
			next = page.next_cursor as string | null;
			if (items.length > 2) throw new Error("pagination did not terminate");
		} while (next !== null);
		expect(items).toEqual(["first", "second"]);
	});

	it("keeps oversized structured data available to eval without duplicating it in the session JSONL", async () => {
		await using session = await spillSession("mcp-structured-spill-", {
			"tools.artifactSpillThreshold": 512,
			"tools.artifactTailBytes": 1,
			"tools.artifactTailLines": 10,
		});
		const bigBody = "é🦊".repeat(180_000);
		const structuredContent = { pages: [{ rows: [{ label: "東京", body: bigBody }] }], next_cursor: "next:λ" };
		const renderedPayload = JSON.stringify(structuredContent, null, 2);
		expect(Buffer.byteLength(renderedPayload, "utf8")).toBeGreaterThan(524 * 1024);
		const tool = wrapMcp({ content: [text("page returned")], structuredContent, isError: true });

		const result = await tool.execute("large-page", {}, undefined, undefined, session.context);
		const details = result.details as MCPToolDetails;
		const artifactId = details.meta?.truncation?.artifactId;
		if (!artifactId) throw new Error("Expected the MCP display to spill");
		expect(details).toMatchObject({
			structuredContent,
			serverName: "rhizome-mcp",
			mcpToolName: "list_issues",
			isError: true,
		});
		const { value, details: bridged } = evalDetails(tool.name, {}, result);
		expect(bridged.structuredContent).toEqual(structuredContent);
		expect(value.hasError).toBe(true);
		expect(value.text).not.toContain(bigBody);
		expect(value.text).toContain(`local://${artifactId}.log`);

		const message = {
			role: "toolResult" as const,
			toolCallId: "large-page",
			toolName: tool.name,
			content: result.content,
			details: result.details,
			isError: true,
			timestamp: Date.now(),
		};
		session.manager.appendMessage(message);
		const persisted = await session.persisted("large-page");
		expect(persisted.details).not.toHaveProperty("structuredContent");
		expect(persisted).toMatchObject({
			isError: true,
			toolName: tool.name,
			content: result.content,
			details: {
				serverName: "rhizome-mcp",
				mcpToolName: "list_issues",
				isError: true,
				meta: { truncation: { artifactId } },
			},
		});
		expect(JSON.stringify(persisted)).not.toContain(bigBody);
		// The in-memory message keeps it for the live session.
		expect(message.details?.structuredContent).toBe(structuredContent);
		const artifactPath = await session.manager.getArtifactPath(artifactId);
		expect(await Bun.file(artifactPath!).text()).toContain(renderedPayload);
	});

	it("persists unspilled MCP data and spilled non-MCP detail collisions", async () => {
		await using session = await spillSession("mcp-structured-boundaries-", {
			"tools.artifactSpillThreshold": 1,
			"tools.artifactHeadBytes": 0,
			"tools.artifactTailBytes": 1,
		});
		const mcp = wrapMcp({ content: [text("ok")], structuredContent: { next_cursor: "λ" } });
		const unspilled = await mcp.execute("small-page", {}, undefined, undefined, {
			...session.context,
			settings: Settings.isolated({ "tools.artifactSpillThreshold": 512 }),
		});
		expect(unspilled.details?.meta?.truncation?.artifactId).toBeUndefined();
		const collision = { next_cursor: "keep this SDK-owned data" };
		const sdk = wrapToolWithMetaNotice<AgentTool>({
			name: "sdk_page",
			description: "SDK result",
			label: "SDK result",
			parameters: mcp.parameters,
			execute: async () => ({
				content: [text("long SDK output\n".repeat(100))],
				details: { structuredContent: collision },
			}),
		});
		const spilled = await sdk.execute("sdk-page", {}, undefined, undefined, session.context);
		expect(spilled.details?.meta?.truncation?.artifactId).toBeDefined();
		for (const [id, name, result] of [
			["small-page", mcp.name, unspilled],
			["sdk-page", sdk.name, spilled],
		] as const) {
			session.manager.appendMessage({
				role: "toolResult",
				toolCallId: id,
				toolName: name,
				content: result.content,
				details: result.details,
				isError: false,
				timestamp: Date.now(),
			});
		}
		expect((await session.persisted("small-page")).details.structuredContent).toEqual({ next_cursor: "λ" });
		expect((await session.persisted("sdk-page")).details.structuredContent).toEqual(collision);
	});
});

describe("MCP result rendering with structuredContent", () => {
	beforeAll(async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true, cwd: process.cwd() });
	}, 15_000);

	it.each([
		{
			name: "the appended payload, not just the ack",
			content: [text("issues listed")],
			expected: ["issues listed", "next_actions"],
		},
		{ name: "a structured-only result instead of (no output)", content: [], expected: ["next_actions", "abc123"] },
	])("renders $name", async ({ content, expected }) => {
		const rendered = await toolText({
			name: "mcp__rhizome-mcp_list_issues",
			args: {},
			result: await build({ content: [...content], structuredContent: { next_actions: ["abc123"] } }),
			expanded: true,
			width: 160,
		});
		expect(rendered).not.toContain("(no output)");
		for (const needle of expected) expect(rendered).toContain(needle);
	});
});

describe("MCP bridge resource links", () => {
	it("gives the model a link's type, title and description, not only its URI", async () => {
		const text = await modelText({
			content: [
				{
					type: "resource_link",
					uri: "file:///project/docs/setup.md",
					name: "setup.md",
					title: "Setup guide",
					description: "How to install and configure the project",
					mimeType: "text/markdown",
				},
				{ type: "resource_link", uri: "file:///project/docs/api.md", name: "api.md" },
			],
		});

		expect(text).toContain(
			"[Resource: file:///project/docs/setup.md (text/markdown)]\nSetup guide\nHow to install and configure the project",
		);
		expect(text).toContain("[Resource: file:///project/docs/api.md]\napi.md");
	});
});

// #14598: an embedded resource blob reached the model as `[Resource: uri]` only, and audio was dropped.
describe("MCP bridge binary media", () => {
	const ogg = Buffer.from("OggS fake opus payload").toString("base64");
	const png = Buffer.from("fake png").toString("base64");

	it("keeps an embedded image inline and saves other blobs and audio as files the agent can open", async () => {
		using dir = TempDir.createSync("mcp-media-");
		const ctx = { sessionManager: { getArtifactsDir: () => dir.path() } } as unknown as CustomToolContext;
		const result = await toolFor({
			content: [
				{ type: "resource", resource: { uri: "waplugin://media/42.ogg", mimeType: "audio/ogg", blob: ogg } },
				{ type: "resource", resource: { uri: "waplugin://media/43", mimeType: "image/png", blob: png } },
				{ type: "audio", data: ogg, mimeType: "audio/wav" },
			],
		}).execute("call-1", {}, undefined, ctx);

		expect(result.content.filter(block => block.type === "image")).toEqual([
			{ type: "image", data: png, mimeType: "image/png" },
		]);
		const text = result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
		const saved = [...text.matchAll(/saved to (\S+)\]/g)].map(match => match[1]!);
		expect(saved.map(file => file.slice(file.lastIndexOf(".")))).toEqual([".ogg", ".wav"]);
		for (const file of saved) expect(await Bun.file(file).text()).toBe("OggS fake opus payload");
		expect(text).toContain("[Resource: waplugin://media/42.ogg (audio/ogg, 22 bytes) saved to");
	});
});
