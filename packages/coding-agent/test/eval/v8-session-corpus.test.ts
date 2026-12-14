import { describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { createArchivePrelude } from "@oh-my-pi/pi-coding-agent/archive/prelude-definition";
import { createCommitPrelude } from "@oh-my-pi/pi-coding-agent/commit/selective/prelude-definition";
import * as completionBridge from "@oh-my-pi/pi-coding-agent/eval/completion-bridge";
import type { EvalPreludeDefinition } from "@oh-my-pi/pi-coding-agent/eval/preludes";
import { createBrowserPreludeDefinition } from "@oh-my-pi/pi-coding-agent/tools/browser/prelude-definition";
import { createV8EvalSuite, hasV8Binary, resultText } from "../helpers/v8-eval-harness";

/**
 * End-to-end contract suite distilled from 460 V8-compatible JavaScript eval cells
 * observed across 42 sessions and 11 projects over 30 days of production usage.
 *
 * Every test executes anonymized, self-contained patterns inside the real `omp-v8-eval`
 * isolate via `EvalTool` + `ExtensionToolWrapper`, defending concrete observable behavior.
 */
describe.skipIf(!hasV8Binary)("V8 sandbox real-world JS session corpus", () => {
	const suite = createV8EvalSuite("v8-corpus", {
		onAfterEach: owners => {
			for (const ownerId of owners) {
				completionBridge.releaseCompletionHandles(ownerId);
			}
		},
	});

	it("orchestrates parallel tool.read, tool.grep, tool.glob, tool.lsp, and tool.task fan-out via Promise.all and Promise.allSettled", async () => {
		await Bun.write(
			path.join(suite.cwd, "alpha.ts"),
			'export const A = 1;\nexport function greet(n: string) {\n\treturn "hi " + n;\n}\n',
		);
		await Bun.write(path.join(suite.cwd, "beta.ts"), "export const B = 2;\nexport const C = 3;\n");

		const seenCalls: Array<{ tool: string; args: Record<string, unknown> }> = [];
		const h = suite.createHarness({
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
		const h = suite.createHarness({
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

	it("executes real archive, commit, and browser prelude scripts inside V8 against deterministic host handlers", async () => {
		const baseSession = suite.createHarness().toolSession;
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

		const h = suite.createHarness({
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

		const h = suite.createHarness({ settings: { "tools.approvalMode": "yolo" } });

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
		const h = suite.createHarness({ settings: { "tools.approvalMode": "always-ask" } });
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

	it("routes sh() and tagged sh`...` through tool.bash with shell quoting, ShellError mapping, and normal bash approval", async () => {
		const bashCalls: Array<Record<string, unknown>> = [];
		const h = suite.createHarness({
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
