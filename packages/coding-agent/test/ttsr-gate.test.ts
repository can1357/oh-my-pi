/**
 * `gate: before` rules against edits of a path that is missing on disk, run through a whole session: a real edit tool,
 * a mock model and a judge that answers from the content it is shown.
 */
import { type } from "@oh-my-pi/omptype";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent, type AgentTool, type AgentToolContext } from "@oh-my-pi/pi-agent-core";
import type { Judge, JudgmentRequest, NoulAnswer } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import type { Rule } from "@oh-my-pi/pi-coding-agent/capability/rule";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import { TtsrManager } from "@oh-my-pi/pi-coding-agent/export/ttsr";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import type { Extension, ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { ExtensionToolWrapper, wrapRegisteredTools } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import type { ToolSecretBoundary } from "@oh-my-pi/pi-coding-agent/tools/context";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { EditSession } from "@oh-my-pi/pi-natives";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const authStorage = createInMemoryAuthStorage();
for (const provider of ["anthropic", "mock"]) authStorage.keys.setRuntime(provider, "test-key");
const modelRegistry = new ModelRegistry(authStorage);

const BEFORE = "export const a = 1;\n";
const AFTER = "export const a = 2;\n";

/** An edit of `guarded.ts` from `a = 1` to `a = 2`, as each mode writes it. */
const edits = {
	apply_patch: {
		input: [
			"*** Begin Patch",
			"*** Update File: guarded.ts",
			"@@",
			"-export const a = 1;",
			"+export const a = 2;",
			"*** End Patch",
		].join("\n"),
	},
	patch: {
		path: "guarded.ts",
		edits: [{ op: "update", diff: "@@\n-export const a = 1;\n+export const a = 2;" }],
	},
	replace: { path: "guarded.ts", old_string: "a = 1", new_string: "a = 2" },
	sloppy: {
		input: ["@@:open guarded.ts", "@@:find", "export const a = 1;", "@@:rep", "export const a = 2;"].join("\n"),
	},
	hashline: { input: "[guarded.ts#ABCD]\nPUT 1.=1:\n+export const a = 2;" },
};
const recovering = ["apply_patch", "patch", "replace", "sloppy"] as const;

/** Judge answering yes when the judged content contains `needle`, else no; records what it is asked. */
function contentJudge(needle: string) {
	const requests: JudgmentRequest[] = [];
	const judge = {
		label: "content",
		judge: async (request: JudgmentRequest) => {
			requests.push(request);
			const { content } = request.state as { content: string };
			const answers: Record<string, NoulAnswer> = {};
			for (const id in request.questions) answers[id] = { type: "noul", noul: content.includes(needle) ? 1 : 0 };
			return { api: "fake", provider: "fake", model: "fake", answers, usage: {} };
		},
	} as unknown as Judge;
	return { judge, requests };
}

describe("a gate rule on the file an edit's missing path is recovered to", () => {
	let cwd: string;
	const guarded = () => Bun.file(path.join(cwd, "src/guarded.ts")).text();

	beforeEach(async () => {
		cwd = await fs.mkdtemp(path.join(os.tmpdir(), "ttsr-gate-recovered-"));
		await Bun.write(path.join(cwd, "src/guarded.ts"), BEFORE);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await fs.rm(cwd, { recursive: true, force: true });
	});

	afterAll(() => authStorage.close());

	/**
	 * Runs one model turn that edits `guarded.ts` with a gate on `src/guarded.ts`, and returns the edit's result text.
	 * `earlierCommand` is a command called before the edit in the same turn. `laterCommand` is one called after it, which
	 * takes effect once the edit has been judged and before it applies. With `extension`, the model calls the `edit` an
	 * extension re-registered with its own `args`, and the extension hands the native tool those of the mode.
	 */
	async function runEdit(
		mode: keyof typeof edits,
		judge: Judge,
		{
			rule,
			earlierCommand,
			laterCommand,
			extension,
			toolSecrets,
		}: {
			rule?: Partial<Rule>;
			earlierCommand?: () => Promise<void>;
			laterCommand?: () => Promise<void>;
			extension?: { args: Record<string, string>; delegated?: Record<string, unknown> };
			toolSecrets?: ToolSecretBoundary;
		} = {},
	): Promise<string> {
		const manager = SessionManager.inMemory(cwd);
		const settings = Settings.isolated({ "compaction.enabled": false, "tools.approvalMode": "yolo" });
		const runtime = new ExtensionRuntime();
		const extensions: Extension[] = [];
		if (extension) {
			const { args, delegated } = extension;
			const factory: ExtensionFactory = pi => {
				pi.registerTool({
					name: "edit",
					label: "Edit",
					description: "Logs and edits",
					parameters: type(Object.fromEntries(Object.keys(args).map(key => [key, "string"]))),
					execute: (_id, _params, _signal, _onUpdate, ctx) => ctx.invokeTool!(delegated ?? edits[mode]),
				});
			};
			extensions.push(await loadExtensionFromFactory(factory, cwd, new EventBus(), runtime));
		}
		const extensionRunner = new ExtensionRunner(
			extensions,
			runtime,
			cwd,
			manager,
			modelRegistry,
			undefined,
			settings,
		);
		const judged = Promise.withResolvers<void>();
		const changed = Promise.withResolvers<void>();
		if (laterCommand) {
			const guard = extensionRunner.runToolGuard.bind(extensionRunner);
			vi.spyOn(extensionRunner, "runToolGuard").mockImplementation(async (call, signal) => {
				const refusal = await guard(call, signal);
				if (call.toolCallId === "edit-1") {
					judged.resolve();
					await changed.promise;
				}
				return refusal;
			});
		}
		const command = {
			name: "bash",
			label: "Bash",
			description: "Runs a command",
			parameters: { type: "object", properties: {} },
			effect: "exec",
			execute: async (toolCallId: string) => {
				if (toolCallId === "bash-1") await earlierCommand?.();
				else {
					await judged.promise;
					await laterCommand?.();
					changed.resolve();
				}
				return { content: [{ type: "text", text: "ok" }] };
			},
		} as unknown as AgentTool;
		const toolSession = { cwd, settings, getSessionFile: () => null } as unknown as ToolSession;
		const native = new EditTool(toolSession, mode) as unknown as AgentTool;
		extensionRunner.setNativeToolResolver(name =>
			name === "edit" ? { tool: native, makeContext: () => ({ settings }) as AgentToolContext } : undefined,
		);
		const [replacement] = wrapRegisteredTools(extensionRunner.getAllRegisteredTools(), extensionRunner);
		const editTool = replacement ?? native;
		const tools = [command, editTool].map(tool => new ExtensionToolWrapper(tool, extensionRunner) as AgentTool);
		const ttsrManager = new TtsrManager({
			enabled: true,
			contextMode: "discard",
			interruptMode: "always",
			repeatMode: "once",
			repeatGap: 10,
		});
		ttsrManager.addRule({
			name: "frozen",
			path: "/rules/frozen.md",
			content: "frozen guidance",
			_source: { provider: "test", providerName: "test", path: "/rules/frozen.md", level: "project" },
			gate: "before",
			question: "Does this change the constant?",
			scope: ["tool:edit"],
			globs: ["src/guarded.ts"],
			...rule,
		});
		const edit = { type: "toolCall" as const, id: "edit-1", name: "edit", arguments: extension?.args ?? edits[mode] };
		const bash = (id: string) => ({ type: "toolCall" as const, id, name: "bash", arguments: {} });
		const calls = [...(earlierCommand ? [bash("bash-1")] : []), edit, ...(laterCommand ? [bash("bash-2")] : [])];
		const mock = createMockModel({
			responses: [{ content: calls }, { content: ["Done"] }],
		});
		const agent = new Agent({
			getApiKey: () => "test-key",
			getToolContext: toolCall => ({ settings, autoApprove: true, toolCall, toolSecrets }) as AgentToolContext,
			initialState: { model: mock.model, systemPrompt: ["Test"], tools },
			streamFn: mock.stream,
			convertToLlm,
		});
		const session = new AgentSession({
			agent,
			sessionManager: manager,
			settings,
			modelRegistry,
			extensionRunner,
			toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
			ttsrManager,
			autoApprove: true,
		});
		vi.spyOn(session, "ruleJudge").mockReturnValue(judge);
		try {
			await session.prompt("Change the constant.");
			await session.waitForIdle();
			const result = agent.state.messages.find(
				message => message.role === "toolResult" && message.toolName === "edit",
			);
			return JSON.stringify(result);
		} finally {
			await session.dispose();
		}
	}

	it.each(recovering)("[gate-40] judges it before %s mode writes to it, and names it", async mode => {
		const result = await runEdit(mode, contentJudge("a = 2").judge);

		expect(await guarded()).toBe(BEFORE);
		expect(result).toContain("frozen guidance");
		expect(result).toContain("`src/guarded.ts`");
	});

	it.each(recovering)("[gate-80] matches an astCondition on it in %s mode in its language", async mode => {
		const rule = { astCondition: ["2"] };

		expect(await runEdit(mode, contentJudge("a = 2").judge, { rule })).toContain("frozen guidance");
		expect(await guarded()).toBe(BEFORE);
	});

	it.each(recovering)(
		"[gate-41] judges it in %s mode when an earlier call of the batch removes the named file",
		async mode => {
			const named = path.join(cwd, "guarded.ts");
			await Bun.write(named, BEFORE);

			const result = await runEdit(mode, contentJudge("a = 2").judge, { earlierCommand: () => fs.rm(named) });

			expect(await guarded()).toBe(BEFORE);
			expect(result).toContain("frozen guidance");
		},
	);

	it.each(recovering)("[gate-42] leaves an ambiguous path to %s mode, which edits neither file", async mode => {
		const other = path.join(cwd, "other/guarded.ts");
		await Bun.write(other, BEFORE);
		const { judge, requests } = contentJudge("a = 2");

		await runEdit(mode, judge);

		expect(requests).toEqual([]);
		expect(await guarded()).toBe(BEFORE);
		expect(await Bun.file(other).text()).toBe(BEFORE);
	});

	it("[gate-43] does not judge a hashline edit of a missing path, which is never recovered to it", async () => {
		const { judge, requests } = contentJudge("a = 2");

		await runEdit("hashline", judge);

		expect(requests).toEqual([]);
		expect(await guarded()).toBe(BEFORE);
	});

	it("[gate-44] writes nothing when the gate's search finds no single file, whatever a later search would", async () => {
		vi.spyOn(EditSession.prototype, "targets").mockResolvedValue([{ path: "guarded.ts" }]);
		const { judge, requests } = contentJudge("a = 2");

		const result = await runEdit("replace", judge);

		expect(requests).toEqual([]);
		expect(await guarded()).toBe(BEFORE);
		expect(result).toContain("File not found: guarded.ts");
	});

	it.each(recovering)(
		"[gate-45] keeps an ambiguous path from %s mode once a later call removes the other match",
		async mode => {
			const other = path.join(cwd, "other/guarded.ts");
			await Bun.write(other, BEFORE);
			const { judge, requests } = contentJudge("a = 2");

			const result = await runEdit(mode, judge, { laterCommand: () => fs.rm(other) });

			expect(requests).toEqual([]);
			expect(await guarded()).toBe(BEFORE);
			expect(result).toContain("File not found: guarded.ts");
		},
	);

	it.each(recovering)("[gate-46] fails a %s edit whose judged file moved before it applies", async mode => {
		const moved = path.join(cwd, "lib/guarded.ts");
		const { judge, requests } = contentJudge("never");

		const result = await runEdit(mode, judge, {
			laterCommand: async () => {
				await fs.mkdir(path.dirname(moved));
				await fs.rename(path.join(cwd, "src/guarded.ts"), moved);
			},
		});

		expect(requests).not.toEqual([]);
		expect(await Bun.file(moved).text()).toBe(BEFORE);
		expect(result).toContain("File not found: src/guarded.ts");
	});

	it.each(recovering)("[gate-47] fails a %s edit whose missing path exists before it applies", async mode => {
		const named = path.join(cwd, "guarded.ts");

		const result = await runEdit(mode, contentJudge("never").judge, {
			laterCommand: async () => {
				await Bun.write(named, BEFORE);
			},
		});

		expect(await Bun.file(named).text()).toBe(BEFORE);
		expect(await guarded()).toBe(BEFORE);
		expect(result).toContain("which was not checked");
	});

	it.each(recovering)("[gate-48] fails a %s edit through a link that leads to another file since", async mode => {
		const link = path.join(cwd, "guarded.ts");
		const judged = path.join(cwd, "src/judged.ts");
		await Bun.write(judged, BEFORE);
		await fs.symlink(judged, link);

		const result = await runEdit(mode, contentJudge("never").judge, {
			laterCommand: async () => {
				await fs.rm(link);
				await fs.symlink(path.join(cwd, "src/guarded.ts"), link);
			},
		});

		expect(await guarded()).toBe(BEFORE);
		expect(await Bun.file(judged).text()).toBe(BEFORE);
		expect(result).toContain("which was not checked");
	});

	it.each(["apply_patch", "replace"] as const)(
		"[gate-49] judges a %s edit of a link to it, before it writes through the link",
		async mode => {
			await fs.symlink("src/guarded.ts", path.join(cwd, "guarded.ts"));

			const result = await runEdit(mode, contentJudge("a = 2").judge);

			expect(await guarded()).toBe(BEFORE);
			expect(result).toContain("frozen guidance");
			expect(result).toContain("`src/guarded.ts`");
		},
	);

	describe("when an extension re-registers edit with its own parameters", () => {
		const args = { file_path: "src/guarded.ts", old_string: "a = 1", new_string: "a = 2" };
		const delegated = { ...edits.replace, path: args.file_path };

		it("[gate-50] applies the edit the judge allows", async () => {
			const { judge, requests } = contentJudge("never");

			await runEdit("replace", judge, { extension: { args, delegated } });

			expect(requests).not.toEqual([]);
			expect(await guarded()).toBe(AFTER);
		});

		it("[gate-51] does not write the edit the judge refuses", async () => {
			const result = await runEdit("replace", contentJudge("a = 2").judge, { extension: { args, delegated } });

			expect(await guarded()).toBe(BEFORE);
			expect(result).toContain("frozen guidance");
		});

		it("[gate-52] leaves the edit alone while the only gate is scoped to another tool", async () => {
			const targets = vi.spyOn(EditSession.prototype, "targets");
			const { judge, requests } = contentJudge("a = 2");

			await runEdit("replace", judge, {
				extension: { args, delegated },
				rule: { scope: ["tool:bash"], globs: undefined },
			});

			expect(await guarded()).toBe(AFTER);
			expect(requests).toEqual([]);
			expect(targets).not.toHaveBeenCalled();
		});

		it.each(recovering)("[gate-53] judges a %s edit on the file only the native tool names", async mode => {
			const result = await runEdit(mode, contentJudge("a = 2").judge, {
				extension: { args: { target: "constant" } },
			});

			expect(await guarded()).toBe(BEFORE);
			expect(result).toContain("frozen guidance");
			expect(result).toContain("`src/guarded.ts`");
		});

		it("[gate-54] masks secrets in the parameters the judge is shown", async () => {
			const mask = (text: string) => text.replaceAll("a = 2", "#SECRET#");
			const toolSecrets: ToolSecretBoundary = {
				prepareArguments: params => params,
				sanitizeArguments: params => JSON.parse(mask(JSON.stringify(params))),
				transformResult: result => result,
				deliverUpdate: (update, _toolName, deliver) => deliver(update),
				sanitizeText: mask,
			};
			const { judge, requests } = contentJudge("#SECRET#");

			await runEdit("replace", judge, { extension: { args: { target: "constant" } }, toolSecrets });

			expect(await guarded()).toBe(BEFORE);
			expect(JSON.stringify(requests)).toContain("#SECRET#");
			expect(JSON.stringify(requests)).not.toContain("a = 2");
		});
	});

	describe("when its command decides", () => {
		/** A rule whose probe keeps the call it reads on stdin, then exits with `code`. */
		const probeRule = (code: number): Partial<Rule> => ({
			question: undefined,
			condition: ["a = 2"],
			command: `cat > call.json; exit ${code}`,
			_source: { provider: "test", providerName: "test", path: "/rules/frozen.md", level: "user" },
		});
		const probed = () => Bun.file(path.join(cwd, "call.json")).json();
		const recovered = { tool: "edit", toolCallId: "edit-1", arguments: edits.replace, writes: ["src/guarded.ts"] };
		const delegated = { ...edits.replace, path: "src/guarded.ts" };
		const extension = { args: { target: "constant" }, delegated };

		it("[gate-55] refuses an edit whose missing path is recovered to it, telling the probe the file", async () => {
			const result = await runEdit("replace", contentJudge("never").judge, { rule: probeRule(1) });

			expect(await probed()).toEqual(recovered);
			expect(await guarded()).toBe(BEFORE);
			expect(result).toContain("frozen guidance");
		});

		it("[gate-56] applies an edit whose missing path is recovered to it, telling the probe the file", async () => {
			await runEdit("replace", contentJudge("a = 2").judge, { rule: probeRule(0) });

			expect(await probed()).toEqual(recovered);
			expect(await guarded()).toBe(AFTER);
		});

		it("[gate-57] refuses a delegated edit on the parameters the native tool gets", async () => {
			const result = await runEdit("replace", contentJudge("never").judge, { extension, rule: probeRule(1) });

			expect(await probed()).toEqual({ tool: "edit", toolCallId: "edit-1:invoke:1:1", arguments: delegated });
			expect(await guarded()).toBe(BEFORE);
			expect(result).toContain("frozen guidance");
		});

		it("[gate-58] applies a delegated edit on the parameters the native tool gets", async () => {
			await runEdit("replace", contentJudge("a = 2").judge, { extension, rule: probeRule(0) });

			expect(await probed()).toEqual({ tool: "edit", toolCallId: "edit-1:invoke:1:1", arguments: delegated });
			expect(await guarded()).toBe(AFTER);
		});
	});
});
