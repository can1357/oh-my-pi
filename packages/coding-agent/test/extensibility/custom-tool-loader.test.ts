import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { toolWireSchema } from "@oh-my-pi/pi-ai/utils/schema";
import { validateToolArguments } from "@oh-my-pi/pi-ai/utils/validation";
import { loadCustomTools, type ToolPathWithSource } from "../../src/extensibility/custom-tools/loader";
import type { CustomToolsLoadResult } from "../../src/extensibility/custom-tools/types";
import { loadLegacyPiModule } from "../../src/extensibility/plugins/legacy-pi-compat";

let tempRoot: string | undefined;

afterEach(async () => {
	if (tempRoot) await fs.rm(tempRoot, { recursive: true, force: true });
	tempRoot = undefined;
});

async function writeTool(name: string, source: string): Promise<string> {
	tempRoot ??= await fs.mkdtemp(path.join(os.tmpdir(), "omp-custom-tool-loader-"));
	const filePath = path.join(tempRoot, name);
	await Bun.write(filePath, source);
	return filePath;
}

function load(...entries: Array<string | ToolPathWithSource>) {
	const paths = entries.map(entry => (typeof entry === "string" ? { path: entry } : entry));
	return loadCustomTools(paths, tempRoot ?? os.tmpdir(), []);
}

const toolNames = (result: CustomToolsLoadResult) => result.tools.map(tool => tool.tool.name);

/** Tool object literal; `description` and `parameters` are JS expressions. */
const toolObject = (name: string, description = '"d"', parameters = "api.arktype({})") =>
	`{ name: "${name}", label: "${name}", description: ${description}, parameters: ${parameters}, async execute() { return { content: [{ type: "text", text: "ok" }] }; } }`;

/** ESM tool module: `prelude` lines, then a default factory returning `toolObject(name, description)`. */
const esmTool = (name: string, description = '"d"', prelude: string[] = []) =>
	[...prelude, `export default api => (${toolObject(name, description)});`].join("\n");

const VALID_TOOL_SOURCE = esmTool("safe_custom_tool");
const TEST_SOURCE: NonNullable<ToolPathWithSource["source"]> = {
	provider: "plugin",
	providerName: "Regression Plugin",
	level: "user",
};

