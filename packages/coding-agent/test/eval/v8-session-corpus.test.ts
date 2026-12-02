import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentTool, AgentToolContext, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { createArchivePrelude } from "@oh-my-pi/pi-coding-agent/archive/prelude-definition";
import { createCommitPrelude } from "@oh-my-pi/pi-coding-agent/commit/selective/prelude-definition";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as completionBridge from "@oh-my-pi/pi-coding-agent/eval/completion-bridge";
import type { EvalPreludeDefinition } from "@oh-my-pi/pi-coding-agent/eval/preludes";
import { disposeV8IsolatesByOwner } from "@oh-my-pi/pi-coding-agent/eval/v8/context-manager";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionUIContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { ExtensionToolWrapper } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { createBrowserPreludeDefinition } from "@oh-my-pi/pi-coding-agent/tools/browser/prelude-definition";
import type { EvalToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/eval";
import { EvalTool } from "@oh-my-pi/pi-coding-agent/tools/eval";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import { resolveV8EvalBinary } from "@oh-my-pi/pi-natives/v8-eval";
import { getAgentDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";

const hasV8Binary = resolveV8EvalBinary() !== null;

interface MockToolSpec {
	name: string;
	execute: (id: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<AgentToolResult<unknown>>;
}

/**
 * End-to-end contract suite distilled from 460 V8-compatible JavaScript eval cells
 * observed across 42 sessions and 11 projects over 30 days of production usage.
 *
 * Every test executes anonymized, self-contained patterns inside the real `omp-v8-eval`
 * isolate via `EvalTool` + `ExtensionToolWrapper`, defending concrete observable behavior.
 */
describe.skipIf(!hasV8Binary)("V8 sandbox real-world JS session corpus", () => {
	let root: TempDir;
	let cwd: string;
	let artifactsDir: string;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let originalAgentDir: string;
	let ownerCounter = 0;
	let callSeq = 0;

	beforeAll(async () => {
		root = TempDir.createSync("@omp-v8-corpus-");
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
		vi.restoreAllMocks();
		const ownerId = `v8-corpus-owner-${ownerCounter}`;
		completionBridge.releaseCompletionHandles(ownerId);
		await disposeV8IsolatesByOwner(ownerId);
		setAgentDir(originalAgentDir);
	});

	function createHarness(options?: {
		settings?: Record<string, unknown>;
		selectHandler?: ExtensionUIContext["select"];
		extraTools?: MockToolSpec[];
		preludes?: EvalPreludeDefinition[];
	}) {
		const ownerId = `v8-corpus-owner-${ownerCounter}`;
		const sessionId = `v8-corpus-session-${ownerCounter}`;
		const settings = Settings.isolated({
			"eval.v8": true,
			...(options?.settings ?? { "tools.approvalMode": "always-ask" }),
		});
		const sessionManager = SessionManager.inMemory(cwd);
		const select = vi.fn(options?.selectHandler ?? (async () => "Approve"));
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
			getAgentId: () => ownerId,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			getSessionId: () => sessionId,
			getEvalSessionId: () => sessionId,
			getEvalKernelOwnerId: () => ownerId,
			getArtifactsDir: () => artifactsDir,
			getToolContext: () => context,
			getToolByName: name => wrappedTools.get(name),
			getToolForEvalBridge: name => wrappedTools.get(name),
			...(options?.preludes ? { getEvalPreludes: () => options.preludes! } : {}),
		};

		const evalTool = new EvalTool(toolSession);
		const readTool = new ReadTool(toolSession);
		const writeTool = new WriteTool(toolSession);

		wrappedTools.set("eval", new ExtensionToolWrapper(evalTool as unknown as AgentTool, runner));
		wrappedTools.set("read", new ExtensionToolWrapper(readTool as unknown as AgentTool, runner));
		wrappedTools.set("write", new ExtensionToolWrapper(writeTool as unknown as AgentTool, runner));

		for (const mock of options?.extraTools ?? []) {
			const mockAgentTool: AgentTool = {
				name: mock.name,
				label: mock.name,
				description: `Mock ${mock.name}`,
				parameters: {} as AgentTool["parameters"],
				approval: "read",
				execute: (id, args, signal) => mock.execute(id, (args ?? {}) as Record<string, unknown>, signal),
			};
			wrappedTools.set(mock.name, new ExtensionToolWrapper(mockAgentTool, runner));
		}

		const evalWrapper = wrappedTools.get("eval")!;
		return {
			run: (code: string, extra?: Partial<{ timeout: number; reset: boolean; id: string }>) => {
				const { id, ...params } = extra ?? {};
				return evalWrapper.execute(
					id ?? `v8-corpus-cell-${++callSeq}`,
					{ language: "v8", code, ...params },
					undefined,
					undefined,
					context,
				);
			},
			select,
			toolSession,
		};
	}

	function resultText(result: { content: Array<{ type: string; text?: string }> }): string {
		return result.content
			.filter((c): c is { type: "text"; text: string } => c.type === "text" && typeof c.text === "string")
			.map(c => c.text)
			.join("\n");
	}

	it("evaluates quote-aware shell-control regexes with lookbehind/lookahead and ANSI DA1 sequence parsers", async () => {
		const h = createHarness();
		const res = await h.run(`
			// Quote-aware unquoted semicolon, backgrounding, command substitution, and newline regexes
			const unquotedSemi = /(?<!\\\\);(?=(?:[^'"\\\\]|\\\\.|'[^']*'|"(?:\\\\.|[^"\\\\])*")*$)/;
			const bgRe = /(?<![&>])&(?!&|>)(?=(?:[^'"\\\\]|\\\\.|'[^']*'|"(?:\\\\.|[^"\\\\])*")*$)/;
			const cmdSubstRe = /(?:(?<!\\\\)\`|\\$\\()(?=(?:[^'\\\\]|\\\\.|'[^']*')*$)/;
			const newlineRe = /[\\r\\n]/;

			const regexChecks = {
				escapedSemi: unquotedSemi.test("find . -exec echo {} \\\\;"),
				quotedSemi: unquotedSemi.test('git commit -m "foo \\\\"bar; baz\\\\" qux"'),
				realSemi: unquotedSemi.test("echo foo; echo bar"),
				redirAmp: bgRe.test("curl -v 2>&1"),
				andAnd: bgRe.test("cmd1 && cmd2"),
				realBg: bgRe.test("long-running &"),
				singleQuotedSubst: cmdSubstRe.test("echo '$(date)'"),
				doubleQuotedSubst: cmdSubstRe.test('echo "$(date)"'),
				escapedNl: newlineRe.test("echo -e 'line1\\\\nline2'"),
				literalNl: newlineRe.test("git commit -m \\"line1\\nline2\\""),
			};

			// Terminal ANSI/DA1 escape-sequence parser with charCodeAt scanning & unicode flag
			function resolveEscapeEnd(buf, pos, len) {
				if (pos + 1 >= len) return -1;
				if (buf.charCodeAt(pos + 1) === 0x5b) {
					let i = pos + 2;
					while (i < len) {
						const ch = buf.charCodeAt(i);
						if (ch >= 0x40 && ch <= 0x7e) return i + 1;
						i++;
					}
					return -1;
				}
				return pos + 2;
			}

			const da1 = "\\x1b[?64;1;2;4;6;17;18;21;22c";
			const doubleEsc = "\\x1b" + da1;
			const da1Pattern = /^\\x1b\\[\\?[\\d;]*c$/;
			const da1Sixel = /;4(?:;|c$)/u;

			return JSON.stringify({
				regexChecks,
				da1Match: da1Pattern.test(da1),
				da1Sixel: da1Sixel.test(da1),
				firstSeqEnd: resolveEscapeEnd(doubleEsc, 0, doubleEsc.length),
				csiEnd: resolveEscapeEnd(doubleEsc, 1, doubleEsc.length),
				csiSlice: doubleEsc.slice(1, resolveEscapeEnd(doubleEsc, 1, doubleEsc.length)),
			});
		`);

		expect(res.isError).toBeFalsy();
		const parsed = JSON.parse(resultText(res).trim());
		expect(parsed.regexChecks).toEqual({
			escapedSemi: false,
			quotedSemi: false,
			realSemi: true,
			redirAmp: false,
			andAnd: false,
			realBg: true,
			singleQuotedSubst: false,
			doubleQuotedSubst: true,
			escapedNl: false,
			literalNl: true,
		});
		expect(parsed.da1Match).toBe(true);
		expect(parsed.da1Sixel).toBe(true);
		expect(parsed.firstSeqEnd).toBe(2);
		expect(parsed.csiEnd).toBe(doubleEscLength());
		expect(parsed.csiSlice).toBe("\x1b[?64;1;2;4;6;17;18;21;22c");
		expect(h.select).not.toHaveBeenCalled();

		function doubleEscLength() {
			return "\x1b\x1b[?64;1;2;4;6;17;18;21;22c".length;
		}
	});

	it("handles comment-only cells, trailing assignment suppression, matchAll window extraction, and top-level return", async () => {
		const h = createHarness();

		const noopRes = await h.run("// Verification skipped: no runtime work required\n");
		expect(noopRes.isError).toBeFalsy();

		const suppressedRes = await h.run('globalThis.cachedItems = ["do-not-echo"];');
		expect(suppressedRes.isError).toBeFalsy();
		expect(resultText(suppressedRes)).not.toContain("do-not-echo");

		const extractedRes = await h.run(`
			const doc = "prefix version_metadata:1.2.3 middle version_metadata:2.0.0 suffix";
			const windows = [...doc.matchAll(/version_metadata:(\\d+\\.\\d+\\.\\d+)/g)].map(m => ({
				ver: m[1],
				ctx: doc.slice(Math.max(0, m.index - 7), m.index + m[0].length + 7),
			}));
			return JSON.stringify({ count: windows.length, versions: windows.map(w => w.ver) });
		`);
		expect(extractedRes.isError).toBeFalsy();
		expect(JSON.parse(resultText(extractedRes).trim())).toEqual({
			count: 2,
			versions: ["1.2.3", "2.0.0"],
		});
	});

	it("persists const/let/var, destructuring, functions, async helpers, and globalThis across cells, survives errors, and clears on reset", async () => {
		const h = createHarness();

		// Cell 1: define mixed lexical/var/destructuring/function/async-helper/globalThis state
		const cell1 = await h.run(`
			const prefix = "svc";
			let counter = 10;
			var mode = "audit";
			const { region, tier } = { region: "iad", tier: "prod" };
			function formatKey(name) { return prefix + ":" + region + ":" + tier + ":" + name; }
			const asyncTag = async (items) => items.map(x => formatKey(x));
			globalThis.marker = "retained-v1";
			"setup-ok"
		`);
		expect(cell1.isError).toBeFalsy();
		expect(resultText(cell1)).toContain("setup-ok");

		// Cell 2: mutate and call prior bindings
		const cell2 = await h.run(`
			counter += 5;
			const tags = await asyncTag(["alpha", "beta"]);
			JSON.stringify({ counter, mode, tags, marker: globalThis.marker })
		`);
		expect(cell2.isError).toBeFalsy();
		expect(JSON.parse(resultText(cell2).trim())).toEqual({
			counter: 15,
			mode: "audit",
			tags: ["svc:iad:prod:alpha", "svc:iad:prod:beta"],
			marker: "retained-v1",
		});

		// Cell 3: uncaught runtime error leaves earlier state intact
		const cell3 = await h.run(`
			counter += 1;
			throw new Error("transient failure after partial mutation");
		`);
		expect(cell3.isError).toBe(true);
		expect(resultText(cell3)).toContain("transient failure after partial mutation");

		// Cell 4: verify state survived the error in cell 3
		const cell4 = await h.run("JSON.stringify({ counter, marker: globalThis.marker })");
		expect(cell4.isError).toBeFalsy();
		expect(JSON.parse(resultText(cell4).trim())).toEqual({
			counter: 16,
			marker: "retained-v1",
		});

		// Cell 5: reset: true starts a fresh isolate without prior bindings
		const cell5 = await h.run(
			"JSON.stringify({ hasCounter: typeof counter, hasMode: typeof mode, hasMarker: typeof globalThis.marker })",
			{ reset: true },
		);
		expect(cell5.isError).toBeFalsy();
		expect(JSON.parse(resultText(cell5).trim())).toEqual({
			hasCounter: "undefined",
			hasMode: "undefined",
			hasMarker: "undefined",
		});
	});

	it("orchestrates parallel tool.read, tool.grep, tool.glob, tool.lsp, and tool.task fan-out via Promise.all and Promise.allSettled", async () => {
		await fs.promises.writeFile(
			path.join(cwd, "alpha.ts"),
			'export const A = 1;\nexport function greet(n: string) {\n\treturn "hi " + n;\n}\n',
		);
		await fs.promises.writeFile(path.join(cwd, "beta.ts"), "export const B = 2;\nexport const C = 3;\n");

		const seenCalls: Array<{ tool: string; args: Record<string, unknown> }> = [];
		const h = createHarness({
			settings: { "tools.approvalMode": "yolo" },
			extraTools: [
				{
					name: "grep",
					execute: async (_id, args) => {
						seenCalls.push({ tool: "grep", args });
						return {
							content: [{ type: "text", text: "alpha.ts:2:export function greet(n: string) {" }],
							details: { matches: 1 },
						};
					},
				},
				{
					name: "glob",
					execute: async (_id, args) => {
						seenCalls.push({ tool: "glob", args });
						return {
							content: [{ type: "text", text: "alpha.ts\nbeta.ts" }],
							details: { files: ["alpha.ts", "beta.ts"] },
						};
					},
				},
				{
					name: "lsp",
					execute: async (_id, args) => {
						seenCalls.push({ tool: "lsp", args });
						if (args.symbol === "missingSymbol") {
							throw new Error("Symbol not found");
						}
						return {
							content: [{ type: "text", text: "alpha.ts:2:17" }],
							details: { location: "alpha.ts:2:17" },
						};
					},
				},
				{
					name: "task",
					execute: async (_id, args) => {
						seenCalls.push({ tool: "task", args });
						const tasks = Array.isArray(args.tasks) ? args.tasks : [];
						return {
							content: [{ type: "text", text: `spawned:${tasks.length}` }],
							details: { spawned: tasks.length },
						};
					},
				},
			],
		});

		// Cell 1: define reusable review helpers (mirroring real multi-cell code-review workflows)
		const setup = await h.run(`
			const rf = async (...paths) =>
				Promise.all(paths.map(async p => (await tool.read({ path: p })).text));
			const g = async (pattern, target) =>
				(await tool.grep({ pattern, path: target })).text;
			"helpers-ready"
		`);
		expect(setup.isError).toBeFalsy();

		// Cell 2: parallel fan-out + Promise.allSettled mixed success/failure + tool.task dispatch
		const res = await h.run(`
			const [files, grepOut, globOut] = await Promise.all([
				rf("alpha.ts:2-3", "beta.ts:1-2"),
				g("export function", "."),
				tool.glob({ path: "*.ts" }),
			]);
			const lspSettled = await Promise.allSettled([
				tool.lsp({ action: "definition", file: "alpha.ts", line: 2, symbol: "greet" }),
				tool.lsp({ action: "definition", file: "alpha.ts", line: 2, symbol: "missingSymbol" }),
			]);
			const taskRes = await tool.task({
				context: "Verify slice behavior",
				tasks: [
					{ name: "SliceA", task: "Check alpha", solutionSpace: "narrow" },
					{ name: "SliceB", task: "Check beta", solutionSpace: "narrow" },
				],
			});
			return JSON.stringify({
				alphaHasGreet: files[0].includes("export function greet"),
				betaHasB: files[1].includes("export const B = 2"),
				grepHit: grepOut.trim(),
				globFiles: globOut.text.trim().split("\\n"),
				lspOk: lspSettled[0].status === "fulfilled" ? lspSettled[0].value.text.trim() : null,
				lspFailed: lspSettled[1].status === "rejected",
				taskText: taskRes.text.trim(),
			});
		`);

		expect(res.isError ? resultText(res) : null).toBeNull();
		const parsed = JSON.parse(resultText(res).trim());
		expect(parsed).toEqual({
			alphaHasGreet: true,
			betaHasB: true,
			grepHit: "alpha.ts:2:export function greet(n: string) {",
			globFiles: ["alpha.ts", "beta.ts"],
			lspOk: "alpha.ts:2:17",
			lspFailed: true,
			taskText: "spawned:2",
		});
		expect(seenCalls.map(c => c.tool).sort()).toEqual(["glob", "grep", "lsp", "lsp", "task"]);
	});

	it("orchestrates MCP codemode tools with nested-backtick templates, JSON-in-JSON unwrapping, metric deltas, and per-item try/catch", async () => {
		const receivedScripts: string[] = [];
		const h = createHarness({
			settings: { "tools.approvalMode": "yolo" },
			extraTools: [
				{
					name: "mcp__portal_execute",
					execute: async (_id, args) => {
						const script = String(args.code ?? "");
						receivedScripts.push(script);
						if (script.includes("TICKET-BAD")) {
							return {
								content: [{ type: "text", text: "corrupt" }],
								details: { rawContent: [{ text: "{not-valid-json" }] },
							};
						}
						if (script.includes("TICKET-101")) {
							const payload = {
								issues: [
									{
										key: "TICKET-101",
										status: "Resolved",
										summary: "Split authz location",
										comments: [{ author: "alice", body: "Verified in staging" }],
									},
								],
							};
							return {
								content: [{ type: "text", text: JSON.stringify(payload) }],
								details: { rawContent: [{ text: JSON.stringify(payload) }] },
							};
						}
						// Telemetry query response
						const prom = {
							now: [
								{ metric: { __name__: "svc_requests_total" }, value: [1700003600, "150.5"] },
								{ metric: { __name__: "svc_errors_total" }, value: [1700003600, "3.0"] },
							],
							prev: [
								{ metric: { __name__: "svc_requests_total" }, value: [1700000000, "100.0"] },
								{ metric: { __name__: "svc_errors_total" }, value: [1700000000, "1.0"] },
							],
						};
						return {
							content: [{ type: "text", text: JSON.stringify(prom) }],
							details: { rawContent: [{ text: JSON.stringify(prom) }] },
						};
					},
				},
			],
		});

		const res = await h.run(`
			const ticketResults = [];
			for (const id of ["TICKET-101", "TICKET-BAD"]) {
				const r = await tool.mcp__portal_execute({
					code: \`async () => {
						const note = \\\`Fetching \${id}\\\`;
						return await codemode.get_ticket({ id: "\${id}", note });
					}\`,
				});
				try {
					const iss = JSON.parse(r.details.rawContent[0].text).issues[0];
					ticketResults.push({ id, ok: true, status: iss.status, comments: iss.comments.length });
				} catch (err) {
					ticketResults.push({ id, ok: false, err: err.name });
				}
			}

			const metricsRes = await tool.mcp__portal_execute({
				code: \`async () => codemode.query_metrics({ query: 'sum by (__name__) ({job="svc-prod"})' })\`,
			});
			const parsed = JSON.parse(metricsRes.details.rawContent[0].text);
			const nowMap = Object.fromEntries(parsed.now.map(x => [x.metric.__name__, parseFloat(x.value[1])]));
			const prevMap = Object.fromEntries(parsed.prev.map(x => [x.metric.__name__, parseFloat(x.value[1])]));
			const deltas = Object.keys(nowMap)
				.map(name => ({
					name,
					delta: Number((nowMap[name] - (prevMap[name] ?? 0)).toFixed(2)),
				}))
				.sort((a, b) => b.delta - a.delta);

			return JSON.stringify({ ticketResults, deltas });
		`);

		expect(res.isError).toBeFalsy();
		expect(JSON.parse(resultText(res).trim())).toEqual({
			ticketResults: [
				{ id: "TICKET-101", ok: true, status: "Resolved", comments: 1 },
				{ id: "TICKET-BAD", ok: false, err: "SyntaxError" },
			],
			deltas: [
				{ name: "svc_requests_total", delta: 50.5 },
				{ name: "svc_errors_total", delta: 2 },
			],
		});
		expect(receivedScripts[0]).toContain("`Fetching TICKET-101`");
	});

	it("reads and writes local:// text and binary payloads without prompting, analyzes logs/diffs, and delegates host reads", async () => {
		await fs.promises.writeFile(path.join(cwd, "host-note.txt"), "line1\nline2\nline3\n");
		const h = createHarness({
			settings: { "tools.approvalMode": "always-ask", "tools.restrictedFolders": [cwd] },
			selectHandler: async () => "Approve",
		});

		const localRes = await h.run(`
			const logLines = [
				"[2026-11-28T10:00:00Z] [/repo/a] [always-ask] git status",
				"[2026-11-28T10:01:00Z] [/repo/a] [always-ask] git diff",
				"[2026-11-28T10:02:00Z] [/repo/b] [write] bun test",
			].join("\\n");
			await write("local://audit.log", logLines);
			await write("local://diff.patch", [
				"diff --git a/src/a.ts b/src/a.ts",
				"+const x = 1;",
				"diff --git a/src/b.ts b/src/b.ts",
				"+const y = 2;",
			].join("\\n"));
			await write("local://bytes.bin", new Uint8Array([0x4f, 0x4d, 0x50]));

			const slice = await read("local://audit.log", { offset: 2, limit: 2 });
			const fullLog = await read("local://audit.log");
			const byRepo = new Map();
			for (const line of fullLog.trim().split("\\n")) {
				const m = line.match(/^\\[([^\\]]+)\\] \\[([^\\]]+)\\] \\[([^\\]]+)\\] (.*)$/);
				if (m) byRepo.set(m[2], (byRepo.get(m[2]) ?? 0) + 1);
			}
			const diffText = await read("local://diff.patch");
			const changedFiles = diffText
				.split("\\n")
				.filter(l => l.startsWith("diff --git"))
				.map(l => l.slice(l.indexOf(" b/") + 3));
			const binAsUtf8 = await read("local://bytes.bin");

			return JSON.stringify({
				sliceCount: slice.trim().split("\\n").length,
				byRepo: Object.fromEntries(byRepo),
				changedFiles,
				binAsUtf8,
			});
		`);

		expect(localRes.isError).toBeFalsy();
		expect(JSON.parse(resultText(localRes).trim())).toEqual({
			sliceCount: 2,
			byRepo: { "/repo/a": 2, "/repo/b": 1 },
			changedFiles: ["src/a.ts", "src/b.ts"],
			binAsUtf8: "OMP",
		});
		// Pure local:// read/write operations never trigger an approval prompt.
		expect(h.select).not.toHaveBeenCalled();

		// Reading a host file inside restrictedFolders delegates through tool.read and triggers approval.
		const hostRes = await h.run('await read("host-note.txt", 2, 1)');
		expect(hostRes.isError).toBeFalsy();
		expect(resultText(hostRes)).toContain("line2");
		expect(h.select).toHaveBeenCalledTimes(1);
	});

	it("strips TypeScript syntax and supports static/dynamic ESM imports of local JS/TS/JSON and local:// modules", async () => {
		await fs.promises.writeFile(
			path.join(cwd, "redact.mjs"),
			[
				"const SECRET_RE = /(Bearer\\s+|API_TOKEN=)([A-Za-z0-9_-]{8,})/g;",
				'export function redactText(s) { return s.replace(SECRET_RE, "$1[redacted]"); }',
				"export function findUnredactedSecrets(s) { return [...s.matchAll(SECRET_RE)].map(m => m[2]); }",
			].join("\n"),
		);
		await fs.promises.writeFile(
			path.join(cwd, "parser.ts"),
			[
				"export interface ParsedCommit { sha: string; valid: boolean; }",
				"export function parseCompareCommits(input: { commits?: Array<{ id?: unknown }> }): ParsedCommit[] {",
				'  return (input.commits ?? []).map(c => ({ sha: String(c?.id ?? ""), valid: typeof c?.id === "string" && c.id.length >= 7 }));',
				"}",
			].join("\n"),
		);
		await fs.promises.writeFile(path.join(cwd, "config.json"), JSON.stringify({ threshold: 42, mode: "strict" }));

		const h = createHarness({ settings: { "tools.approvalMode": "yolo" } });

		const res = await h.run(`
			import { redactText, findUnredactedSecrets } from "./redact.mjs";

			interface AuditSummary {
				redacted: string;
				secretCount: number;
				validShas: string[];
				threshold: number;
				localHelper: number;
			}

			await write("local://math.ts", "export const double = (n: number): number => n * 2;");
			const parser = await import("./parser.ts");
			const cfg = (await import("./config.json", { with: { type: "json" } })).default as { threshold: number };
			const localMod = await import("local://math.ts");

			const sample = "Authorization: Bearer supersecret999 API_TOKEN=tok_12345678";
			const parsed = parser.parseCompareCommits({
				commits: [{ id: "abcdef1" }, { id: 123 }, { id: "9876543" }],
			});
			const validShas: string[] = parsed.filter(c => c.valid).map(c => c.sha);

			const summary: AuditSummary = {
				redacted: redactText(sample),
				secretCount: findUnredactedSecrets(sample).length,
				validShas,
				threshold: cfg.threshold,
				localHelper: localMod.double(21),
			};
			return JSON.stringify(summary);
		`);

		expect(res.isError).toBeFalsy();
		expect(JSON.parse(resultText(res).trim())).toEqual({
			redacted: "Authorization: Bearer [redacted] API_TOKEN=[redacted]",
			secretCount: 2,
			validShas: ["abcdef1", "9876543"],
			threshold: 42,
			localHelper: 42,
		});
	});

	it("supports console.table, print/log/phase, isolate-local env(), TextEncoder/TextDecoder, btoa/atob, Date/Intl, and Unicode", async () => {
		const h = createHarness();
		const res = await h.run(`
			phase("encoding-and-display");
			log("checking isolate env and codecs");
			const hostPath = env("PATH");
			env("V8_TAG", "corpus-1");
			const localEnv = env();

			const enc = new TextEncoder();
			const dec = new TextDecoder();
			const sample = "echo Ą.txt";
			const decoded = dec.decode(enc.encode(sample));
			const roundTripB64 = atob(btoa("hello-v8-sandbox"));
			const formattedNum = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 }).format(1234.56);
			const isoDate = new Date("2026-11-28T00:00:00Z").toISOString();

			console.table([
				{ metric: "calls", count: 460 },
				{ metric: "sessions", count: 42 },
			]);
			print("SUMMARY", JSON.stringify({ hostPath, localEnv, decoded, roundTripB64, formattedNum, isoDate }));
		`);

		expect(res.isError).toBeFalsy();
		const text = resultText(res);
		const summaryLine = text.split("\n").find(l => l.startsWith("SUMMARY "));
		expect(summaryLine).toBeDefined();
		const parsed = JSON.parse(summaryLine!.slice("SUMMARY ".length));
		expect(parsed).toEqual({
			hostPath: undefined,
			localEnv: { V8_TAG: "corpus-1" },
			decoded: "echo Ą.txt",
			roundTripB64: "hello-v8-sandbox",
			formattedNum: "1,234.6",
			isoDate: "2026-11-28T00:00:00.000Z",
		});
		const details = res.details as EvalToolDetails | undefined;
		expect(details?.cells?.some(c => c.views?.some(v => v.view.kind === "table"))).toBe(true);
	});

	it("executes real archive, commit, and browser prelude scripts inside V8 against deterministic host handlers", async () => {
		const baseSession = createHarness().toolSession;
		const realArchive = createArchivePrelude(baseSession);
		const realCommit = createCommitPrelude(baseSession);
		const commitOps: Array<{ op: string; args: Record<string, unknown> }> = [];
		const browserOps: Array<{ op: string; args: Record<string, unknown> }> = [];
		const realBrowser = createBrowserPreludeDefinition(baseSession, {
			invoke: async () => ({ content: [{ type: "text", text: "" }] }),
		});
		const archivePrelude: EvalPreludeDefinition = {
			...realArchive,
			enabled: () => true,
			approval: "read",
			invoke: async rawArgs => {
				const args = rawArgs as Record<string, unknown>;
				if (args.action === "calls") {
					const rows = [
						{ session: "s1", tool: "eval", args: { language: "js" }, isError: false, project: "/p/a" },
						{ session: "s1", tool: "eval", args: { language: "py" }, isError: false, project: "/p/a" },
						{ session: "s2", tool: "eval", args: { language: "js" }, isError: true, project: "/p/b" },
					];
					return { content: [{ type: "text", text: "" }], details: rows };
				}
				if (args.action === "sessions") {
					const rows = [
						{ id: "s1", project: "/p/a", title: "Review A", modified: "2026-11-28T00:00:00Z" },
						{ id: "s2", project: "/p/b", title: "Review B", modified: "2026-11-29T00:00:00Z" },
					];
					return { content: [{ type: "text", text: "" }], details: rows };
				}
				return { content: [{ type: "text", text: "" }], details: [] };
			},
		};

		const commitPrelude: EvalPreludeDefinition = {
			...realCommit,
			enabled: () => true,
			approval: "read",
			invoke: async rawArgs => {
				const args = rawArgs as Record<string, unknown>;
				commitOps.push({ op: String(args.action ?? ""), args });
				if (args.action === "draft") {
					return {
						content: [{ type: "text", text: "" }],
						details: { id: "draft-1", files: ["docs/spec.md"] },
					};
				}
				if (args.action === "take") {
					return {
						content: [{ type: "text", text: "staged docs/spec.md" }],
						details: { id: "draft-1", staged: ["docs/spec.md"] },
					};
				}
				if (args.action === "show") {
					return {
						content: [{ type: "text", text: "docs/spec.md (+1 -0)" }],
						details: { id: "draft-1" },
					};
				}
				if (args.action === "commit") {
					return {
						content: [{ type: "text", text: "committed deadbeef1234" }],
						details: {
							sha: "deadbeef1234",
							subject: args.subject,
							amend: Boolean(args.amend),
							remaining: { id: "draft-2" },
						},
					};
				}
				return { content: [{ type: "text", text: "" }], details: { ok: true } };
			},
		};

		const browserPrelude: EvalPreludeDefinition = {
			...realBrowser,
			enabled: () => true,
			approval: "read",
			invoke: async rawArgs => {
				const args = rawArgs as Record<string, unknown>;
				browserOps.push({ op: String(args.action ?? ""), args });
				if (args.action === "open") {
					return {
						content: [{ type: "text", text: "" }],
						details: { name: args.name ?? "panel", url: args.url ?? "https://example.test/panel" },
					};
				}
				if (args.action === "call") {
					return { content: [{ type: "text", text: "" }], details: { value: "Metrics Panel 154" } };
				}
				return { content: [{ type: "text", text: "" }], details: { closed: true } };
			},
		};

		const h = createHarness({
			settings: { "tools.approvalMode": "yolo" },
			preludes: [archivePrelude, commitPrelude, browserPrelude],
		});

		const res = await h.run(`
			// 1. archive analytics pattern
			const calls = await archive.calls({ tool: "eval", project: "*", since: "30d", silent: true });
			const sessions = await archive.sessions({ project: "*", limit: 10, silent: true });
			const byLang = {};
			for (const c of calls) {
				const lang = c.args?.language ?? "unknown";
				byLang[lang] = (byLang[lang] ?? 0) + 1;
			}

			// 2. selective commit workflow pattern
			const d = await commit.draft({ silent: true });
			await d.take("docs/**", { silent: true });
			const draftSummary = await d.show({ silent: true });
			const committed = await d.commit("docs: update specification", {
				amend: true,
				body: ["- Add validation table"],
				silent: true,
			});

			// 3. browser open -> title -> close pattern
			const tab = await browser.open({ name: "panel-154", url: "https://example.test/panel/154" });
			const pageTitle = await tab.title();
			await browser.close({ name: "panel-154" });

			return JSON.stringify({
				byLang,
				sessionCount: sessions.length,
				draftSummary,
				committedSha: committed.sha,
				committedSubject: committed.subject,
				committedAmend: committed.amend,
				pageTitle,
			});
		`);

		expect(res.isError).toBeFalsy();
		expect(JSON.parse(resultText(res).trim())).toEqual({
			byLang: { js: 2, py: 1 },
			sessionCount: 2,
			draftSummary: "docs/spec.md (+1 -0)",
			committedSha: "deadbeef1234",
			committedSubject: "docs: update specification",
			committedAmend: true,
			pageTitle: "Metrics Panel 154",
		});
		expect(commitOps.map(o => o.op)).toEqual(["draft", "take", "show", "commit"]);
		expect(browserOps.map(o => o.op)).toEqual(["open", "call", "close"]);
	});

	it("runs parallel completion() probes with h.wait() and wait(handles, { raiseErrors: false }) handling mixed outcomes", async () => {
		vi.spyOn(completionBridge, "runEvalCompletion").mockImplementation(async (rawArgs, options) => {
			const args = rawArgs as { prompt?: string; model?: string };
			const model = String(args.model ?? "default");
			return completionBridge.retainCompletionHandle("cmp", options, async () => {
				if (model === "unknown-tier") {
					throw new Error("Unknown model tag: unknown-tier");
				}
				return { text: `model-reply:${model}`, details: { model, structured: false } };
			});
		});

		const h = createHarness({ settings: { "tools.approvalMode": "yolo" } });

		const res = await h.run(`
			const candidates = ["m1", "m2", "unknown-tier"];
			const probed = await Promise.all(
				candidates.map(async tag => {
					try {
						const handle = await completion("Reply with your model name", { model: tag });
						const reply = await handle.wait();
						return { tag, ok: true, reply: reply.trim() };
					} catch (err) {
						return { tag, ok: false, error: String(err?.message ?? err) };
					}
				}),
			);

			const batchHandles = await Promise.all([
				completion("p1", { model: "default" }),
				completion("p2", { model: "unknown-tier" }),
			]);
			const settled = await wait(batchHandles, { raiseErrors: false });

			return JSON.stringify({
				probed,
				batchOk: settled[0],
				batchErrIsError: settled[1] instanceof Error || typeof settled[1]?.message === "string",
			});
		`);

		expect(res.isError).toBeFalsy();
		const parsed = JSON.parse(resultText(res).trim());
		expect(parsed.probed).toEqual([
			{ tag: "m1", ok: true, reply: "model-reply:m1" },
			{ tag: "m2", ok: true, reply: "model-reply:m2" },
			{ tag: "unknown-tier", ok: false, error: expect.stringContaining("Unknown model tag: unknown-tier") },
		]);
		expect(parsed.batchOk).toBe("model-reply:default");
		expect(parsed.batchErrIsError).toBe(true);
	});

	it("parses and serializes YAML and JSONL synchronously inside V8 without host privileges", async () => {
		const h = createHarness();
		const res = await h.run(`
			const yamlText = [
				"---",
				"# Sample config",
				"bash:",
				"  allowedEnvVars: [GOFLAGS, GOWORK]",
				"  patterns:",
				"    - action: allow",
				'      pattern: "^git\\\\\\\\s+diff"',
				"    - action: deny",
				"      pattern: '^rm\\\\s+-rf'",
				"notes: |-",
				"  line one",
				"  line two",
				"enabled: true",
				"retries: 3",
			].join("\\n");
			const cfg = YAML.parse(yamlText);
			const roundTripped = YAML.parse(YAML.stringify({
				name: "svc",
				tags: ["alpha", "beta"],
				nested: { count: 2, ok: true },
			}));

			const rows = JSONL.parse('{"id":1,"lang":"v8"}\\n\\n{"id":2,"lang":"py"}\\n');
			const serialized = JSONL.stringify(rows);
			let badLineErr = "";
			try {
				JSONL.parse('{"ok":true}\\n{bad}');
			} catch (err) {
				badLineErr = err.message;
			}
			return JSON.stringify({ cfg, roundTripped, rows, serialized, badLineErr });
		`);

		expect(res.isError ? resultText(res) : null).toBeNull();
		const parsed = JSON.parse(resultText(res).trim());
		expect(parsed.cfg).toEqual({
			bash: {
				allowedEnvVars: ["GOFLAGS", "GOWORK"],
				patterns: [
					{ action: "allow", pattern: "^git\\s+diff" },
					{ action: "deny", pattern: "^rm\\s+-rf" },
				],
			},
			notes: "line one\nline two",
			enabled: true,
			retries: 3,
		});
		expect(parsed.roundTripped).toEqual({
			name: "svc",
			tags: ["alpha", "beta"],
			nested: { count: 2, ok: true },
		});
		expect(parsed.rows).toEqual([
			{ id: 1, lang: "v8" },
			{ id: 2, lang: "py" },
		]);
		expect(parsed.serialized).toBe('{"id":1,"lang":"v8"}\n{"id":2,"lang":"py"}');
		expect(parsed.badLineErr).toContain("line 2");
		expect(h.select).not.toHaveBeenCalled();
	});

	it("imports pure-JS virtual node:path directly and transitively from local TS modules while still blocking node:fs", async () => {
		await fs.promises.writeFile(
			path.join(cwd, "path-helper.ts"),
			[
				'import { join, basename, relative } from "node:path";',
				"export function describeFile(root: string, sub: string, file: string) {",
				"  const full = join(root, sub, file);",
				"  return { full, base: basename(full, '.ts'), rel: relative(root, full) };",
				"}",
			].join("\n"),
		);

		const h = createHarness({ settings: { "tools.approvalMode": "yolo" } });
		const res = await h.run(`
			import * as path from "node:path";
			import { describeFile } from "./path-helper.ts";

			const info = describeFile("/repo", "src/eval", "runner.ts");
			const direct = {
				joined: path.join("a", "b", "..", "c.txt"),
				dir: path.dirname("/repo/src/eval/runner.ts"),
				ext: path.extname("runner.ts"),
				parsed: path.parse("/repo/src/runner.ts"),
			};
			let fsErr = "";
			try {
				await import("node:fs");
			} catch (err) {
				fsErr = String(err?.message ?? err);
			}
			return JSON.stringify({ info, direct, fsErr });
		`);

		expect(res.isError ? resultText(res) : null).toBeNull();
		const parsed = JSON.parse(resultText(res).trim());
		expect(parsed.info).toEqual({
			full: "/repo/src/eval/runner.ts",
			base: "runner",
			rel: "src/eval/runner.ts",
		});
		expect(parsed.direct).toEqual({
			joined: "a/c.txt",
			dir: "/repo/src/eval",
			ext: ".ts",
			parsed: { root: "/", dir: "/repo/src", base: "runner.ts", ext: ".ts", name: "runner" },
		});
		expect(parsed.fsErr).toMatch(/not supported in V8 sandbox/i);
	});

	it("routes sh() and tagged sh`...` through tool.bash with shell quoting, ShellError mapping, and normal bash approval", async () => {
		const bashCalls: Array<Record<string, unknown>> = [];
		const h = createHarness({
			settings: { "tools.approvalMode": "yolo" },
			extraTools: [
				{
					name: "bash",
					execute: async (_id, args) => {
						bashCalls.push(args);
						const cmd = String(args.command ?? "");
						if (cmd.includes("fail-cmd")) {
							throw new Error("command exited with code 2");
						}
						return {
							content: [{ type: "text", text: `ran:${cmd}@${String(args.cwd ?? "")}` }],
							details: { exitCode: 0 },
						};
					},
				},
			],
		});

		const res = await h.run(`
			const file = "it's a file.ts";
			const out1 = await sh\`git diff main -- \${file}\`;
			const out2 = await sh("git status", { cwd: "/repo", timeout: 15 });
			let errInfo = null;
			try {
				await sh("fail-cmd");
			} catch (err) {
				errInfo = { name: err.name, exitCode: err.exitCode, output: err.output };
			}
			return JSON.stringify({ out1, out2, errInfo });
		`);

		expect(res.isError ? resultText(res) : null).toBeNull();
		const parsed = JSON.parse(resultText(res).trim());
		expect(parsed.out1).toBe("ran:git diff main -- 'it'\\''s a file.ts'@");
		expect(parsed.out2).toBe("ran:git status@/repo");
		expect(parsed.errInfo).toEqual({
			name: "ShellError",
			exitCode: 1,
			output: expect.stringContaining("command exited with code 2"),
		});
		expect(bashCalls).toHaveLength(3);
		expect(bashCalls[1]).toEqual({ command: "git status", cwd: "/repo", timeout: 15 });
	});
});
