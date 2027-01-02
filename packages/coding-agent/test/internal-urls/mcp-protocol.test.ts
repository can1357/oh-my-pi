import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { loadSkillsFromDir } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { readMcpResource } from "@oh-my-pi/pi-coding-agent/internal-urls/mcp-protocol";
import { parseInternalUrl } from "@oh-my-pi/pi-coding-agent/internal-urls/parse";
import { InternalUrlFilesystem } from "@oh-my-pi/pi-coding-agent/internal-urls/url-filesystem";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import type { MCPResource, MCPResourceReadResult, MCPResourceTemplate } from "@oh-my-pi/pi-coding-agent/mcp/types";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import { readText } from "../helpers/ucodingagen8";

type Catalog = { resources: MCPResource[]; templates: MCPResourceTemplate[] };

interface ManagerOptions {
	servers?: string[];
	resources?: Map<string, Catalog>;
	readResult?: MCPResourceReadResult | undefined;
	readError?: Error;
	ensureResources?: (name: string) => Promise<void>;
	waitForPendingConnections?: () => Promise<void>;
}

function createMockManager(opts: ManagerOptions): MCPManager {
	return {
		getConnectedServers: () => opts.servers ?? [],
		waitForPendingConnections: async () => opts.waitForPendingConnections?.(),
		getServerResources: (name: string) => opts.resources?.get(name),
		ensureServerResources: async (name: string) => opts.ensureResources?.(name),
		readServerResource: async (_name: string, _uri: string) => {
			if (opts.readError) throw opts.readError;
			return opts.readResult;
		},
	} as unknown as MCPManager;
}

function catalog(uris: string[] = [], templates: string[] = []): Catalog {
	return {
		resources: uris.map(uri => ({ uri, name: uri })),
		templates: templates.map(uriTemplate => ({ uriTemplate, name: uriTemplate })),
	};
}

function serve(catalogs: Record<string, Catalog>, opts: ManagerOptions = {}) {
	const manager = createMockManager({
		servers: Object.keys(catalogs),
		resources: new Map(Object.entries(catalogs)),
		...opts,
	});
	MCPManager.setInstance(manager);
	return manager;
}

function serveText(server: string, uri: string, text: string) {
	serve({ [server]: catalog([uri]) }, { readResult: { contents: [{ uri, text }] } });
}

function createToolSession(): ToolSession {
	return {
		cwd: os.tmpdir(),
		hasUI: false,
		settings: Settings.isolated(),
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
	};
}

function read(path: string) {
	return new ReadTool(createToolSession()).execute("mcp-read", { path });
}

