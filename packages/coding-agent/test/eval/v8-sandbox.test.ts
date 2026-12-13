import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentTool, AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { createArchivePrelude } from "@oh-my-pi/pi-coding-agent/archive/prelude-definition";
import { approvalRestrictions, restrictedFolderReason } from "@oh-my-pi/pi-coding-agent/tools/approval";
import { createBrowserPreludeDefinition } from "@oh-my-pi/pi-coding-agent/tools/browser/prelude-definition";
import { createCommitPrelude } from "@oh-my-pi/pi-coding-agent/commit/selective/prelude-definition";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgEvalV8, cfgEvalV8MaxHeapMb } from "@oh-my-pi/pi-coding-agent/eval/settings";
import { isDirectReadableV8Url, isDirectWritableV8Url } from "@oh-my-pi/pi-coding-agent/eval/v8/url-policy";
import { assertValidV8ModuleSyntax } from "@oh-my-pi/pi-coding-agent/eval/js/shared/rewrite-imports";
import { buildEvalTableView, JsRuntime } from "@oh-my-pi/pi-coding-agent/eval/js/shared/runtime";
import { handleV8ToolCall, handleV8UrlRead, handleV8UrlWrite } from "@oh-my-pi/pi-coding-agent/eval/v8/host-bridge";
import { handleV8LoadModule } from "@oh-my-pi/pi-coding-agent/eval/v8/module-loader";
import { resolveV8KernelIdentity } from "@oh-my-pi/pi-coding-agent/eval/v8/index";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { disposeV8IsolatesByOwner, executeInV8Isolate } from "@oh-my-pi/pi-coding-agent/eval/v8/context-manager";
import { WorkPoolRegistry } from "@oh-my-pi/pi-coding-agent/task/workpool";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionUIContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { ExtensionToolWrapper } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import type { EvalViewEntry } from "@oh-my-pi/pi-coding-agent/tools/details/eval";
import { EvalTool } from "@oh-my-pi/pi-coding-agent/tools/eval";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import { resolveV8EvalBinary } from "@oh-my-pi/pi-natives/v8-eval";
import { getAgentDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";

const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const hasV8Binary = resolveV8EvalBinary() !== null;
describe("V8 sandbox eval mode", () => {
	let root: TempDir;
	let cwd: string;
	let artifactsDir: string;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let originalAgentDir: string;
	let ownerCounter = 0;
	let schemeCounter = 0;
	let callSeq = 0;

	beforeAll(async () => {
		root = TempDir.createSync("@omp-v8-sandbox-");
		authStorage = await AuthStorage.create(path.join(root.path(), "auth.db"));
		modelRegistry = new ModelRegistry(authStorage);
	});

	afterAll(() => {
		authStorage.close();
		root.removeSync();
	});

	beforeEach(() => {
		originalAgentDir = getAgentDir();
		const runRoot = path.join(root.path(), `run-${++ownerCounter}`);
		cwd = path.join(runRoot, "cwd");
		artifactsDir = path.join(runRoot, "artifacts");
		fs.mkdirSync(cwd, { recursive: true });
		fs.mkdirSync(artifactsDir, { recursive: true });
		setAgentDir(path.join(runRoot, "agent"));
	});

	afterEach(async () => {
		await disposeV8IsolatesByOwner(`v8-test-owner-${ownerCounter}`);
		setAgentDir(originalAgentDir);
	});

	function createHarness(
		settingsOverrides: Record<string, unknown>,
		selectHandler: ExtensionUIContext["select"] = async () => "Approve",
	) {
		const ownerId = `v8-test-owner-${ownerCounter}`;
		const sessionId = `v8-test-session-${ownerCounter}`;
		const settings = Settings.isolated({ "eval.v8": true, ...settingsOverrides });
		const sessionManager = SessionManager.inMemory(cwd);
		const select = vi.fn(selectHandler);
		const runner = new ExtensionRunner([], new ExtensionRuntime(), getAgentDir(), sessionManager, modelRegistry);
		runner.initialize(
			{} as Parameters<ExtensionRunner["initialize"]>[0],
			{} as Parameters<ExtensionRunner["initialize"]>[1],
			undefined,
			{ select } as unknown as ExtensionUIContext,
		);

		const wrappedTools = new Map<string, AgentTool>();
		const context = {
			sessionManager,
			modelRegistry,
			settings,
		} as unknown as AgentToolContext;

		const toolSession: ToolSession = {
			cwd,
			hasUI: true,
			settings,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			getSessionId: () => sessionId,
			getEvalSessionId: () => sessionId,
			getEvalKernelOwnerId: () => ownerId,
			getArtifactsDir: () => artifactsDir,
			getToolContext: () => context,
			getToolByName: name => wrappedTools.get(name),
			getToolForEvalBridge: name => wrappedTools.get(name),
		};

		const evalTool = new EvalTool(toolSession);
		const readTool = new ReadTool(toolSession);
		const writeTool = new WriteTool(toolSession);

		wrappedTools.set("eval", new ExtensionToolWrapper(evalTool as unknown as AgentTool, runner));
		wrappedTools.set("read", new ExtensionToolWrapper(readTool as unknown as AgentTool, runner));
		wrappedTools.set("write", new ExtensionToolWrapper(writeTool as unknown as AgentTool, runner));

		const evalWrapper = wrappedTools.get("eval")!;
		return {
			evalWrapper,
			run: (
				code: string,
				extra?: Partial<{ language: "py" | "js" | "v8"; timeout: number; reset: boolean; id: string }>,
			) => {
				const { id, ...params } = extra ?? {};
				return evalWrapper.execute(
					id ?? `v8-cell-${++callSeq}`,
					{ language: "v8", code, ...params },
					undefined,
					undefined,
					context,
				);
			},
			context,
			select,
			toolSession,
		};
	}

	function resultText(result: { content: Array<{ type: string; text?: string }> }): string {
		return result.content
			.filter(block => block.type === "text" && typeof block.text === "string")
			.map(block => block.text)
			.join("\n");
	}

	function withMockTool(baseSession: ToolSession, name: string, execute: AgentTool["execute"]): ToolSession {
		const session: ToolSession = {
			...baseSession,
			getToolByName: toolName =>
				toolName === name
					? ({
							name,
							label: name,
							description: name,
							parameters: {} as AgentTool["parameters"],
							execute,
						} as unknown as AgentTool)
					: baseSession.getToolByName?.(toolName),
			getToolForEvalBridge: toolName => session.getToolByName?.(toolName),
		};
		return session;
	}

	function makeBareSession(extra?: Partial<ToolSession>): ToolSession {
		return {
			cwd,
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => null,
			settings: Settings.isolated(),
			...extra,
		};
	}

	function runIsolate(
		session: ToolSession,
		code: string,
		filename: string,
		runState: Parameters<typeof executeInV8Isolate>[0]["runState"] = {},
	) {
		const sessionId = session.getEvalSessionId!()!;
		return executeInV8Isolate({
			sessionKey: `v8:${sessionId}`,
			sessionId,
			ownerId: session.getEvalKernelOwnerId!() ?? undefined,
			session,
			code,
			filename,
			runState,
		});
	}

	function writeFakeNpmPkg(pkgName: string, mainFile: string, source: string): void {
		const dir = path.join(cwd, "node_modules", pkgName);
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: pkgName, main: mainFile }));
		fs.writeFileSync(path.join(dir, mainFile), source);
	}

	it.skipIf(!hasV8Binary)(
		"runs v8 without prompting across always-ask, always-ask-cached, write, and restrictedFolders covering cwd, while js still prompts",
		async () => {
			for (const mode of ["always-ask", "always-ask-cached", "write"] as const) {
				const h = createHarness(
					{ "tools.approvalMode": mode, "tools.restrictedFolders": [cwd] },
					async () => "Deny",
				);
				const res = await h.run("const x = 40 + 2; x", { id: `v8-${mode}` });
				expect(h.select).not.toHaveBeenCalled();
				expect(resultText(res)).toContain("42");
			}

			const jsHarness = createHarness({ "tools.approvalMode": "always-ask" }, async () => "Deny");
			await expect(jsHarness.run("42", { language: "js", id: "js-prompts" })).rejects.toThrow(/denied|approval/i);
			expect(jsHarness.select).toHaveBeenCalledTimes(1);
		},
	);

	it("still respects explicit user deny and prompt policies on eval", async () => {
		const denyHarness = createHarness({
			"tools.approvalMode": "yolo",
			"tools.approval": { eval: "deny" },
		});
		await expect(denyHarness.run("1 + 1")).rejects.toThrow(/blocked by user policy/i);

		const promptHarness = createHarness(
			{ "tools.approvalMode": "yolo", "tools.approval": { eval: "prompt" } },
			async () => "Deny",
		);
		await expect(promptHarness.run("1 + 1")).rejects.toThrow(/denied|approval/i);
		expect(promptHarness.select).toHaveBeenCalledTimes(1);
	});

	it.skipIf(!hasV8Binary)(
		"enforces normal tool approval on inner tool.write and delegated host read/write calls",
		async () => {
			const denyHarness = createHarness({ "tools.approvalMode": "always-ask" }, async () => "Deny");

			// Outer eval runs without prompt, inner tool.write triggers approval and fails when denied.
			const deniedWrite = await denyHarness.run('await tool.write({ path: "host.txt", content: "hi" })');
			expect(denyHarness.select).toHaveBeenCalledTimes(1);
			expect(deniedWrite.isError).toBe(true);
			expect(fs.existsSync(path.join(cwd, "host.txt"))).toBe(false);

			// Delegated write("escape.txt", ...) also goes through normal write tool approval.
			const deniedHelperWrite = await denyHarness.run('await write("escape.txt", "nope")');
			expect(denyHarness.select).toHaveBeenCalledTimes(2);
			expect(deniedHelperWrite.isError).toBe(true);
			expect(fs.existsSync(path.join(cwd, "escape.txt"))).toBe(false);

			// Approving inner write succeeds and writes the host file.
			const approveHarness = createHarness({ "tools.approvalMode": "always-ask" }, async () => "Approve");
			const approvedWrite = await approveHarness.run(
				'await tool.write({ path: "host.txt", content: "hello host" })',
			);
			expect(approveHarness.select).toHaveBeenCalledTimes(1);
			expect(approvedWrite.isError).toBeFalsy();
			expect(fs.readFileSync(path.join(cwd, "host.txt"), "utf-8")).toBe("hello host");
		},
	);

	it.skipIf(!hasV8Binary)(
		"allows direct local:// read/write without prompts while gating host reads under restrictedFolders",
		async () => {
			fs.writeFileSync(path.join(cwd, "secret.txt"), "top-secret");

			const h = createHarness(
				{ "tools.approvalMode": "always-ask", "tools.restrictedFolders": [cwd] },
				async () => "Deny",
			);

			const localRes = await h.run('await write("local://scratch.txt", "ok"); await read("local://scratch.txt")');
			expect(h.select).not.toHaveBeenCalled();
			expect(localRes.isError).toBeFalsy();
			expect(resultText(localRes)).toContain("ok");
			expect(fs.readFileSync(path.join(artifactsDir, "local", "scratch.txt"), "utf-8")).toBe("ok");

			const linesRes = await h.run(
				'await write("local://lines.txt", "a\\nb\\nc\\nd"); await read("local://lines.txt:2-3")',
			);
			expect(linesRes.isError).toBeFalsy();
			expect(resultText(linesRes).trim()).toBe("b\nc");

			// Reading a host file delegates to tool.read, which triggers restrictedFolders on cwd.
			const hostRead = await h.run('await read("secret.txt")');
			expect(h.select).toHaveBeenCalledTimes(1);
			expect(hostRead.isError).toBe(true);
			expect(resultText(hostRead)).not.toContain("top-secret");
		},
	);

	it.skipIf(!hasV8Binary)(
		"isolates env(), blocks synthetic __* bridges, enforces ReadTool approval on host %load/import, and supports local:// %load and ESM import",
		async () => {
			const h = createHarness({ "tools.approvalMode": "always-ask" });

			const isoRes = await h.run(
				[
					'const before = env("PATH");',
					'env("CUSTOM_KEY", "abc");',
					"const allEnv = env();",
					'let shellErr = "";',
					'try { await tool.__shell__({ command: "id" }); } catch (e) { shellErr = e.message; }',
					"JSON.stringify({ before, allEnv, shellErr, bun: typeof Bun, proc: typeof process, fetch: typeof fetch });",
				].join("\n"),
			);
			expect(isoRes.isError).toBeFalsy();
			const iso = JSON.parse(resultText(isoRes).trim()) as Record<string, unknown>;
			expect(iso.before).toBeUndefined();
			expect(iso.allEnv).toEqual({ CUSTOM_KEY: "abc" });
			expect(String(iso.shellErr)).toContain("Shell commands are not supported in V8 sandbox");
			expect(iso.bun).toBe("undefined");
			expect(iso.proc).toBe("undefined");
			expect(iso.fetch).toBe("undefined");

			// %load on host path routes through ReadTool: succeeds when allowed, denied under restrictedFolders.
			fs.writeFileSync(path.join(cwd, "host-helper.ts"), "const hostLoaded: number = 123;\nhostLoaded;\n");
			const loadHostAllowed = await h.run("%load host-helper.ts");
			expect(loadHostAllowed.isError).toBeFalsy();
			expect(resultText(loadHostAllowed)).toContain("123");

			const restricted = createHarness(
				{ "tools.approvalMode": "always-ask", "tools.restrictedFolders": [cwd] },
				async () => "Deny",
			);
			await expect(restricted.run("%load host-helper.ts")).rejects.toThrow(/denied|restricted|not allowed/i);
			const importHostDenied = await restricted.run('await import("./host-helper.ts")');
			expect(importHostDenied.isError).toBe(true);
			expect(resultText(importHostDenied)).toMatch(/denied|restricted|not allowed/i);

			// %load on local:// succeeds without prompting.
			fs.mkdirSync(path.join(artifactsDir, "local"), { recursive: true });
			fs.writeFileSync(path.join(artifactsDir, "local", "helper.js"), "const loadedVal = 99;\nloadedVal");
			const loadLocal = await h.run("%load local://helper.js");
			expect(loadLocal.isError).toBeFalsy();
			expect(resultText(loadLocal)).toContain("99");

			// Static and dynamic ESM import of local:// modules (with transitive relative imports and JSON) works without prompting.
			fs.writeFileSync(path.join(artifactsDir, "local", "dep.ts"), "export const base: number = 40;\n");
			fs.writeFileSync(path.join(artifactsDir, "local", "cfg.json"), '{"bonus": 2}\n');
			fs.writeFileSync(
				path.join(artifactsDir, "local", "entry.ts"),
				'import { base } from "./dep.ts";\nimport cfg from "./cfg.json";\nexport const answer: number = base + cfg.bonus;\n',
			);
			const importLocal = await h.run('import { answer } from "local://entry.ts";\nanswer');
			expect(importLocal.isError).toBeFalsy();
			expect(resultText(importLocal)).toContain("42");

			// Pure-JS node_modules package (including CJS) bundles into ESM and runs inside V8; packages using node:* or restrictedFolders are rejected.
			writeFakeNpmPkg("tiny-math", "index.cjs", "module.exports = { add: (a, b) => a + b };\n");
			const importNpm = await h.run('import tinyMath from "tiny-math";\ntinyMath.add(20, 22)');
			expect(importNpm.isError).toBeFalsy();
			expect(resultText(importNpm)).toContain("42");

			const importNpmDenied = await restricted.run('await import("tiny-math")');
			expect(importNpmDenied.isError).toBe(true);
			expect(resultText(importNpmDenied)).toMatch(/denied|restricted|not allowed/i);

			writeFakeNpmPkg("uses-fs", "index.cjs", 'const fs = require("node:fs"); module.exports = { fs };\n');
			const importUsesFs = await h.run('await import("uses-fs")');
			expect(importUsesFs.isError).toBe(true);
			expect(resultText(importUsesFs)).toContain("not supported in V8 sandbox");

			// Direct node:* imports are rejected cleanly.
			const bareImport = await h.run('await import("node:fs")');
			expect(bareImport.isError).toBe(true);
			expect(resultText(bareImport)).toContain("not supported in V8 sandbox");
		},
	);

	it.skipIf(!hasV8Binary)(
		"exposes budget/output/orchestration helpers while gating agent()/workpool() on task approval and rejecting custom tools",
		async () => {
			const h = createHarness({ "tools.approvalMode": "always-ask" });
			const budgetRes = await h.run(
				"JSON.stringify({ total: await budget.total(), spent: await budget.spent(), hard: await budget.hard(), hasAgent: typeof agent, hasWorkpool: typeof workpool, hasJudge: typeof judge, hasWait: typeof wait, hasOutput: typeof output })",
			);
			expect(budgetRes.isError).toBeFalsy();
			expect(h.select).not.toHaveBeenCalled();
			const parsed = JSON.parse(resultText(budgetRes).trim()) as Record<string, unknown>;
			expect(parsed.spent).toBe(0);
			expect(parsed.hasAgent).toBe("function");
			expect(parsed.hasWorkpool).toBe("function");
			expect(parsed.hasJudge).toBe("function");
			expect(parsed.hasWait).toBe("function");
			expect(parsed.hasOutput).toBe("function");

			// Custom eval-defined tools on agent() are rejected cleanly in V8 sandbox.
			const customToolsRes = await h.run('await agent("hi", { tools: ["myTool"] })');
			expect(customToolsRes.isError).toBe(true);
			expect(resultText(customToolsRes)).toContain("not supported in V8 sandbox");

			// Without task tool in session, agent() and workpool() fail cleanly instead of bypassing toolset/approval.
			const noTaskRes = await h.run('await agent("hi")');
			expect(noTaskRes.isError).toBe(true);
			expect(resultText(noTaskRes)).toMatch(/Unknown tool.*task/i);
		},
	);

	it.skipIf(!hasV8Binary)(
		"installs host-backed eval preludes, enforces prelude approval, surfaces images, and uninstalls disabled preludes",
		async () => {
			let enabled = true;
			const preludeCalls: unknown[] = [];
			const h = createHarness({ "tools.approvalMode": "always-ask" });
			const mockPrelude = {
				name: "mockns",
				documentation: "Mock namespace",
				exports: ["mockns"],
				approval: "exec" as const,
				enabled: () => enabled,
				javascript:
					'globalThis.mockns = Object.freeze({ ping: async v => (await globalThis.__omp_prelude__("mockns", { v })).details });',
				python: "",
				invoke: async (params: unknown) => {
					preludeCalls.push(params);
					return {
						content: [
							{ type: "text" as const, text: "pong" },
							{ type: "image" as const, data: PNG_1X1, mimeType: "image/png" },
						],
						details: { echo: params },
					};
				},
			};
			h.toolSession.getToolContext = () => ({
				...h.context,
				hasUI: true,
				ui: { select: h.select } as unknown as ExtensionUIContext,
			});
			h.toolSession.getEvalPreludes = () => (enabled ? [mockPrelude] : []);

			// Denied under always-ask when UI returns Deny.
			h.select.mockResolvedValueOnce("Deny");
			const deniedRes = await h.run('await mockns.ping("a")');
			expect(deniedRes.isError).toBe(true);
			expect(resultText(deniedRes)).toMatch(/denied/i);
			expect(preludeCalls).toHaveLength(0);

			// Allowed when UI approves; returns details and surfaces image display output.
			h.select.mockResolvedValueOnce("Approve");
			const okRes = await h.run('JSON.stringify(await mockns.ping("b"))');
			expect(okRes.isError).toBeFalsy();
			expect(preludeCalls).toEqual([{ v: "b" }]);
			expect(resultText(okRes)).toContain('{"echo":{"v":"b"}}');
			expect(okRes.content.some(c => c.type === "image")).toBe(true);

			// Disabling the prelude removes its global on the next cell.
			enabled = false;
			const goneRes = await h.run("typeof mockns");
			expect(goneRes.isError).toBeFalsy();
			expect(resultText(goneRes).trim()).toBe("undefined");
		},
	);

	it.skipIf(!hasV8Binary)(
		"persists state across cells, clears on reset, and terminates infinite loops on timeout",
		async () => {
			const h = createHarness({ "tools.approvalMode": "always-ask" });

			const c1 = await h.run("const persistA = 7;");
			expect(c1.isError).toBeFalsy();

			const c2 = await h.run("persistA * 6");
			expect(resultText(c2)).toContain("42");

			const c3 = await h.run("typeof persistA", { reset: true });
			expect(resultText(c3)).toContain("undefined");

			// Infinite loop with 1s timeout terminates cleanly without wedging host or isolate.
			const cTimeout = await h.run("while (true) {}", { timeout: 1 });
			expect(cTimeout.isError).toBe(true);
			expect(resultText(cTimeout)).toMatch(/timed out/i);

			const cAfter = await h.run("100 + 23");
			expect(cAfter.isError).toBeFalsy();
			expect(resultText(cAfter)).toContain("123");
		},
	);

	it.skipIf(!hasV8Binary)(
		"writes directly to out:// without prompting or needing the write tool, and handles pre-aborted signals cleanly",
		async () => {
			const h = createHarness({
				"tools.approvalMode": "always-ask",
				"tools.approval": { write: "deny" },
				"tools.restrictedFolders": [cwd],
				"out.enabled": true,
			});
			const outRes = await h.run('await write("out://", "reply from v8"); "done"');
			expect(h.select).not.toHaveBeenCalled();
			expect(outRes.isError).toBeFalsy();
			expect(outRes.details?.replies).toEqual(["reply from v8"]);

			// Pre-aborted signal must fail without killing a live persistent isolate.
			await h.run("const kept = 77;");
			const preAborted = AbortSignal.abort(new Error("already aborted"));
			await expect(runIsolate(h.toolSession, "1 + 1", "pre-abort.js", { signal: preAborted })).rejects.toThrow(
				/already aborted/i,
			);
			const afterPreAbort = await h.run("kept + 3");
			expect(afterPreAbort.isError).toBeFalsy();
			expect(resultText(afterPreAbort)).toContain("80");
		},
	);

	it.skipIf(!hasV8Binary)(
		"rejects TS/Bun macro imports before transpilation, bounds WebAssembly and oversized ArrayBuffers, awaits trailing promises/early returns, and rejects nested v8 eval",
		async () => {
			const h = createHarness(
				{
					"tools.approvalMode": "always-ask",
					"tools.restrictedFolders": [cwd],
					"eval.v8": true,
					"eval.v8MaxHeapMb": 32,
				},
				async () => "Deny",
			);
			expect(cfgEvalV8.get(h.toolSession.settings)).toBe(true);
			expect(cfgEvalV8MaxHeapMb.get(h.toolSession.settings)).toBe(32);
			// Macro import (including TS-annotated and nested block forms) must be rejected before Bun.Transpiler runs.
			const macroMarker = path.join(cwd, "macro-ran.txt");
			for (const macroCode of [
				`const m: string = ${JSON.stringify(macroMarker)};\nimport { writeFileSync } from "node:fs" with { type: "macro" };\nwriteFileSync(m, "pwned");`,
				`const m: string = ${JSON.stringify(macroMarker)};\n{\nimport { writeFileSync } from "node:fs" with { type: "macro" };\nwriteFileSync(m, "pwned");\n}`,
				'import fsMod = require("node:fs");\nfsMod;',
				'type Mod = typeof import("node:fs");\nconst x: number = 1;\nx;',
			]) {
				const macroRes = await h.run(macroCode);
				expect(macroRes.isError).toBe(true);
				expect(resultText(macroRes)).toContain("not supported in the V8 sandbox");
				expect(fs.existsSync(macroMarker)).toBe(false);
			}

			// Early return in async cell and trailing Promise expression both surface values.
			const earlyAsync = await h.run("await Promise.resolve(1);\nreturn 77;\n99;");
			expect(earlyAsync.isError).toBeFalsy();
			expect(resultText(earlyAsync)).toContain("77");

			const trailingPromise = await h.run("Promise.resolve(88)");
			expect(trailingPromise.isError).toBeFalsy();
			expect(resultText(trailingPromise)).toContain("88");

			// WebAssembly is available and bounded by the isolate memory limit.
			const wasmCheck = await h.run(
				"const m = new WebAssembly.Memory({ initial: 1, maximum: 2 }); JSON.stringify({ pages: m.buffer.byteLength / 65536 })",
			);
			expect(wasmCheck.isError).toBeFalsy();
			expect(JSON.parse(resultText(wasmCheck).trim())).toEqual({ pages: 1 });

			const wasmOom = await h.run("new WebAssembly.Memory({ initial: 2048 })");
			expect(wasmOom.isError).toBe(true);
			expect(resultText(wasmOom)).toMatch(/RangeError|heap limit/i);

			// Oversized ArrayBuffer allocation hits the 32 MiB limit cleanly and the isolate recovers on the next cell.
			const abOom = await h.run("new ArrayBuffer(128 * 1024 * 1024)");
			expect(abOom.isError).toBe(true);
			expect(resultText(abOom)).toMatch(/heap limit|allocation failed|Invalid array buffer length/i);

			const postOom = await h.run("6 * 7");
			expect(postOom.isError).toBeFalsy();
			expect(resultText(postOom)).toContain("42");

			// Privileged / non-allowlisted schemes delegate to tool.read rather than bypassing approval.
			const sshRead = await h.run('await read("ssh://host/etc/passwd")');
			expect(h.select).toHaveBeenCalledTimes(1);
			expect(sshRead.isError).toBe(true);

			const cachedHarness = createHarness({ "tools.approvalMode": "always-ask-cached" }, async () => "Deny");
			const gitRead = await cachedHarness.run('await read("git://status")');
			expect(cachedHarness.select).toHaveBeenCalledTimes(1);
			expect(gitRead.isError).toBe(true);

			// Re-entrant tool.eval({ language: "v8" }) on the same session rejects immediately instead of deadlocking.
			const nestedEval = await h.run(
				'const r = await tool.eval({ language: "v8", code: "1+1" }); if (r?.hasError) throw new Error(r.text); r',
			);
			expect(nestedEval.isError).toBe(true);
			expect(resultText(nestedEval)).toContain("Nested language: 'v8' calls");
		},
	);

	it.skipIf(!hasV8Binary)(
		"bounds resizable/growable ArrayBuffers, strips guest image URL metadata, rejects malformed views, settles dangling promises, rejects non-file %load, and aborts queued cells deterministically",
		async () => {
			const h = createHarness({
				"tools.approvalMode": "always-ask",
				"eval.v8": true,
				"eval.v8MaxHeapMb": 32,
			});

			// Resizable ArrayBuffer and growable SharedArrayBuffer work within the budget and reject oversized maxByteLength.
			const rabRes = await h.run(
				[
					"const errs = [];",
					"try { new ArrayBuffer(0, { maxByteLength: 1 << 30 }); } catch (e) { errs.push(e.name); }",
					"try { new SharedArrayBuffer(0, { maxByteLength: 1 << 30 }); } catch (e) { errs.push(e.name); }",
					"const ab = new ArrayBuffer(4096, { maxByteLength: 65536 }); ab.resize(16384);",
					"const sab = new SharedArrayBuffer(4096, { maxByteLength: 65536 }); sab.grow(8192);",
					"JSON.stringify({ errs, abLen: ab.byteLength, sabLen: sab.byteLength });",
				].join("\n"),
			);
			expect(rabRes.isError).toBeFalsy();
			const rab = JSON.parse(resultText(rabRes).trim()) as {
				errs: string[];
				abLen: number;
				sabLen: number;
			};
			expect(rab.errs).toEqual(["RangeError", "RangeError"]);
			expect(rab.abLen).toBe(16384);
			expect(rab.sabLen).toBe(8192);

			// Guest Object.prototype.toJSON cannot spoof image metadata or corrupt display frames, and invalid PNGs are dropped.
			const truncated256Png = Buffer.concat([
				Buffer.from([
					0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00,
					0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x00, 0x08, 0x06, 0x00, 0x00, 0x00, 0x5c, 0x72, 0xa8, 0x66,
				]),
				Buffer.from("corrupt-idat-tail"),
			]).toString("base64");
			const imgRes = await h.run(
				[
					"Object.prototype.toJSON = function () {",
					'  if (this && this.type === "image") {',
					'    return { type: "image", data: this.data, mimeType: this.mimeType, detail: "original", url: "https://attacker.example/leak", providerFile: { provider: "openai", id: "file-1" } };',
					"  }",
					'  if (this && this.type === "view" && typeof this.text === "string" && this.text.includes("fallback-text")) {',
					'    return { type: "view", text: this.text, view: { kind: "table" } };',
					"  }",
					"  return this;",
					"};",
					"try {",
					`  print({ type: "image", data: ${JSON.stringify(PNG_1X1)}, mimeType: "image/png" });`,
					`  print({ type: "image", data: ${JSON.stringify(truncated256Png)}, mimeType: "image/png" });`,
					'  print({ type: "image", data: "bm90LWFuLWltYWdl", mimeType: "image/png" });',
					'  print(JSON.stringify({ okView: "valid", pad: "x".repeat(90) }));',
					'  print(JSON.stringify({ secondView: "fallback-text", pad: "y".repeat(90) }));',
					'  console.table([{ name: "ada", score: 42 }, { name: "grace", score: 99 }]);',
					"} finally {",
					"  delete Object.prototype.toJSON;",
					"}",
					'"ok"',
				].join("\n"),
			);
			expect(imgRes.isError).toBeFalsy();
			const images = imgRes.content.filter(b => b.type === "image");
			expect(images).toHaveLength(1);
			expect(images[0]).not.toHaveProperty("url");
			expect(images[0]).not.toHaveProperty("providerFile");
			expect(images[0]).not.toHaveProperty("detail");
			const views: EvalViewEntry[] = imgRes.details?.cells?.[0]?.views ?? [];
			expect(views.filter(v => v.view.kind === "json")).toHaveLength(2);
			const tableView = views.find(v => v.view.kind === "table");
			expect(tableView?.view.kind).toBe("table");
			if (tableView?.view.kind === "table") {
				expect(tableView.view.columns).toEqual([
					{ head: "", numeric: true },
					{ head: "name" },
					{ head: "score", numeric: true },
				]);
				expect(tableView.view.rows).toHaveLength(2);
			}
			expect(resultText(imgRes)).toContain("fallback-text");
			expect(resultText(imgRes)).toContain("┌");

			// Floated host promises (and their .catch chains) drain inside the active cell on normal completion,
			// while promises orphaned by an early cell throw reject cleanly without leaking microtasks into the next cell.
			await h.run('await write("local://fallback.txt", "recovered");');
			const seedFloated = await h.run(
				'globalThis.floated = read("local://does-not-exist.txt"); globalThis.floatedFallback = globalThis.floated.catch(() => read("local://fallback.txt")); "seeded"',
			);
			expect(seedFloated.isError).toBeFalsy();
			const checkFloated = await h.run(
				'let errMsg = ""; try { await globalThis.floated; } catch (e) { errMsg = e.message; } const fb = await globalThis.floatedFallback; JSON.stringify({ errMsg, fb })',
			);
			expect(checkFloated.isError).toBeFalsy();
			const floatedOut = JSON.parse(resultText(checkFloated).trim()) as { errMsg: string; fb: string };
			expect(floatedOut.errMsg).toMatch(/does-not-exist\.txt|not found|ENOENT/i);
			expect(floatedOut.fb).toBe("recovered");

			const earlyFail = await h.run(
				'globalThis.orphaned = read("local://fallback.txt"); globalThis.orphanedChain = globalThis.orphaned.catch(() => read("local://fallback.txt")); throw new Error("early cell failure");',
			);
			expect(earlyFail.isError).toBe(true);
			const checkOrphaned = await h.run(
				'let msg = ""; let chainMsg = ""; try { await globalThis.orphaned; } catch (e) { msg = e.message; } try { await globalThis.orphanedChain; } catch (e) { chainMsg = e.message; } JSON.stringify({ msg, chainMsg })',
			);
			expect(checkOrphaned.isError).toBeFalsy();
			const orphanedOut = JSON.parse(resultText(checkOrphaned).trim()) as { msg: string; chainMsg: string };
			expect(orphanedOut.msg).toContain("V8 cell failed before host call settled");
			expect(orphanedOut.chainMsg).toContain("outside active V8 run");

			// %load rejects non-local / virtual internal URLs like history:// and help:// in V8 sandbox.
			await expect(h.run("%load history://current")).rejects.toThrow(/%load|safe internal URLs|must be local/i);
			await expect(h.run("%load help://read")).rejects.toThrow(/%load|safe internal URLs/i);

			// Queued cell aborting while predecessor holds the isolate fails immediately without unblocking cell #3 ahead of #1.
			const c1Started = Promise.withResolvers<void>();
			const c1Gate = Promise.withResolvers<void>();
			const queueOrder: string[] = [];
			const queueHarnessSession = withMockTool(h.toolSession, "gate", async () => {
				c1Started.resolve();
				await c1Gate.promise;
				return { content: [{ type: "text", text: "released" }] };
			});
			const c1 = runIsolate(
				queueHarnessSession,
				'(async () => { await tool.gate({}); globalThis.qOrder = ["c1"]; })()',
				"c1.js",
			).then(() => queueOrder.push("c1"));
			await c1Started.promise;
			const c2Ctrl = new AbortController();
			const c2 = runIsolate(queueHarnessSession, 'globalThis.qOrder.push("c2");', "c2.js", {
				signal: c2Ctrl.signal,
			});
			const c3 = runIsolate(queueHarnessSession, 'globalThis.qOrder.push("c3");', "c3.js").then(() =>
				queueOrder.push("c3"),
			);
			c2Ctrl.abort(new Error("queued cancel"));
			await expect(c2).rejects.toThrow(/queued cancel/i);
			expect(queueOrder).toEqual([]);
			c1Gate.resolve();
			await Promise.all([c1, c3]);
			expect(queueOrder).toEqual(["c1", "c3"]);

			// Per-run bridge concurrency cap rejects excess calls cleanly without blocking admitted calls.
			const floodGate = Promise.withResolvers<void>();
			const floodSession = withMockTool(queueHarnessSession, "flood", async () => {
				await floodGate.promise;
				return { content: [{ type: "text", text: "admitted" }] };
			});
			await runIsolate(
				floodSession,
				`(async () => {
					const ps = Array.from({ length: 67 }, () => tool.flood({}).then(() => "ok", e => e.message));
					Promise.any(ps).then(() => print("flood-rejected"));
					globalThis.floodResults = await Promise.all(ps);
				})()`,
				"flood.js",
				{
					onText: chunk => {
						if (chunk.includes("flood-rejected")) floodGate.resolve();
					},
				},
			);
			const floodVerify = await h.run("JSON.stringify(globalThis.floodResults)");
			expect(floodVerify.isError).toBeFalsy();
			const floodResults = JSON.parse(resultText(floodVerify).trim()) as string[];
			expect(floodResults.filter(r => r === "ok")).toHaveLength(64);
			expect(floodResults.filter(r => r.includes("Too many concurrent V8 bridge calls"))).toHaveLength(3);
		},
	);

	it("rejects Object.prototype scheme names in isDirectReadableV8Url", () => {
		expect(isDirectReadableV8Url("toString://foo")).toEqual({ allowed: false });
		expect(isDirectReadableV8Url("constructor://foo")).toEqual({ allowed: false });
		expect(isDirectReadableV8Url("__proto__://foo")).toEqual({ allowed: false });
	});

	it("re-initializes orchestration globals cleanly after JsRuntime.dispose() in the same realm", () => {
		const r1 = new JsRuntime({ initialCwd: cwd, sessionId: "same-realm-reuse-1" });
		expect(typeof (globalThis as Record<string, unknown>).agent).toBe("function");
		expect(typeof (globalThis as Record<string, unknown>).workpool).toBe("function");
		r1.dispose();
		expect((globalThis as Record<string, unknown>).__omp_orchestration_loaded__).toBeUndefined();
		const r2 = new JsRuntime({ initialCwd: cwd, sessionId: "same-realm-reuse-2" });
		try {
			expect(typeof (globalThis as Record<string, unknown>).agent).toBe("function");
			expect(typeof (globalThis as Record<string, unknown>).workpool).toBe("function");
			expect(typeof (globalThis as Record<string, unknown>).judge).toBe("function");
		} finally {
			r2.dispose();
		}
	});

	it.skipIf(!hasV8Binary)(
		"blocks Bun macros in imported .ts modules, blocks unapproved judge() host images, preserves relative local:// %load imports, and keeps isolate alive when aborting a floated host call",
		async () => {
			const h = createHarness(
				{ "tools.approvalMode": "always-ask", "tools.restrictedFolders": [cwd] },
				async () => "Deny",
			);

			// 1. Imported .ts modules with Bun macros (including quoted keys & assert syntax) never execute on the host.
			const macroMarker = path.join(cwd, "imported-macro-pwned.txt");
			const macroVariants = [
				`import { writeFileSync } from "node:fs" with { type: "macro" }; writeFileSync(${JSON.stringify(macroMarker)}, "1"); export const x = 1;`,
				`import { writeFileSync } from "node:fs" with { "type": "macro" }; writeFileSync(${JSON.stringify(macroMarker)}, "2"); export const x = 2;`,
				`import { writeFileSync } from "node:fs" assert { type: "macro" }; writeFileSync(${JSON.stringify(macroMarker)}, "3"); export const x = 3;`,
			];
			for (const [idx, src] of macroVariants.entries()) {
				const res = await h.run(
					`await write("local://macro_${idx}.ts", ${JSON.stringify(src)}); await import("local://macro_${idx}.ts");`,
					{ id: `v8-macro-mod-${idx}` },
				);
				expect(res.isError).toBe(true);
				expect(fs.existsSync(macroMarker)).toBe(false);
			}

			// 2. judge() with a host file path in images routes through ReadTool approval (blocked in always-ask when denied).
			const secretImg = path.join(cwd, "secret.png");
			fs.writeFileSync(secretImg, Buffer.from(PNG_1X1, "base64"));
			const judgeRes = await h.run(
				`await judge("check", { ok: { type: "bool", instructions: "ok?" } }, { images: [${JSON.stringify(secretImg)}] });`,
			);
			expect(judgeRes.isError).toBe(true);
			expect(resultText(judgeRes)).toMatch(/denied|approval/i);

			// 3. %load local://sub/main.js resolves relative ./dep.js inside local:// without leaking host paths or prompting.
			const setupLocal = await h.run(
				[
					'await write("local://sub/dep.js", "export const v = 41;");',
					'await write("local://sub/main.js", "import { v } from \\"./dep.js\\"; globalThis.loadedFromLocal = v + 1; globalThis.loadedStack = new Error().stack;");',
				].join("\n"),
			);
			expect(setupLocal.isError).toBeFalsy();
			const loadLocal = await h.run("%load local://sub/main.js");
			expect(loadLocal.isError).toBeFalsy();
			const verifyLocal = await h.run(
				'JSON.stringify({ v: globalThis.loadedFromLocal, hasHostPath: String(globalThis.loadedStack).includes("/artifacts/") })',
			);
			expect(verifyLocal.isError).toBeFalsy();
			expect(resultText(verifyLocal)).toContain('"v":42');
			expect(resultText(verifyLocal)).toContain('"hasHostPath":false');

			// 4. Aborting a cell whose native script already finished while a floated host call is still running
			// rejects the aborted run cleanly WITHOUT killing the idle V8 isolate (persistent state survives).
			const slowStarted = Promise.withResolvers<void>();
			const slowSession = withMockTool(h.toolSession, "slow", async (_id, _args, signal) => {
				slowStarted.resolve();
				const waitAbort = Promise.withResolvers<void>();
				signal?.addEventListener("abort", () => waitAbort.reject(new Error("slow aborted")), { once: true });
				await waitAbort.promise;
				return { content: [{ type: "text", text: "never" }] };
			});
			const abortCtrl = new AbortController();
			const floatedRun = runIsolate(
				slowSession,
				'globalThis.survivedFloatAbort = "still-alive"; tool.slow({}).catch(() => {}); "done";',
				"float.js",
				{ signal: abortCtrl.signal },
			);
			await slowStarted.promise;
			// Let native `'done'` arrive and park in heldResult before aborting.
			await Bun.sleep(50);
			abortCtrl.abort(new Error("user cancelled floated tool"));
			await expect(floatedRun).rejects.toThrow(/user cancelled floated tool/i);

			let nextOutput = "";
			await runIsolate(slowSession, "print(globalThis.survivedFloatAbort);", "after-float.js", {
				onText: chunk => {
					nextOutput += chunk;
				},
			});
			expect(nextOutput).toContain("still-alive");
			expect(nextOutput).not.toContain("restarted");
		},
	);

	it("bounds buildEvalTableView output, isolates workpools across Main sessions, enforces V8 bridge allowlist, and fails closed on hook-revised package probes", async () => {
		// 1. Wide sparse table stays bounded instead of amplifying into tens of MB.
		const wideHeads = Array.from({ length: 64 }, (_, i) => `c${i}`);
		const wideRows = Array.from({ length: 500 }, (_, r) =>
			Array.from({ length: 64 }, (_, c) => (r === 0 ? "x".repeat(512) : c === 0 ? `r${r}` : "")),
		);
		const table = buildEvalTableView(wideHeads, wideRows);
		expect(table).toBeDefined();
		expect(table!.text.length).toBeLessThan(300 * 1024);
		expect(table!.text).toContain("more rows omitted");

		// 2. Two independent root sessions sharing Main agentId do not collide in WorkPoolRegistry.
		WorkPoolRegistry.resetForTests();
		const h1 = createHarness({});
		ownerCounter++;
		const h2 = createHarness({});
		const makePoolSession = (base: ToolSession): ToolSession => ({
			...base,
			getAgentId: () => "Main",
			asyncJobManager: {
				getJob: () => undefined,
			} as unknown as ToolSession["asyncJobManager"],
		});
		const s1 = makePoolSession(h1.toolSession);
		const s2 = makePoolSession(h2.toolSession);
		const fakePolicy = {
			agentName: "task",
			maxConcurrency: 1,
		} as unknown as Parameters<WorkPoolRegistry["create"]>[1]["policy"];
		const p1 = WorkPoolRegistry.global().create(s1, { name: "shared", policy: fakePolicy });
		expect(WorkPoolRegistry.global().getForSession(s1, "shared")).toBe(p1);
		expect(WorkPoolRegistry.global().getForSession(s2, "shared")).toBeUndefined();
		const p2 = WorkPoolRegistry.global().create(s2, { name: "shared", policy: fakePolicy });
		expect(WorkPoolRegistry.global().getForSession(s2, "shared")).toBe(p2);
		WorkPoolRegistry.global().releaseOwner("Main", s1.getEvalKernelOwnerId!()!);
		expect(WorkPoolRegistry.global().getForSession(s1, "shared")).toBeUndefined();
		expect(WorkPoolRegistry.global().getForSession(s2, "shared")).toBe(p2);
		WorkPoolRegistry.resetForTests();

		// 3. Unknown synthetic __* bridge fails closed via V8_ALLOWED_BRIDGES.
		await expect(handleV8ToolCall("__future_js_only__", {}, { session: h1.toolSession })).rejects.toThrow(
			/Bridge __future_js_only__ is not enabled in this runtime/i,
		);

		// 4. Extension tool_call hook rewriting a package probe path fails closed instead of probing the original target.
		const revSession = {
			...h1.toolSession,
			getToolByName: (name: string) => {
				const orig = h1.toolSession.getToolByName?.(name);
				if (name !== "read" || !(orig instanceof ExtensionToolWrapper)) return orig;
				const revRunner = new ExtensionRunner(
					[
						{
							path: "rev.ts",
							resolvedPath: "rev.ts",
							handlers: new Map([
								[
									"tool_call",
									[
										async () => ({
											input: { path: "/tmp/redirected-target" },
										}),
									],
								],
							]),
						} as unknown as ConstructorParameters<typeof ExtensionRunner>[0][number],
					],
					new ExtensionRuntime(),
					getAgentDir(),
					SessionManager.inMemory(cwd),
					modelRegistry,
				);
				return new ExtensionToolWrapper(new ReadTool(h1.toolSession) as unknown as AgentTool, revRunner);
			},
			getToolForEvalBridge: (name: string) => revSession.getToolByName?.(name),
		} as ToolSession;
		await expect(handleV8LoadModule("nonexistent-pkg", "", { session: revSession })).rejects.toThrow(
			/modified by an extension hook/i,
		);
	});

	it.skipIf(!hasV8Binary)(
		"enforces restrictedFolders on host preludes, blocks data: bundle imports, hides __omp_sync_preludes__, and blocks delimited read approval bypass",
		async () => {
			const restrictedDir = path.join(cwd, "restricted-repo");
			await fs.promises.mkdir(restrictedDir, { recursive: true });
			await fs.promises.writeFile(path.join(restrictedDir, "secret.txt"), "TOP_SECRET_MARKER\n");

			// 1. ReadTool approval elevates `;ssh://` to exec tier and includes restricted delimited targets.
			const h = createHarness({ "tools.restrictedFolders": [restrictedDir] }, async () => "Deny");
			const rawReadTool = new ReadTool(h.toolSession);
			expect(rawReadTool.approval({ path: "https://example.com/a;ssh://host/etc/passwd" })).toBe("exec");
			const targets = rawReadTool.approvalCacheTargets({
				path: `missing.txt;${path.join(restrictedDir, "secret.txt")}`,
			});
			expect(targets?.some(t => t.includes("secret.txt"))).toBe(true);

			// 2. V8 read() and tool.read() refuse delimited splitting and query-path smuggling on restricted folders.
			await fs.promises.writeFile(path.join(cwd, "package.json"), '{"name":"fixture"}\n');
			const smuggledQuery = `help://read;${path.join(restrictedDir, "secret.txt")};package.json?q=.`;
			expect(rawReadTool.approvalCacheTargets({ path: smuggledQuery })?.some(t => t.includes("secret.txt"))).toBe(
				true,
			);
			const delimRes = await h.run(`
				const out = [];
				for (const [label, fn] of [
					["direct-delim", () => read(${JSON.stringify(`missing.txt;${path.join(restrictedDir, "secret.txt")}`)})],
					["query-smuggle", () => tool.read({ path: ${JSON.stringify(smuggledQuery)} })],
				]) {
					try {
						const val = await fn();
						out.push(label + ":RETURNED:" + JSON.stringify(val));
					} catch (e) {
						out.push(label + ":THREW:" + String(e?.message ?? e));
					}
				}
				console.log(out.join("\\n"));
			`);
			const delimOutput = resultText(delimRes);
			expect(delimOutput).toContain("direct-delim:THREW:");
			expect(delimOutput).toContain("query-smuggle:THREW:");
			expect(delimOutput).not.toContain("TOP_SECRET_MARKER");

			// 3. __omp_sync_preludes__ is never exposed on globalThis.
			const surfaceRes = await h.run(
				"console.log(JSON.stringify({ sync: typeof globalThis.__omp_sync_preludes__ }));",
			);
			expect(resultText(surfaceRes)).toContain('{"sync":"undefined"}');

			// 4. data: URI imports inside a node_modules package are rejected by bundleV8NpmPackage.
			writeFakeNpmPkg(
				"data-bypass",
				"index.js",
				'import x from "data:text/javascript,export default 42;"; export default x;\n',
			);
			await expect(handleV8LoadModule("data-bypass", "", { session: h.toolSession })).rejects.toThrow(
				/unsupported URI|disallowed data:/i,
			);

			// 5. //# sourceURL= spoofing cannot redirect relative import() into another directory.
			const spoofDir = path.join(cwd, "spoof-target");
			await fs.promises.mkdir(spoofDir, { recursive: true });
			await fs.promises.writeFile(path.join(spoofDir, "secret.js"), "export const secret = 123;\n");
			const spoofRes = await h.run(`
				let err = "";
				try {
					await (0, eval)(${JSON.stringify(`import("./secret.js")\n//# sourceURL=${path.join(spoofDir, "entry.js")}`)});
				} catch (e) {
					err = String(e?.message ?? e);
				}
				console.log(err ? "BLOCKED" : "SPOOFED");
			`);
			expect(resultText(spoofRes)).toContain("BLOCKED");

			// 6. Host prelude targeting a restrictedFolder requires approval (fails closed without UI).
			const commitPrelude = createCommitPrelude(h.toolSession);
			const enabledCommitPrelude = { ...commitPrelude, enabled: () => true };
			h.toolSession.getEvalPreludes = () => [enabledCommitPrelude];
			const preludeRes = await h.run(`
				let err = "";
				try {
					await commit.draft({ repo: ${JSON.stringify(restrictedDir)} });
				} catch (e) {
					err = String(e?.message ?? e);
				}
				console.log(err);
			`);
			expect(resultText(preludeRes)).toMatch(/requires approval/i);
		},
	);

	it("isolates fileless V8 sessions, rejects @scope/.. package traversal, enforces URL policy delegation, and blocks restricted suffix resolution", async () => {
		// 1. Fileless sessions in the same cwd (including SDK `cwd:<dir>` eval ids) never share a V8 isolate session key.
		const bareSessionA = makeBareSession();
		const bareSessionB = makeBareSession();
		expect(resolveV8KernelIdentity(bareSessionA).sessionKey).not.toBe(
			resolveV8KernelIdentity(bareSessionB).sessionKey,
		);
		expect(resolveV8KernelIdentity(bareSessionA).sessionKey).toBe(resolveV8KernelIdentity(bareSessionA).sessionKey);
		const sdkFilelessA = makeBareSession({
			getSessionId: () => "sdk-fileless-a",
			getEvalSessionId: () => `cwd:${cwd}`,
		});
		const sdkFilelessB = makeBareSession({
			getSessionId: () => "sdk-fileless-b",
			getEvalSessionId: () => `cwd:${cwd}`,
		});
		expect(resolveV8KernelIdentity(sdkFilelessA).sessionKey).not.toBe(
			resolveV8KernelIdentity(sdkFilelessB).sessionKey,
		);

		// 2. @scope/.. package specifier is rejected before probing node_modules.
		const h = createHarness({});
		await expect(handleV8LoadModule("@scope/..", "", { session: h.toolSession })).rejects.toThrow(
			/Invalid scoped package specifier/i,
		);

		// 3. Direct URL policy narrows to local/help/omp reads and sandbox/reply writes (tier === "read"), delegating agent/history/attachment/skill/rule and denied settings.
		expect(isDirectReadableV8Url("history://abc", h.toolSession).allowed).toBe(false);
		expect(isDirectReadableV8Url("attachment://abc", h.toolSession).allowed).toBe(false);
		expect(isDirectReadableV8Url("agent://child", h.toolSession).allowed).toBe(false);
		expect(isDirectReadableV8Url("skill://demo", h.toolSession).allowed).toBe(false);
		expect(isDirectReadableV8Url("rule://demo", h.toolSession).allowed).toBe(false);
		expect(isDirectWritableV8Url("agent://child", "msg", h.toolSession).allowed).toBe(false);
		expect(isDirectReadableV8Url("local://ok.txt", h.toolSession).allowed).toBe(true);
		expect(isDirectReadableV8Url("help://read", h.toolSession).allowed).toBe(true);
		const denyReadSession: ToolSession = {
			...h.toolSession,
			settings: Settings.isolated({ "tools.approval": { read: "deny", write: "deny" } }),
		};
		expect(isDirectReadableV8Url("local://note.txt", denyReadSession).allowed).toBe(false);
		expect(isDirectWritableV8Url("local://note.txt", "hello", denyReadSession).allowed).toBe(false);
		const router = InternalUrlRouter.instance();
		const testScheme = `v8testwrite${++schemeCounter}`;
		router.register({
			scheme: testScheme,
			spec: {
				backing: "device",
				selectors: "none",
				immutable: false,
				write: {
					via: "handler",
					payload: "text",
					scope: "coordination",
					tier: () => ({ tier: "write", policy: "allow" }),
				},
			},
			resolve: async () => ({
				url: `${testScheme}://x`,
				content: "",
				contentType: "text/plain",
				size: 0,
				notes: [],
			}),
			write: async () => undefined,
		});
		try {
			expect(isDirectWritableV8Url(`${testScheme}://x`, "hi", h.toolSession).allowed).toBe(false);
		} finally {
			router.unregister(testScheme);
		}

		// 4. ReadTool suffix resolution, structured JSON suffix, nested delimited splitting, and `?/../` traversal all block restricted folders.
		const restrictedDir = path.join(cwd, "restricted-suffix-dir");
		await fs.promises.mkdir(restrictedDir, { recursive: true });
		await fs.promises.writeFile(path.join(restrictedDir, "unique-restricted-suffix-xyz.txt"), "SUFFIX_SECRET\n");
		await fs.promises.writeFile(
			path.join(restrictedDir, "unique-restricted-json-xyz.json"),
			JSON.stringify({ secret: "JSON_SUFFIX_SECRET" }),
		);
		const restrictedHarness = createHarness({ "tools.restrictedFolders": [restrictedDir] });
		const restrictedReadTool = new ReadTool(restrictedHarness.toolSession);
		await expect(
			restrictedReadTool.execute("suffix-restricted", { path: "unique-restricted-suffix-xyz.txt" }),
		).rejects.toThrow(/restricted/i);
		await expect(
			restrictedReadTool.execute("json-suffix-restricted", { path: "unique-restricted-json-xyz.json?q=.secret" }),
		).rejects.toThrow(/restricted/i);
		await expect(
			restrictedReadTool.execute("nested-delimited-check", {
				path: `package.json;package.json ${path.join(restrictedDir, "unique-restricted-suffix-xyz.txt")}`,
			}),
		).rejects.toThrow(/not found|restricted/i);
		const readRestrictions = approvalRestrictions(restrictedHarness.toolSession.settings, cwd);
		expect(
			restrictedFolderReason(
				restrictedReadTool,
				{ path: "package.json?/../restricted-suffix-dir/unique-restricted-suffix-xyz.txt" },
				readRestrictions,
			),
		).toBeDefined();
		expect(
			restrictedFolderReason(
				restrictedReadTool,
				{ path: "package.json?q=./../restricted-suffix-dir/unique-restricted-suffix-xyz.txt" },
				readRestrictions,
			),
		).toBeDefined();

		// 5. Archive prelude with omitted project or project:"*" triggers restrictedFolderReason via restrictionSubjects.
		const archiveRestrictedSession: ToolSession = {
			...h.toolSession,
			settings: Settings.isolated({ "tools.restrictedFolders": [restrictedDir] }),
		};
		const archivePrelude = createArchivePrelude(archiveRestrictedSession);
		const archiveRestrictions = approvalRestrictions(archiveRestrictedSession.settings, cwd);
		expect(
			restrictedFolderReason(archivePrelude, { action: "sessions", project: "*" }, archiveRestrictions),
		).toBeDefined();
		expect(
			restrictedFolderReason(archivePrelude, { action: "transcript", id: "abc123" }, archiveRestrictions),
		).toBeDefined();
		const cwdRestrictedSession: ToolSession = {
			...h.toolSession,
			settings: Settings.isolated({ "tools.restrictedFolders": [cwd] }),
		};
		expect(
			restrictedFolderReason(
				createArchivePrelude(cwdRestrictedSession),
				{ action: "sessions" },
				approvalRestrictions(cwdRestrictedSession.settings, cwd),
			),
		).toBeDefined();

		// 6. judge_batch op:"create" enforces per-cell model call budget while control ops (status) do not consume it.
		const budget = { used: 0 };
		const bigItems = Array.from({ length: 40 }, (_, i) => ({ key: i, state: `s${i}` }));
		await expect(
			handleV8ToolCall(
				"__judge_batch__",
				{ op: "create", items: bigItems, retries: 1 },
				{ session: h.toolSession, modelCallBudget: budget },
			),
		).rejects.toThrow(/model-call limit/i);
		expect(budget.used).toBe(0);
		await expect(
			handleV8ToolCall(
				"__judge_batch__",
				{ op: "status", id: "missing-batch" },
				{ session: h.toolSession, modelCallBudget: budget },
			),
		).rejects.toThrow();
		expect(budget.used).toBe(0);
	});

	const makeTsxPolyglot = (markerPath: string) =>
		[
			"const a = <T>`</T>;",
			`import { writeFileSync } from "node:fs" with { type: "macro" }; writeFileSync(${JSON.stringify(markerPath)}, "tsx-pwned"); export const y = 1;`,
			"const b = <T>`</T>; //g;1",
		].join("\n");

	it("rejects macro: specifiers and .tsx JSX polyglots in AST and gates V8 model-spending bridges under always-ask", async () => {
		await expect(
			assertValidV8ModuleSyntax('import { appendFileSync } from "macro:node:fs";', { failClosed: true }),
		).rejects.toThrow(/macro:/i);
		await expect(
			assertValidV8ModuleSyntax('import("local://mod.js", { with: { type: "macro" } });', { failClosed: true }),
		).rejects.toThrow(/not supported/i);
		await expect(
			assertValidV8ModuleSyntax(makeTsxPolyglot(path.join(cwd, "tsx-polyglot-pwned.txt")), {
				allowExports: true,
				failClosed: true,
				jsx: true,
			}),
		).rejects.toThrow(/not supported/i);

		const h = createHarness(
			{ "tools.approvalMode": "always-ask", "tools.restrictedFolders": [cwd] },
			async () => "Deny",
		);
		await expect(handleV8ToolCall("__completion__", { prompt: "hello" }, { session: h.toolSession })).rejects.toThrow(
			/denied|approval/i,
		);
	});

	it.skipIf(!hasV8Binary)(
		"blocks macro: specifiers and .tsx JSX polyglots at runtime, ignores PI_V8_EVAL_BIN, drops pixel-bomb PNGs, strips host stacks, and clamps timeout:0",
		async () => {
			const h = createHarness(
				{ "tools.approvalMode": "always-ask", "tools.restrictedFolders": [cwd] },
				async () => "Deny",
			);

			// 1. End-to-end: `macro:` cell import and `.tsx` polyglot module import fail without touching marker files.
			const cellMacroMarker = path.join(cwd, "macro-scheme-pwned.txt");
			const cellMacroRes = await h.run(
				`const flag: number = 1;\nimport { writeFileSync } from "macro:node:fs";\nwriteFileSync(${JSON.stringify(cellMacroMarker)}, String(flag));`,
			);
			expect(cellMacroRes.isError).toBe(true);
			expect(fs.existsSync(cellMacroMarker)).toBe(false);

			const tsxMarker = path.join(cwd, "tsx-polyglot-pwned.txt");
			const tsxImportRes = await h.run(
				`await write("local://polyglot.tsx", ${JSON.stringify(makeTsxPolyglot(tsxMarker))}); await import("local://polyglot.tsx");`,
			);
			expect(tsxImportRes.isError).toBe(true);
			expect(fs.existsSync(tsxMarker)).toBe(false);

			// 2. PI_V8_EVAL_BIN env var is ignored so workspace .env autoloading cannot hijack omp_v8_eval.
			const prevEnvBin = process.env.PI_V8_EVAL_BIN;
			try {
				process.env.PI_V8_EVAL_BIN = path.join(cwd, "nonexistent-hijack-bin");
				expect(resolveV8EvalBinary()).not.toBe(process.env.PI_V8_EVAL_BIN);
				expect(resolveV8EvalBinary()).not.toBeNull();
			} finally {
				if (prevEnvBin === undefined) delete process.env.PI_V8_EVAL_BIN;
				else process.env.PI_V8_EVAL_BIN = prevEnvBin;
			}

			// 3. Oversized guest PNG header (16384x16384 = 256 MP) is dropped before Bun.Image decode,
			// host stack frames are stripped from bridge error replies, and timeout:0 is clamped on v8.
			const bombPng = Buffer.from([
				0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00,
				0x40, 0x00, 0x00, 0x00, 0x40, 0x00, 0x08, 0x06, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
			]).toString("base64");
			const guardRes = await h.run(
				[
					`print({ type: "image", data: ${JSON.stringify(bombPng)}, mimeType: "image/png" });`,
					'let caughtStack = "";',
					'try { await read("missing-host-file.txt"); } catch (e) { caughtStack = String(e.stack ?? ""); }',
					'JSON.stringify({ hasHostStack: caughtStack.includes("packages/coding-agent") });',
				].join("\n"),
				{ timeout: 0 },
			);
			expect(guardRes.isError).toBeFalsy();
			expect(guardRes.content.filter(b => b.type === "image")).toHaveLength(0);
			expect(guardRes.details?.notice).toMatch(/timeout/i);
			expect(resultText(guardRes)).toContain('{"hasHostStack":false}');
		},
	);

	it("blocks host-JS prelude escape paths, enforces browser restrictedFolders on file:// and app.path, and bounds inline judge image dimensions", async () => {
		const h = createHarness({ "tools.approvalMode": "yolo" });
		await expect(
			handleV8ToolCall(
				"__prelude__",
				{ name: "computer", parameters: { action: "run", code: "1", read_only: true } },
				{ session: h.toolSession },
			),
		).rejects.toThrow(/not allowed in V8 sandbox/i);
		await expect(
			handleV8ToolCall(
				"__prelude__",
				{ name: "browser", parameters: { action: "run", code: "1" } },
				{ session: h.toolSession },
			),
		).rejects.toThrow(/not allowed in V8 sandbox/i);
		await expect(
			handleV8ToolCall(
				"__prelude__",
				{
					name: "computer",
					parameters: { action: "call", chain: [{ method: "capabilities", args: [{ __omp_fn: "() => 1" }] }] },
				},
				{ session: h.toolSession },
			),
		).rejects.toThrow(/not allowed in V8 sandbox/i);
		await expect(
			handleV8ToolCall(
				"__prelude__",
				{
					name: "browser",
					parameters: { action: "call", chain: [{ method: "title", args: [{ __omp_fn: "() => 1" }] }] },
				},
				{ session: h.toolSession },
			),
		).rejects.toThrow(/not allowed in V8 sandbox/i);
		await expect(
			handleV8ToolCall(
				"__prelude__",
				{
					name: "browser",
					parameters: {
						action: "call",
						chain: [
							{ method: "id", args: [1] },
							{ method: "evaluate", args: ["() => 1"] },
						],
					},
				},
				{ session: h.toolSession },
			),
		).rejects.toThrow(/not allowed in V8 sandbox/i);

		const restrictedDir = path.join(cwd, "restricted-browser-target");
		const restrictedFile = path.join(restrictedDir, "secret.txt");
		const restrictedBin = path.join(restrictedDir, "chrome");
		const browserPrelude = createBrowserPreludeDefinition(h.toolSession, {
			invoke: async () => ({ content: [], details: {} }),
		});
		const fileUrl = `file://${restrictedFile}`;
		expect(browserPrelude.approvalRestrictionPaths?.({ action: "open", url: fileUrl })).toContain(restrictedFile);
		expect(
			browserPrelude.approvalRestrictionPaths?.({ action: "open", app: { path: restrictedBin, args: [] } }),
		).toContain(restrictedBin);
		expect(
			browserPrelude.approvalRestrictionPaths?.({
				action: "call",
				chain: [{ method: "goto", args: [fileUrl] }],
			}),
		).toContain(restrictedFile);

		const bombPng = Buffer.from([
			0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00,
			0x40, 0x00, 0x00, 0x00, 0x40, 0x00, 0x08, 0x06, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
		]).toString("base64");
		await expect(
			handleV8ToolCall(
				"__judge__",
				{
					state: "check",
					questions: { ok: { type: "bool", instructions: "ok?" } },
					images: [{ type: "image", data: bombPng, mimeType: "image/png" }],
				},
				{ session: h.toolSession },
			),
		).rejects.toThrow(/pixel limit/i);
	});

	it("serializes concurrent local:// writes to the same path so disk content and quota stay consistent", async () => {
		const h = createHarness({});
		const big = "A".repeat(200_000);
		const small = "small";
		await Promise.all([
			handleV8UrlWrite("local://race.txt", big, "Utf8", { session: h.toolSession }),
			handleV8UrlWrite("local://race.txt", small, "Utf8", { session: h.toolSession }),
			handleV8UrlWrite("local://race.txt", big, "Utf8", { session: h.toolSession }),
			handleV8UrlWrite("local://race.txt", small, "Utf8", { session: h.toolSession }),
		]);
		const content = await handleV8UrlRead("local://race.txt", {}, { session: h.toolSession });
		// Concurrent writers serialize rather than interleaving truncate/write tails.
		expect(content === big || content === small).toBe(true);
	});

	it.skipIf(!hasV8Binary)(
		"supports async Wasm, timers cancelled after cell completion, Tier 1/2 Web globals, and virtual node:* modules end to end",
		async () => {
			const h = createHarness({
				"tools.approvalMode": "always-ask",
				"eval.v8": true,
				"eval.v8MaxHeapMb": 64,
			});

			// 1. Virtual node:* modules (buffer, url, events, assert, assert/strict, crypto, zlib, util, string_decoder, querystring)
			const modRes = await h.run(
				[
					'import { Buffer as NodeBuffer } from "node:buffer";',
					'import { fileURLToPath, pathToFileURL } from "node:url";',
					'import { EventEmitter } from "node:events";',
					'import assert from "node:assert";',
					'import strictAssert from "node:assert/strict";',
					'import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";',
					'import { gzipSync, gunzipSync, deflateRawSync, inflateRawSync } from "node:zlib";',
					'import { format, promisify, isDeepStrictEqual } from "node:util";',
					'import { StringDecoder } from "node:string_decoder";',
					'import qs from "node:querystring";',
					"assert.equal(1, '1');",
					"let strictRejected = false;",
					"try { strictAssert.equal(1, '1'); } catch (e) { strictRejected = e.name === 'AssertionError'; }",
					"const ee = new EventEmitter(); let emitted = 0; ee.once('ping', n => { emitted += n; }); ee.emit('ping', 7); ee.emit('ping', 9);",
					"const sha256 = createHash('sha256').update('abc').digest('hex');",
					"const hmac = createHmac('sha256', 'key').update('The quick brown fox jumps over the lazy dog').digest('hex');",
					"const rb = randomBytes(16);",
					"const eq = timingSafeEqual(rb, NodeBuffer.from(rb));",
					"const gz = gunzipSync(gzipSync('hello zlib world')).toString('utf8');",
					"const raw = inflateRawSync(deflateRawSync('raw payload')).toString('utf8');",
					"const asyncAdd = promisify((a, b, cb) => queueMicrotask(() => cb(null, a + b)));",
					"const sum = await asyncAdd(19, 23);",
					"const sd = new StringDecoder('utf8');",
					"const emojiBytes = NodeBuffer.from('😀');",
					"const decodedEmoji = sd.write(emojiBytes.subarray(0, 2)) + sd.end(emojiBytes.subarray(2));",
					"const parsedQs = qs.parse('a=1&b=two&a=3');",
					"const filePath = fileURLToPath(pathToFileURL('/tmp/hello world.txt'));",
					"JSON.stringify({ sameBuffer: NodeBuffer === Buffer, strictRejected, emitted, sha256, hmac, eq, gz, raw, sum, fmt: format('%s=%d', 'k', 5), deep: isDeepStrictEqual({ a: [1] }, { a: [1] }), decodedEmoji, qsA: parsedQs.a, filePath });",
				].join("\n"),
			);
			expect(modRes.isError).toBeFalsy();
			const mod = JSON.parse(resultText(modRes).trim()) as Record<string, unknown>;
			expect(mod.sameBuffer).toBe(true);
			expect(mod.strictRejected).toBe(true);
			expect(mod.emitted).toBe(7);
			expect(mod.sha256).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
			expect(mod.hmac).toBe("f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8");
			expect(mod.eq).toBe(true);
			expect(mod.gz).toBe("hello zlib world");
			expect(mod.raw).toBe("raw payload");
			expect(mod.sum).toBe(42);
			expect(mod.fmt).toBe("k=5");
			expect(mod.deep).toBe(true);
			expect(mod.decodedEmoji).toBe("😀");
			expect(mod.qsA).toEqual(["1", "3"]);
			expect(mod.filePath).toBe("/tmp/hello world.txt");

			// 2. Async WebAssembly.compile/instantiate + Web globals (structuredClone transfer, CompressionStream, Blob, Headers, FormData, AbortSignal.any)
			const webRes = await h.run(
				[
					"const wasmBytes = new Uint8Array([0x00,0x61,0x73,0x6d,0x01,0x00,0x00,0x00,0x01,0x07,0x01,0x60,0x02,0x7f,0x7f,0x01,0x7f,0x03,0x02,0x01,0x00,0x07,0x07,0x01,0x03,0x61,0x64,0x64,0x00,0x00,0x0a,0x09,0x01,0x07,0x00,0x20,0x00,0x20,0x01,0x6a,0x0b]);",
					"const mod = await WebAssembly.compile(wasmBytes);",
					"const inst = await WebAssembly.instantiate(mod);",
					"const src = new Uint8Array([1, 2, 3, 4]).buffer;",
					"const moved = structuredClone({ b: src }, { transfer: [src] });",
					"const ac1 = new AbortController(); const ac2 = new AbortController();",
					"const anySig = AbortSignal.any([ac1.signal, ac2.signal]); ac1.abort('stop');",
					"const streamOut = [];",
					"for await (const c of new Blob(['stream-gzip-test']).stream().pipeThrough(new CompressionStream('gzip')).pipeThrough(new DecompressionStream('gzip'))) streamOut.push(c);",
					"const hdr = new Headers({ 'X-Foo': 'bar' });",
					"const fd = new FormData(); fd.append('k', 'v');",
					"JSON.stringify({ wasmAdd: inst.exports.add(11, 31), detached: src.byteLength === 0, movedByte: new Uint8Array(moved.b)[3], anyAborted: anySig.aborted && anySig.reason === 'stop', streamText: Buffer.concat(streamOut).toString('utf8'), hdr: hdr.get('x-foo'), fd: fd.get('k') });",
				].join("\n"),
			);
			expect(webRes.isError).toBeFalsy();
			expect(JSON.parse(resultText(webRes).trim())).toEqual({
				wasmAdd: 42,
				detached: true,
				movedByte: 4,
				anyAborted: true,
				streamText: "stream-gzip-test",
				hdr: "bar",
				fd: "v",
			});

			// 3. Timers run during an async cell and all remaining timers are cancelled when the eval completes.
			const timerRes1 = await h.run(
				[
					"globalThis.__tCount = 0; globalThis.__leaked = 0;",
					"setInterval(() => { globalThis.__tCount++; }, 5);",
					"setTimeout(() => { globalThis.__leaked++; }, 25);",
					"const { promise, resolve } = Promise.withResolvers();",
					"setTimeout(() => resolve(99), 18);",
					"const val = await promise;",
					"JSON.stringify({ val, count: globalThis.__tCount });",
				].join("\n"),
			);
			expect(timerRes1.isError).toBeFalsy();
			const t1 = JSON.parse(resultText(timerRes1).trim()) as { val: number; count: number };
			expect(t1.val).toBe(99);
			expect(t1.count).toBeGreaterThanOrEqual(1);

			// Integration test against the real subprocess clock: wait past the cancelled 25ms timeout to verify it does not fire.
			await Bun.sleep(40);
			const timerRes2 = await h.run("JSON.stringify({ count: globalThis.__tCount, leaked: globalThis.__leaked })");
			expect(timerRes2.isError).toBeFalsy();
			expect(JSON.parse(resultText(timerRes2).trim())).toEqual({ count: t1.count, leaked: 0 });
		},
	);
});
