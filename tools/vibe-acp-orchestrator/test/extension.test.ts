/**
 * The `delegate_to_vibe` extension tool against a fake `vibe-acp` executable:
 * registration surface, scoped cwd, summary/details, stop-reason refusal, and
 * abort teardown.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as zod from "@oh-my-pi/omptype/zod";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@oh-my-pi/pi-coding-agent";
import { createVibeExtension, TOOL_NAME } from "../src/extension";
import { makeWorkspace, type Workspace } from "./helpers";

const FIXTURE = path.join(import.meta.dir, "fixtures", "fake-vibe-acp.ts");

let ws: Workspace;
let scripts = 0;
beforeEach(async () => {
	ws = await makeWorkspace();
});
afterEach(() => ws.cleanup());

/**
 * A fake `vibe-acp` with its mode baked in: the tool passes the caller's
 * environment through unchanged, so fixture settings ride in the script.
 */
async function fakeAgent(env: Record<string, string>): Promise<string> {
	const dir = path.join(ws.base, `bin-${scripts++}`);
	await fs.mkdir(dir);
	const exports = Object.entries(env)
		.map(([name, value]) => `export ${name}='${value}'\n`)
		.join("");
	const agent = path.join(dir, "vibe-acp");
	await fs.writeFile(agent, `#!/bin/sh\n${exports}exec '${process.execPath}' '${FIXTURE}' "$@"\n`, { mode: 0o755 });
	return agent;
}

/** Loads the extension into a minimal API stub and returns everything it registered. */
function load(agentPath = "/nonexistent/vibe-acp"): { tools: ToolDefinition[]; calls: string[] } {
	const tools: ToolDefinition[] = [];
	const calls: string[] = [];
	const api = new Proxy(
		{ zod, registerTool: (tool: ToolDefinition) => tools.push(tool) },
		{
			get(target, key) {
				if (key in target) return target[key as keyof typeof target];
				calls.push(String(key));
				return () => undefined;
			},
		},
	);
	// Stub: only `zod` and `registerTool` are real; any other API use is recorded in `calls`.
	createVibeExtension({ agent: agentPath })(api as unknown as ExtensionAPI);
	return { tools, calls };
}

async function call(
	params: Record<string, unknown>,
	mode: string,
	signal?: AbortSignal,
	env: Record<string, string> = {},
) {
	const [tool] = load(await fakeAgent({ FAKE_VIBE_MODE: mode, ...env })).tools;
	// Stub context: the tool reads only `cwd`.
	const ctx = { cwd: ws.root } as ExtensionContext;
	return tool.execute("call-1", params, signal, undefined, ctx);
}

function alive(pid: number): boolean {
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		return stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3) !== "Z";
	} catch {
		return false;
	}
}

describe("delegate_to_vibe extension", () => {
	it("registers exactly one tool and nothing else (no provider)", () => {
		const { tools, calls } = load();
		expect(tools.map(tool => tool.name)).toEqual([TOOL_NAME]);
		expect(calls).toEqual([]);
	});

	it("returns Vibe's text with a credential-free summary and usage", async () => {
		const result = await call({ task: "list files" }, "script");
		expect(result.isError).toBe(false);
		const text = result.content[0]?.type === "text" ? result.content[0].text : "";
		expect(text).toStartWith("hello done\n\n[vibe completed; stop=end_turn; model=deepseek-v4-1-flash-1017 (set)");
		expect(result.details).toMatchObject({
			outcome: "completed",
			stopReason: "end_turn",
			sessionId: "fake-session",
			cwd: ".",
			model: { requested: "DeepSeek V4.1 Flash", status: "set", current: "deepseek-v4-1-flash-1017" },
			toolCalls: 2,
			permissions: { allow_once: 1, reject_once: 1, cancelled: 0 },
			fileReads: 1,
			fileWrites: 0,
			refusedRequests: 1,
			usage: { totalTokens: 3, inputTokens: 2, outputTokens: 1 },
			agentExitCode: 0,
		});
		await expect(fs.access(path.join(ws.root, "out", "result.txt"))).rejects.toThrow();
	});

	it("writes only with write=true and only inside cwd", async () => {
		const result = await call({ task: "write", write: true }, "script");
		expect(result.details).toMatchObject({ fileWrites: 1 });
		expect(await fs.readFile(path.join(ws.root, "out", "result.txt"), "utf8")).toBe("written");
	});

	it("rejects a cwd outside the session cwd before spawning", async () => {
		for (const cwd of ["..", ws.outside, "escape"]) {
			const result = await call({ task: "x", cwd }, "script");
			expect(result.isError).toBe(true);
			expect(result.content).toEqual([
				{ type: "text", text: "delegate_to_vibe refused: session cwd is outside the allowed root" },
			]);
		}
	});

	it("refuses non-end_turn and unknown stop reasons", async () => {
		for (const reason of ["max_tokens", "paused"]) {
			const result = await call({ task: "x" }, `stop:${reason}`);
			expect(result.isError).toBe(true);
			expect(result.details).toMatchObject({
				outcome: "failed",
				stopReason: reason,
				error: `refused stop reason ${reason}`,
			});
		}
	});

	// Real process tree on purpose: the abort must reach the child and kill its grandchildren.
	it("propagates abort and tears down the Vibe process tree", async () => {
		const pidFile = path.join(ws.base, "pids");
		const controller = new AbortController();
		const pending = call({ task: "hang" }, "hang", controller.signal, { FAKE_VIBE_PIDFILE: pidFile });
		while (!(await Bun.file(pidFile).exists())) await Bun.sleep(20);
		controller.abort(new Error("caller aborted"));
		const result = await pending;
		expect(result.isError).toBe(true);
		expect(result.details).toMatchObject({ outcome: "aborted", error: "caller aborted" });
		const pids = (await fs.readFile(pidFile, "utf8")).split(" ").map(Number);
		for (const pid of pids) expect(alive(pid)).toBe(false);
	}, 15_000);
});
