import { afterEach, describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgEditMode } from "@oh-my-pi/pi-coding-agent/edit/settings";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { parseInternalUrl } from "@oh-my-pi/pi-coding-agent/internal-urls/parse";
import { isRpcHostUriResult, RpcHostUriBridge } from "@oh-my-pi/pi-coding-agent/modes/rpc/host-uris";
import type {
	RpcHostUriCancelRequest,
	RpcHostUriRequest,
	RpcHostUriSchemeDefinition,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";

const router = InternalUrlRouter.instance();
const bridges: RpcHostUriBridge[] = [];
const DB_URL = parseInternalUrl("db://users/42");

afterEach(() => {
	for (const bridge of bridges.splice(0)) bridge.clear("test cleanup");
	// Transient schemes live on the global router; neighboring suites expect the default registration.
	for (const scheme of ["db", "notes", "Db"]) router.unregister(scheme);
});

function hostBridge(schemes: RpcHostUriSchemeDefinition[] = []) {
	const frames: Array<RpcHostUriRequest | RpcHostUriCancelRequest> = [];
	const bridge = new RpcHostUriBridge(frame => frames.push(frame));
	bridges.push(bridge);
	if (schemes.length) bridge.setSchemes(schemes);
	const request = () => {
		const frame = frames[0];
		if (frame?.type !== "host_uri_request") throw new Error("Expected host_uri_request frame");
		return frame;
	};
	return { bridge, frames, request };
}

describe("RpcHostUriBridge", () => {
	it.each([
		{ name: "host response text verbatim", content: ' \t{"id":42,"status":"保存済み"}\r\nversion=2\n' },
		{ name: "an explicitly empty host response", content: "" },
		{ name: "the legacy acknowledgement when content is omitted", content: undefined },
		{ name: "the legacy acknowledgement for a null host response", content: null },
	])("returns $name through the write tool", async ({ content }) => {
		const bridge = new RpcHostUriBridge(frame => {
			if (frame.type !== "host_uri_request") throw new Error("Expected host_uri_request frame");
			expect(frame.operation).toBe("write");
			expect(frame.url).toBe("db://users/42");
			expect(frame.content).toBe("name=Bob");
			const response = { type: "host_uri_result", id: frame.id, content };
			if (!isRpcHostUriResult(response)) throw new Error("Expected host_uri_result frame");
			bridge.handleResult(response);
		});
		try {
			bridge.setSchemes([{ scheme: "db", writable: true }]);
			const tool = new WriteTool({
				cwd: process.cwd(),
				hasUI: false,
				enableLsp: false,
				getSessionFile: () => null,
				getSessionSpawns: () => "*",
				settings: Settings.isolated(),
			});
			const result = await tool.execute("write-host-uri", { path: "db://users/42", content: "name=Bob" });
			expect(result.content).toEqual([
				{ type: "text", text: content ?? "Successfully wrote 8 bytes to db://users/42" },
			]);
		} finally {
			bridge.clear("test cleanup");
		}
	});

	it.each(["Row 42 saved", ""])("reports stripped input alongside host response %j", async content => {
		let writtenContent: string | undefined;
		const bridge = new RpcHostUriBridge(frame => {
			if (frame.type !== "host_uri_request") throw new Error("Expected host_uri_request frame");
			writtenContent = frame.content;
			bridge.handleResult({ type: "host_uri_result", id: frame.id, content });
		});
		try {
			bridge.setSchemes([{ scheme: "db", writable: true }]);
			const settings = Settings.isolated();
			cfgEditMode.set(settings, "hashline");
			const tool = new WriteTool({
				cwd: process.cwd(),
				hasUI: false,
				enableLsp: false,
				getSessionFile: () => null,
				getSessionSpawns: () => "*",
				settings,
			});
			const result = await tool.execute("write-host-hashlines", {
				path: "db://users/42",
				content: "[db://users/42#ABCD]\n1:name=Bob\n",
			});
			expect(writtenContent).toBe("name=Bob\n");
			const text = result.content.find(block => block.type === "text")?.text ?? "";
			expect(text).toContain("auto-stripped hashline display prefixes");
			if (content) expect(text.startsWith(content)).toBe(true);
		} finally {
			bridge.clear("test cleanup");
		}
	});

	it("rejects host write errors instead of returning their content as success", async () => {
		const bridge = new RpcHostUriBridge(frame => {
			if (frame.type !== "host_uri_request") throw new Error("Expected host_uri_request frame");
			bridge.handleResult({
				type: "host_uri_result",
				id: frame.id,
				content: "stale row",
				isError: true,
				error: "version conflict",
			});
		});
		try {
			bridge.setSchemes([{ scheme: "db", writable: true }]);
			await expect(router.write("db://users/42", "name=Bob")).rejects.toThrow("version conflict");
		} finally {
			bridge.clear("test cleanup");
		}
	});

	it("registers schemes against the router and surfaces read results", async () => {
		const { bridge, frames, request } = hostBridge([{ scheme: "db", description: "rows", writable: false }]);
		expect(router.canHandle("db://users/42")).toBe(true);

		const pending = bridge.requestRead("db", DB_URL);
		expect(frames).toHaveLength(1);
		expect(request()).toMatchObject({ operation: "read", url: "db://users/42" });
		bridge.handleResult({
			type: "host_uri_result",
			id: request().id,
			content: "id=42",
			contentType: "application/json",
			notes: ["fresh"],
		});
		expect(await pending).toMatchObject({ content: "id=42", contentType: "application/json", notes: ["fresh"] });
	});

	it("attaches a write hook only for writable schemes", async () => {
		const { bridge, request } = hostBridge([
			{ scheme: "db", writable: true },
			{ scheme: "notes", writable: false },
		]);
		expect(typeof router.getHandler("db")?.write).toBe("function");
		expect(router.getHandler("notes")?.write).toBeUndefined();

		const pending = bridge.requestWrite("db", DB_URL, "new content");
		expect(request()).toMatchObject({ operation: "write", content: "new content" });
		bridge.handleResult({ type: "host_uri_result", id: request().id });
		await expect(pending).resolves.toBeUndefined();
	});

	it("propagates host-reported errors as exceptions", async () => {
		const { bridge, request } = hostBridge([{ scheme: "db", writable: true }]);
		const pending = bridge.requestRead("db", DB_URL);
		bridge.handleResult({ type: "host_uri_result", id: request().id, isError: true, error: "row not found" });
		await expect(pending).rejects.toThrow("row not found");
	});

	it("emits a cancel frame when the read signal aborts", async () => {
		const { bridge, frames } = hostBridge([{ scheme: "db" }]);
		const controller = new AbortController();
		const pending = bridge.requestRead("db", DB_URL, { signal: controller.signal });
		expect(frames).toHaveLength(1);
		controller.abort();
		await expect(pending).rejects.toThrow(/aborted/);
		expect(frames[1]?.type).toBe("host_uri_cancel");
	});

	it("rejects every built-in scheme so hosts can neither shadow nor clear() them", () => {
		const { bridge } = hostBridge();
		for (const scheme of ["security", "local", "Agent", "mcp"]) {
			expect(() => bridge.setSchemes([{ scheme, writable: true }])).toThrow(
				`Host URI scheme is reserved by OMP: ${scheme.toLowerCase()}://`,
			);
		}
		bridge.clear("test cleanup");
		// Built-ins keep their own semantics for later sessions.
		expect(router.normalize("local:/x")).toBe("local://x");
		expect(router.fileWritable("local://x")).toBe(true);
		expect(router.canHandle("agent://x")).toBe(true);
	});

	it("normalizes scheme casing, rejects invalid characters, and unregisters schemes that drop off", () => {
		const { bridge } = hostBridge();
		expect(bridge.setSchemes([{ scheme: "  DB  " }, { scheme: "notes" }])).toEqual(["db", "notes"]);
		expect(router.canHandle("db://x")).toBe(true);
		expect(router.canHandle("notes://idx")).toBe(true);
		expect(() => bridge.setSchemes([{ scheme: "1bad" }])).toThrow();

		bridge.setSchemes([{ scheme: "db" }]);
		expect(router.canHandle("notes://idx")).toBe(false);
		expect(router.canHandle("db://idx")).toBe(true);
	});
});