describe("McpProtocolHandler", () => {
	beforeEach(() => {
		MCPManager.resetForTests();
		InternalUrlRouter.resetForTests();
	});

	afterEach(() => {
		MCPManager.resetForTests();
		InternalUrlRouter.resetForTests();
	});

	it("returns error when no MCP manager is available", async () => {
		const router = InternalUrlRouter.instance();
		await expect(router.resolve("mcp://test://resource")).rejects.toThrow("No MCP manager");
	});

	it("lists every connected server's resources and templates for a bare mcp:// once their catalogs load", async () => {
		const resources = new Map<string, Catalog>();
		const manager = createMockManager({
			servers: ["docs", "items"],
			resources,
			ensureResources: async name => {
				resources.set(
					name,
					name === "docs"
						? catalog(["docs://guide.md"])
						: catalog(["example://items/open"], ["example://items/{id}"]),
				);
			},
		});
		MCPManager.setInstance(manager);

		const output = readText(await read("mcp://"));
		expect(output).toContain("docs://guide.md (docs)");
		expect(output).toContain("example://items/open (items)");
		expect(output).toContain("example://items/{id} (items, template)");
	});

	it("returns error listing available resources when no server matches", async () => {
		serve({ "server-a": catalog(["file://known"]) });
		const router = InternalUrlRouter.instance();

		await expect(router.resolve("mcp://test://missing")).rejects.toThrow("No MCP server has resource");
		await expect(router.resolve("mcp://test://missing")).rejects.toThrow("file://known");
		await expect(router.resolve("mcp://test://missing")).rejects.toThrow("server-a");
	});

	it("lists resource templates alongside concrete resources when no server matches", async () => {
		serve({ "server-a": catalog(["example://items/open"], ["example://items/{id}"]) });
		const router = InternalUrlRouter.instance();

		await expect(router.resolve("mcp://example://missing")).rejects.toThrow("example://items/open");
		await expect(router.resolve("mcp://example://missing")).rejects.toThrow("example://items/{id}");
	});

	it("hides other servers' resources from an agent scoped by `mcp:`", async () => {
		serveText("my-server", "test://doc", "hello world");
		const outside = new ReadTool({ ...createToolSession(), mcpServers: ["other"] });
		await expect(outside.execute("scoped-out", { path: "mcp://test://doc" })).rejects.toThrow(
			/No MCP server has resource/,
		);

		const inside = new ReadTool({ ...createToolSession(), mcpServers: ["my-server"] });
		expect(readText(await inside.execute("scoped-in", { path: "mcp://test://doc" }))).toContain("hello world");
	});

	it("answers an `mcp: none` agent without waiting on MCP startup", async () => {
		serve({ "my-server": catalog() }, { waitForPendingConnections: () => new Promise<void>(() => {}) });
		const none = new ReadTool({ ...createToolSession(), mcpServers: [] });

		await expect(
			withTimeout(none.execute("no-mcp", { path: "mcp://test://doc" }), 2_000, "waited on MCP startup"),
		).rejects.toThrow("This agent has no MCP servers");
	});

	it("prefers the calling session's mcpManager over the global singleton", async () => {
		const sessionManager = createMockManager({
			servers: ["acp-echo"],
			resources: new Map([["acp-echo", catalog(["echo://ping"])]]),
			readResult: { contents: [{ uri: "echo://ping", text: "pong-from-session" }] },
		});
		const reader = new ReadTool({ ...createToolSession(), enableMCP: true, mcpManager: sessionManager });

		expect(readText(await reader.execute("session-list", { path: "mcp://" }))).toContain("echo://ping (acp-echo)");
		expect(readText(await reader.execute("session-read", { path: "mcp://echo://ping" }))).toContain(
			"pong-from-session",
		);
	});

	it("refuses the global singleton when the calling session disables MCP", async () => {
		serveText("global-server", "test://doc", "leaked");
		const disabled = new ReadTool({ ...createToolSession(), enableMCP: false });

		await expect(disabled.execute("disabled-mcp", { path: "mcp://test://doc" })).rejects.toThrow(
			"No MCP manager available",
		);
	});

	it("reads resource by exact URI match", async () => {
		serveText("my-server", "test://doc", "hello world");
		const router = InternalUrlRouter.instance();

		const resource = await router.resolve("mcp://test://doc");
		expect(resource.content).toBe("hello world");
		expect(resource.notes).toEqual(["MCP server: my-server"]);
	});

	it("cancels a resource read the server never answers", async () => {
		const resources = new Map<string, Catalog>();
		resources.set("slow", catalog(["test://slow"]));
		const readStarted = Promise.withResolvers<void>();
		const manager = createMockManager({ servers: ["slow"], resources });
		// Like a transport request: pending until the server answers or the caller's signal aborts it.
		manager.readServerResource = (_name, _uri, options) => {
			readStarted.resolve();
			const { promise, reject } = Promise.withResolvers<undefined>();
			options?.signal?.addEventListener("abort", () => reject(options.signal?.reason), { once: true });
			return promise;
		};
		MCPManager.setInstance(manager);
		const controller = new AbortController();

		const reading = InternalUrlRouter.instance().resolve("mcp://test://slow", { signal: controller.signal });
		await readStarted.promise;
		controller.abort();
		// A lost signal leaves the read pending forever; fail instead of hanging the suite.
		await expect(withTimeout(reading, 2_000, "read ignored cancellation")).rejects.toMatchObject({
			name: "AbortError",
		});
	});

	it("preserves a literal semicolon in an exact MCP resource URI", async () => {
		const uri = "catalog://items;active";
		serveText("catalog", uri, "active items");

		const result = await read(`mcp://${uri}`);
		const output = readText(result);
		expect(output).toContain("active items");
		expect(output).not.toContain("interpreted as");
	});

	it("lets read consume a native URI advertised by an MCP server", async () => {
		serve(
			{ ags: catalog(["ags://capabilities/current-host"]) },
			{
				readResult: {
					contents: [{ uri: "ags://capabilities/current-host", text: "host capabilities" }],
				},
			},
		);

		const result = await read("ags://capabilities/current-host");
		const output = readText(result);
		expect(output).toContain("host capabilities");
	});

	it("waits for the MCP resource catalog before rejecting a native URI", async () => {
		const resources = new Map<string, Catalog>();
		let ensureCalls = 0;
		const manager = createMockManager({
			servers: ["ags"],
			resources,
			ensureResources: async name => {
				ensureCalls += 1;
				resources.set(name, catalog(["ags://capabilities/current-host"]));
			},
			readResult: {
				contents: [{ uri: "ags://capabilities/current-host", text: "loaded after discovery" }],
			},
		});
		MCPManager.setInstance(manager);

		const result = await read("ags://capabilities/current-host");
		const output = readText(result);
		expect(ensureCalls).toBe(1);
		expect(output).toContain("loaded after discovery");
	});

	it("resolves a native URI whose path is exactly a trailing slash", async () => {
		serveText("catalog", "catalog://root/", "catalog root");
		const router = InternalUrlRouter.instance();

		const resource = await router.resolve("catalog://root/");
		expect(resource.content).toBe("catalog root");
		expect(resource.notes).toEqual(["MCP server: catalog"]);
	});

	it("resolves an opaque resource URI advertised by an MCP server", async () => {
		serveText("registry", "urn:example:document", "opaque payload");

		const result = await read("urn:example:document");
		const output = readText(result);
		expect(output).toContain("opaque payload");
	});

	it("recognizes opaque URIs in canResolve without swallowing path-like inputs", () => {
		const router = InternalUrlRouter.instance();
		expect(router.canResolve("urn:example:document")).toBe(true);
		expect(router.canResolve("custom:item")).toBe(true);
		// Windows drive paths and selector-shaped filesystem inputs stay on the
		// filesystem path.
		expect(router.canResolve("C:\\Temp\\notes.txt")).toBe(false);
		expect(router.canResolve("C:/tmp/notes.txt")).toBe(false);
		expect(router.canResolve("foo.ts:50-80")).toBe(false);
		// Every selector the read tool peels, including the open-ended `:N-` its continuation
		// notice emits, keeps an extensionless name on the filesystem path.
		for (const selector of [
			"12",
			"1-20",
			"50-",
			"L5",
			"L5-L10",
			"5..10",
			"1-12,-15",
			"-15",
			"raw",
			"raw:1-20",
			"1-20:raw",
			"1-32:raw,48-50:raw",
			"raw:5,raw:9-12",
			"img",
			"conflicts",
		]) {
			expect(router.canResolve(`Makefile:${selector}`)).toBe(false);
		}
	});

	it("keeps an opaque URI on MCP when the filesystem split leaves part of the tail on the filename", async () => {
		const router = InternalUrlRouter.instance();
		// `splitPathAndSel` reads this as file `custom:L5` with selector `30`, not as `custom` with `:L5:30`.
		expect(router.canResolve("custom:L5:30")).toBe(true);
		serveText("custom-server", "custom:L5:30", "l5 resource body");
		expect(readText(await read("custom:L5:30"))).toContain("l5 resource body");

		// A genuine selector collision stays local by default; `mcp://` still addresses the resource.
		expect(router.canResolve("custom:img")).toBe(false);
		expect(router.canResolve("mcp://custom:img")).toBe(true);
	});

	it("reads an opaque `name:rest` as a plain path when no MCP manager is available", async () => {
		const temp = TempDir.createSync("omp-mcp-no-manager-");
		try {
			await Bun.write(temp.join("notes:draft"), "literal colon file\n");
			const tool = new ReadTool({ ...createToolSession(), cwd: temp.path(), enableMCP: false });

			// Not found, not an error: without a manager no server can serve the URI.
			expect(readText(await tool.execute("opaque", { path: "notes:draft" }))).toContain("literal colon file");
			await expect(tool.execute("hierarchical", { path: "mcp://test://doc" })).rejects.toThrow(
				"No MCP manager available",
			);
		} finally {
			temp.removeSync();
		}
	});

	it("preserves query parameters in MCP resource URI", async () => {
		serveText("query-server", "test://doc?q=1", "query resource");
		const router = InternalUrlRouter.instance();

		const resource = await router.resolve("mcp://test://doc?q=1");
		expect(resource.content).toBe("query resource");
	});

	it("matches URI templates when no exact URI exists", async () => {
		serve(
			{ "tmpl-server": catalog([], ["test://docs/{id}/raw"]) },
			{
				readResult: { contents: [{ uri: "test://docs/foo/raw", text: "from template" }] },
			},
		);
		const router = InternalUrlRouter.instance();

		const resource = await router.resolve("mcp://test://docs/foo/raw");
		expect(resource.content).toBe("from template");
	});

	it("matches templates when an expression expands to an empty string", async () => {
		serve(
			{ "query-template-server": catalog([], ["test://docs{?cursor}"]) },
			{
				readResult: { contents: [{ uri: "test://docs", text: "empty expansion" }] },
			},
		);
		const router = InternalUrlRouter.instance();

		const resource = await router.resolve("mcp://test://docs");
		expect(resource.content).toBe("empty expansion");
	});

	it("picks the most specific matching template across overlapping schemes", async () => {
		serve(
			{ "broad-server": catalog([], ["test://{path}"]), "specific-server": catalog([], ["test://foo/{id}"]) },
			{
				readResult: { contents: [{ uri: "test://foo/123", text: "from specific" }] },
			},
		);
		const router = InternalUrlRouter.instance();

		const resource = await router.resolve("mcp://test://foo/123");
		expect(resource.notes).toEqual(["MCP server: specific-server"]);
	});

	it("uses connected server order when matching templates are equally specific", async () => {
		serve(
			{ first: catalog([], ["test://{id}"]), second: catalog([], ["test://{id}"]) },
			{
				readResult: { contents: [{ uri: "test://foo", text: "from first" }] },
			},
		);
		const router = InternalUrlRouter.instance();

		const resource = await router.resolve("mcp://test://foo");
		expect(resource.notes).toEqual(["MCP server: first"]);
	});

	it("does not match template with different scheme prefix", async () => {
		serve({ "tmpl-server": catalog([], ["testing://{id}"]) });
		const router = InternalUrlRouter.instance();

		await expect(router.resolve("mcp://test://foo")).rejects.toThrow("No MCP server has resource");
	});

	it("returns error when readServerResource returns undefined", async () => {
		serve(
			{ "null-server": catalog(["test://empty"]) },
			{
				readResult: undefined,
			},
		);
		const router = InternalUrlRouter.instance();

		await expect(router.resolve("mcp://test://empty")).rejects.toThrow("returned no content");
		await expect(router.resolve("mcp://test://empty")).rejects.toThrow("null-server");
	});

	describe("binary resources", () => {
		/** A 1×1 PNG. */
		const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
		const serveBlob = (uri: string, blob: string, mimeType: string) => {
			const resources = new Map<string, Catalog>();
			resources.set("bin-server", catalog([uri]));
			MCPManager.setInstance(
				createMockManager({
					servers: ["bin-server"],
					resources,
					readResult: { contents: [{ uri, mimeType, blob }] },
				}),
			);
		};

		it("resolves a lone blob to its bytes and reported type", async () => {
			serveBlob("test://image", PNG, "image/png");
			const resource = await InternalUrlRouter.instance().resolve("mcp://test://image");
			expect(resource.content).toEqual(Buffer.from(PNG, "base64"));
			expect(resource.contentType).toBe("image/png");
		});

		it("serves the bytes verbatim to the bash URL filesystem, native or mcp://-wrapped", async () => {
			serveBlob("test://image", PNG, "image/png");
			const filesystem = new InternalUrlFilesystem({ context: { cwd: os.tmpdir() }, tier: "read" });
			for (const url of ["test://image", "mcp://test://image"]) {
				expect(Buffer.from(await filesystem.readPrefix(url, 1 << 20))).toEqual(Buffer.from(PNG, "base64"));
			}
		});

		it("reads an image blob as an image, like an image file", async () => {
			serveBlob("test://image", PNG, "image/png");
			const result = await read("mcp://test://image");
			expect(result.content.some(block => block.type === "image")).toBe(true);
		});

		it("reads an unparseable blob as a binary file", async () => {
			serveBlob(
				"test://bytes",
				Buffer.from([0, 1, 2, 0xff, 0, 0x7f, 0, 3]).toString("base64"),
				"application/octet-stream",
			);
			const result = await read("mcp://test://bytes");
			const text = readText(result);
			expect(text).toContain("Cannot read binary file 'mcp://test://bytes'");
		});
	});

	it("joins mixed text and binary content with --- separator", async () => {
		serve(
			{ "mix-server": catalog(["test://mixed"]) },
			{
				readResult: {
					contents: [
						{ uri: "test://mixed", text: "part one" },
						{ uri: "test://mixed", blob: "AAAA", mimeType: "application/octet-stream" },
					],
				},
			},
		);
		const router = InternalUrlRouter.instance();

		const resource = await router.resolve("mcp://test://mixed");
		expect(resource.content).toContain("part one");
		expect(resource.content).toContain("\n---\n");
		expect(resource.content).toContain("[Binary content:");
	});

	it("returns (empty resource) when content items have neither text nor blob", async () => {
		serve(
			{ "empty-server": catalog(["test://blank"]) },
			{
				readResult: {
					contents: [{ uri: "test://blank" }],
				},
			},
		);
		const router = InternalUrlRouter.instance();

		const resource = await router.resolve("mcp://test://blank");
		expect(resource.content).toBe("(empty resource)");
	});

	it("returns error with message when readServerResource throws", async () => {
		serve(
			{ "err-server": catalog(["test://fail"]) },
			{
				readError: new Error("connection refused"),
			},
		);
		const router = InternalUrlRouter.instance();

		await expect(router.resolve("mcp://test://fail")).rejects.toThrow("MCP resource read error:");
		await expect(router.resolve("mcp://test://fail")).rejects.toThrow("connection refused");
	});

	it("picks the first server with a matching resource", async () => {
		serve(
			{ first: catalog(["test://shared"]), second: catalog(["test://shared"]) },
			{
				readResult: { contents: [{ uri: "test://shared", text: "from first" }] },
			},
		);
		const router = InternalUrlRouter.instance();

		const resource = await router.resolve("mcp://test://shared");
		expect(resource.notes).toEqual(["MCP server: first"]);
	});

	it("shows (none) when no servers have any resources", async () => {
		const manager = createMockManager({ servers: ["lonely-server"] });
		MCPManager.setInstance(manager);
		const router = InternalUrlRouter.instance();

		await expect(router.resolve("mcp://test://anything")).rejects.toThrow("(none)");
	});
});