describe("custom tool loader", () => {
	it("injects callable omptype-backed zod schemas through validation and wire emission", async () => {
		const toolPath = await writeTool(
			"zod-wire.js",
			`export default api => (${toolObject("zod_wire_tool", '"d"', 'api.arktype({ path: api.arktype("string") })')});`,
		);
		const result = await load(toolPath);
		expect(result.errors).toEqual([]);
		const tool = result.tools[0]!.tool;
		const call = (id: string, args: Record<string, unknown>) =>
			validateToolArguments(tool, { type: "toolCall", id, name: tool.name, arguments: args });

		expect(call("valid", { path: "README.md" })).toEqual({ path: "README.md" });
		expect(() => call("invalid", {})).toThrow('Validation failed for tool "zod_wire_tool"');
		expect(toolWireSchema(tool)).toMatchObject({
			type: "object",
			properties: { path: { type: "string" } },
			required: ["path"],
		});
	});

	// #1704: CLI-shaped modules exit on failure; without the guard the test process dies.
	it.each([
		["synchronously at import time", "function main() { try { doWork(); } catch { process.exit(1); } }\nmain();", 1],
		["from its factory", "export default () => {\n\tprocess.exit(3);\n};", 3],
	])("skips a tool that calls process.exit %s and still loads later valid tools", async (_label, source, code) => {
		const exitingTool = await writeTool("exit.js", source);
		const result = await load(exitingTool, await writeTool("valid.js", VALID_TOOL_SOURCE));

		expect(toolNames(result)).toEqual(["safe_custom_tool"]);
		expect(result.errors).toEqual([{ path: exitingTool, error: expect.stringContaining(`process.exit(${code})`) }]);
	});

	it("reports an entry missing a name instead of throwing", async () => {
		const toolPath = await writeTool(
			"missing-name.js",
			'export default api => ({ description: "d", parameters: api.arktype({}), async execute() { return { content: [] }; } });',
		);
		const result = await load({ path: toolPath, source: TEST_SOURCE });

		expect(result.tools).toEqual([]);
		expect(result.errors).toEqual([
			{ path: toolPath, source: TEST_SOURCE, error: expect.stringContaining("index 0") },
		]);
		expect(result.errors[0]?.error.toLowerCase()).toContain("invalid");
		expect(result.errors[0]?.error).toContain("string name");
	});

	it("keeps valid tools from a mixed array and reports the null entry", async () => {
		const toolPath = await writeTool(
			"mixed-array.js",
			`export default api => [${toolObject("mixed_valid_tool")}, null];`,
		);
		const result = await load({ path: toolPath, source: TEST_SOURCE });

		expect(toolNames(result)).toEqual(["mixed_valid_tool"]);
		expect(result.tools[0]).toMatchObject({ path: toolPath, source: TEST_SOURCE });
		expect(result.errors).toEqual([
			{ path: toolPath, source: TEST_SOURCE, error: expect.stringContaining("index 1") },
		]);
		expect(result.errors[0]?.error.toLowerCase()).toContain("invalid");
	});

	// #5618: an MCP-wrapping tool attaching a stdin consumer at import steals Bun's single stdin
	// reader; the guard must restore stdin on the success path too.
	it("restores host stdin after a tool hijacks it at import time (#5618)", async () => {
		const hijackTool = await writeTool(
			"stdin-hijack.js",
			esmTool("stdin_hijack_tool", '"d"', ['process.stdin.on("data", () => {});', "process.stdin.resume();"]),
		);
		const dataBefore = process.stdin.listenerCount("data");
		const pausedBefore = process.stdin.isPaused();
		try {
			expect(toolNames(await load(hijackTool))).toEqual(["stdin_hijack_tool"]);
			expect(process.stdin.listenerCount("data")).toBe(dataBefore);
			expect(process.stdin.isPaused()).toBe(pausedBefore);
		} finally {
			// Keep a regressed guard from poisoning later files.
			for (const listener of process.stdin.listeners("data").slice(dataBefore)) {
				process.stdin.removeListener("data", listener as (...args: unknown[]) => void);
			}
			if (pausedBefore && !process.stdin.isPaused()) process.stdin.pause();
		}
	});

	it("resumes host stdin when a tool pauses it at import time", async () => {
		const pausedBefore = process.stdin.isPaused();
		if (pausedBefore) process.stdin.resume();
		const pauseTool = await writeTool(
			"stdin-pause.js",
			esmTool("stdin_pause_tool", '"d"', ["process.stdin.pause();"]),
		);
		try {
			expect(toolNames(await load(pauseTool))).toEqual(["stdin_pause_tool"]);
			expect(process.stdin.isPaused()).toBeFalse();
		} finally {
			if (pausedBefore) process.stdin.pause();
			else process.stdin.resume();
		}
	});

	// #5744: a factory re-run while the TUI is live must not strip ProcessTerminal's input handler.
	it("reinstates a host stdin listener a tool removes at import time (#5744)", async () => {
		const stripTool = await writeTool(
			"stdin-strip.js",
			esmTool("stdin_strip_tool", '"d"', ['process.stdin.removeAllListeners("data");']),
		);
		const hostListener = (): void => {};
		process.stdin.on("data", hostListener);
		const dataBefore = process.stdin.listenerCount("data");
		try {
			expect(toolNames(await load(stripTool))).toEqual(["stdin_strip_tool"]);
			expect(process.stdin.listenerCount("data")).toBe(dataBefore);
			expect(process.stdin.listeners("data")).toContain(hostListener);
		} finally {
			process.stdin.removeListener("data", hostListener);
		}
	});
});