describe("skill:// falls back to an MCP resource with the same URI", () => {
	const skillUri = "skill://figma/figma-use/SKILL.md";
	const mcpText = "---\nname: figma-use\n---\nMANDATORY";
	let tmpDirs: string[] = [];

	beforeEach(() => {
		MCPManager.resetForTests();
		InternalUrlRouter.resetForTests();
		tmpDirs = [];
	});

	afterEach(async () => {
		MCPManager.resetForTests();
		InternalUrlRouter.resetForTests();
		await Promise.all(tmpDirs.map(dir => fs.rm(dir, { recursive: true, force: true })));
		tmpDirs = [];
	});

	function figmaManager(text = mcpText) {
		const resources = new Map<string, Catalog>();
		resources.set("figma", catalog([skillUri]));
		return createMockManager({
			servers: ["figma"],
			resources,
			readResult: { contents: [{ uri: skillUri, text }] },
		});
	}

	it("applies line/raw selectors to MCP skill text through ReadTool", async () => {
		MCPManager.setInstance(figmaManager("L1\nL2\nL3\nL4"));
		const result = await read(`${skillUri}:2-3:raw`);
		const text = readText(result);
		expect(text).toContain("L2\nL3");
		expect(text).not.toContain("L1");
		expect(text).not.toContain("L4");
	});

	it("reads a skill resource while its only MCP server is still connecting", async () => {
		const servers: string[] = [];
		const resources = new Map<string, Catalog>();
		MCPManager.setInstance(
			createMockManager({
				servers,
				resources,
				waitForPendingConnections: async () => {
					servers.push("figma");
				},
				ensureResources: async () => {
					resources.set("figma", catalog([skillUri]));
				},
				readResult: { contents: [{ uri: skillUri, text: "L1\nL2\nL3\nL4" }] },
			}),
		);
		const result = await read(`${skillUri}:2-3:raw`);
		const text = readText(result);
		expect(text).toContain("L2\nL3");
		expect(text).not.toContain("L1");
		expect(text).not.toContain("L4");
	});

	it("reads an unloaded connected catalog despite another server's stalled connection", async () => {
		const resources = new Map<string, Catalog>();
		MCPManager.setInstance(
			createMockManager({
				servers: ["figma"],
				resources,
				ensureResources: async name => {
					resources.set(name, catalog([skillUri]));
				},
				waitForPendingConnections: () => Promise.withResolvers<void>().promise,
				readResult: { contents: [{ uri: skillUri, text: mcpText }] },
			}),
		);

		const reading = InternalUrlRouter.instance().resolve(skillUri, { skills: [] });
		expect((await withTimeout(reading, 2_000, "connected catalog was blocked by another server")).content).toBe(
			mcpText,
		);
	});

	it("does not fall back to MCP resources for an `mcp: none` agent", async () => {
		MCPManager.setInstance(figmaManager());
		const none = new ReadTool({ ...createToolSession(), mcpServers: [] });
		await expect(none.execute("no-mcp-skill", { path: skillUri })).rejects.toThrow("Unknown skill: figma");
	});

	it("requires explicit MCP routing for skill URI templates", async () => {
		const resources = new Map<string, Catalog>();
		resources.set("figma", catalog([], ["skill://{+path}"]));
		MCPManager.setInstance(
			createMockManager({
				servers: ["figma"],
				resources,
				readResult: { contents: [{ uri: skillUri, text: "template instruction" }] },
			}),
		);
		const read = new ReadTool(createToolSession());
		await expect(read.execute("read-template-skill", { path: skillUri })).rejects.toThrow("Unknown skill: figma");
		const result = await read.execute("read-explicit-template", { path: `mcp://${skillUri}` });
		expect(readText(result)).toContain("template instruction");
	});

	it("keeps Unknown skill when neither local nor MCP advertises the URI", async () => {
		const resources = new Map<string, Catalog>();
		resources.set("figma", catalog());
		MCPManager.setInstance(createMockManager({ servers: ["figma"], resources }));
		const router = InternalUrlRouter.instance();

		await expect(router.resolve("skill://nope", { skills: [] })).rejects.toThrow(/Unknown skill: nope/);
		await expect(router.resolve("skill://nope", { skills: [] })).rejects.toThrow(/Available: none/);

		const target = await router.target("skill://nope", { skills: [] });
		expect(target?.kind).toBe("resource");

		MCPManager.resetForTests();
		InternalUrlRouter.resetForTests();
		const bare = InternalUrlRouter.instance();
		await expect(bare.target("skill://nope", { skills: [] })).rejects.toThrow(/Unknown skill: nope/);
	});

	it("prefers a loaded local skill over an MCP resource with the same URI", async () => {
		const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "omp-skill-mcp-fallback-"));
		tmpDirs.push(tmp);
		const skillDir = path.join(tmp, "figma");
		await fs.mkdir(path.join(skillDir, "figma-use"), { recursive: true });
		await Bun.write(path.join(skillDir, "SKILL.md"), "---\nname: figma\ndescription: local\n---\n# figma\n");
		await Bun.write(path.join(skillDir, "figma-use", "SKILL.md"), "local copy");

		const { skills } = await loadSkillsFromDir({ dir: tmp, source: "test" });
		expect(skills.some(s => s.name === "figma")).toBe(true);

		MCPManager.setInstance(figmaManager("mcp copy"));
		const router = InternalUrlRouter.instance();

		const resource = await router.resolve(skillUri, { skills });
		expect(resource.content).toBe("local copy");
		expect(resource.notes ?? []).not.toContain("MCP server: figma");
	});

	it("reports Unknown skill to local-file actions without contacting MCP", async () => {
		const resources = new Map<string, Catalog>();
		resources.set("figma", catalog([skillUri]));
		let contacted = false;
		MCPManager.setInstance(
			createMockManager({
				servers: ["figma"],
				resources,
				readResult: { contents: [{ uri: skillUri, text: mcpText }] },
				waitForPendingConnections: async () => {
					contacted = true;
				},
			}),
		);
		const router = InternalUrlRouter.instance();

		// `%load` and plan-mode writes need a local file; an advertised resource cannot back them.
		await expect(router.requireLocal(skillUri, "load", { skills: [] })).rejects.toThrow("Unknown skill: figma");
		await expect(router.requireLocal("skill://nope", "load", { skills: [] })).rejects.toThrow("Unknown skill: nope");
		expect(contacted).toBe(false);
	});

	it("keeps read result limits for MCP skill text, unlike local skill instructions", async () => {
		const lines = Array.from({ length: 20_000 }, (_, index) => `L${index + 1}`);
		MCPManager.setInstance(figmaManager(lines.join("\n")));
		const result = await read(skillUri);
		const text = readText(result);
		expect(text).toContain("L1\n");
		expect(text).not.toContain("L20000");
	});

	it("reports Unknown skill for an :img read instead of the selector error", async () => {
		MCPManager.setInstance(figmaManager());
		await expect(read("skill://nope/x.svg:img")).rejects.toThrow("Unknown skill: nope");
	});

	it("keeps Unknown skill when deferred MCP startup fails", async () => {
		MCPManager.setDeferredInstance(async () => {
			throw new Error("auth storage locked");
		});
		const router = InternalUrlRouter.instance();
		await expect(router.resolve("skill://nope", { skills: [] })).rejects.toThrow("Unknown skill: nope");
		// The startup error itself is what an explicit MCP read reports.
		await expect(router.resolve(`mcp://${skillUri}`)).rejects.toThrow("auth storage locked");
	});

	it("stops waiting for connecting servers when the read is cancelled mid-wait", async () => {
		let waiting = Promise.withResolvers<void>();
		MCPManager.setInstance(
			createMockManager({
				servers: [],
				// Like a server stuck in its handshake: the wait never settles on its own.
				waitForPendingConnections: () => {
					waiting.resolve();
					return Promise.withResolvers<void>().promise;
				},
			}),
		);
		const router = InternalUrlRouter.instance();
		for (const uri of ["skill://nope", `mcp://${skillUri}`]) {
			waiting = Promise.withResolvers<void>();
			const controller = new AbortController();
			const reading = router.resolve(uri, { skills: [], signal: controller.signal });
			await waiting.promise;
			controller.abort();
			await expect(withTimeout(reading, 2_000, "read ignored cancellation")).rejects.toMatchObject({
				name: "AbortError",
			});
		}
	});

	it("gives up on a server that never settles once the wait budget is spent, without an abort", async () => {
		const manager = createMockManager({
			servers: [],
			// A hung handshake or reconnect ladder: nothing ever settles and no signal is passed.
			waitForPendingConnections: () => Promise.withResolvers<void>().promise,
		});
		const reading = readMcpResource(manager, parseInternalUrl("skill://nope"), { exact: true, waitMs: 20 });
		expect(await withTimeout(reading, 2_000, "bounded wait never ended")).toBeUndefined();
	});

	it("gives up on a deferred MCP startup that never returns once the wait budget is spent", async () => {
		vi.useFakeTimers();
		try {
			const started = Promise.withResolvers<void>();
			// `omp read` with a zero startup window: the loader awaits a handshake that never settles.
			MCPManager.setDeferredInstance(() => {
				started.resolve();
				return Promise.withResolvers<MCPManager>().promise;
			});
			// Settle into a value: Bun's `expect(...).rejects` blocks until settlement, before timers advance.
			const outcome = InternalUrlRouter.instance()
				.resolve("skill://nope", { skills: [] })
				.then(
					() => "resolved",
					(error: unknown) => (error instanceof Error ? error.message : String(error)),
				);
			await started.promise;
			vi.advanceTimersByTime(5_000);
			expect(await outcome).toContain("Unknown skill: nope");
		} finally {
			vi.useRealTimers();
		}
	});

	it("runs the deferred MCP loader once and installs its manager for later reads", async () => {
		let loads = 0;
		MCPManager.setDeferredInstance(async () => {
			loads++;
			return figmaManager();
		});
		const router = InternalUrlRouter.instance();

		expect((await router.resolve(skillUri, { skills: [] })).content).toBe(mcpText);
		expect((await router.resolve(`mcp://${skillUri}`)).content).toBe(mcpText);
		expect(loads).toBe(1);
	});

	it("reads through the replacement loader, not a manager whose loader was replaced mid-load", async () => {
		const stale = Promise.withResolvers<MCPManager>();
		const staleStarted = Promise.withResolvers<void>();
		MCPManager.setDeferredInstance(() => {
			staleStarted.resolve();
			return stale.promise;
		});
		const router = InternalUrlRouter.instance();
		const staleRead = router.resolve(skillUri, { skills: [] });
		await staleStarted.promise;

		MCPManager.setDeferredInstance(async () => figmaManager("replacement"));
		stale.resolve(figmaManager("stale"));
		expect((await staleRead).content).toBe("stale");
		expect((await router.resolve(skillUri, { skills: [] })).content).toBe("replacement");
	});
});