describe("custom tool host package imports", () => {
	// Tools live outside any workspace, so `@oh-my-pi/*` and legacy scopes must resolve to the host copy.
	it.each(["@oh-my-pi/pi-utils", "@mariozechner/pi-utils"])("resolves %s to the host copy", async specifier => {
		const toolPath = await writeTool(
			"host_import.ts",
			esmTool("host_import_tool", '"logger is " + typeof logger.warn', [`import { logger } from "${specifier}";`]),
		);
		const result = await load(toolPath);
		expect(result.errors).toEqual([]);
		expect(result.tools[0]?.tool.description).toBe("logger is function");
	});

	it("evaluates a tool's modules once and shares them between tools and loads", async () => {
		const counterKey = `__ompToolHelperEvaluations_${crypto.randomUUID().replaceAll("-", "")}`;
		await writeTool(
			"shared.ts",
			`globalThis.${counterKey} = (globalThis.${counterKey} ?? 0) + 1;\nexport const token = {};`,
		);
		const first = await writeTool("first.ts", esmTool("first_tool", '"first"', ['import "./shared.ts";']));
		const second = await writeTool("second.ts", esmTool("second_tool", '"second"', ['import "./shared.ts";']));

		const sessionA = await load(first, second);
		const sessionB = await load(first, second);

		expect(sessionA.errors).toEqual([]);
		expect(toolNames(sessionB)).toEqual(["first_tool", "second_tool"]);
		expect(Reflect.get(globalThis, counterKey)).toBe(1);
		// Each load still calls the factory, so sessions get their own tool objects.
		expect(sessionB.tools[0]?.tool).not.toBe(sessionA.tools[0]?.tool);
	});

	it("rebinds an evaluated tool without rereading edited helpers, but explicit reload sees the edits", async () => {
		const helper = await writeTool("version.ts", 'export const version = "first";');
		const entry = await writeTool(
			"entry.ts",
			esmTool("version", "version", ['import { version } from "./version";']),
		);
		expect((await load(entry)).tools[0]?.tool.description).toBe("first");

		await Bun.write(helper, 'import "@mariozechner/pi-tui";');
		const rebound = await load(entry);
		expect(rebound.errors).toEqual([]);
		expect(rebound.tools[0]?.tool.description).toBe("first");
		await expect(loadLegacyPiModule(entry)).rejects.toThrow("@mariozechner/pi-tui");
	});

	it("rewrites an escaped global require in an otherwise standalone entry", async () => {
		const entry = await writeTool(
			"escaped.ts",
			esmTool("escaped", "typeof logger.warn", ['const { logger } = re\\u0071uire("@oh-my-pi/pi-utils");']),
		);
		const result = await load(entry);
		expect(result.errors).toEqual([]);
		expect(result.tools[0]?.tool.description).toBe("function");
	});

	it("retries a corrected tool whose plain module preparation failed", async () => {
		const entry = await writeTool("corrected.ts", 'import "@mariozechner/pi-tui";');
		expect((await load(entry)).errors[0]?.error).toContain("@mariozechner/pi-tui");

		await Bun.write(entry, VALID_TOOL_SOURCE);
		expect(toolNames(await load(entry))).toEqual(["safe_custom_tool"]);
	});

	it("finishes each factory before evaluating the next configured module", async () => {
		const later = await writeTool("later.ts", 'throw new Error("loaded too early");');
		const first = await writeTool(
			"first.ts",
			`export default async () => {
				await Bun.write(${JSON.stringify(later)}, ${JSON.stringify(esmTool("later", '"ready"'))});
				return [];
			};`,
		);
		const result = await load(first, later);
		expect(result.errors).toEqual([]);
		expect(toolNames(result)).toEqual(["later"]);
	});

	it("loads a CommonJS tool whose transpiled default export is the factory", async () => {
		const toolPath = await writeTool(
			"transpiled.cjs",
			`Object.defineProperty(exports, "__esModule", { value: true });\nexports.default = api => (${toolObject("transpiled_tool")});`,
		);
		const result = await load(toolPath);
		expect(result.errors).toEqual([]);
		expect(toolNames(result)).toEqual(["transpiled_tool"]);
	});
});
