/**
 * `gate: before` rules against edits of a path that is missing on disk, run through a whole session: a real edit tool,
 * a mock model and a judge that answers from the content it is shown.
 */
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
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { ExtensionToolWrapper } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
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
	 * `earlierCommand` is a command called before the edit in the same turn.
	 */
	async function runEdit(
		mode: keyof typeof edits,
		judge: Judge,
		{ rule, earlierCommand }: { rule?: Partial<Rule>; earlierCommand?: () => Promise<void> } = {},
	): Promise<string> {
		const manager = SessionManager.inMemory(cwd);
		const settings = Settings.isolated({ "compaction.enabled": false, "tools.approvalMode": "yolo" });
		const extensionRunner = new ExtensionRunner(
			[],
			new ExtensionRuntime(),
			cwd,
			manager,
			modelRegistry,
			undefined,
			settings,
		);
		const command = {
			name: "bash",
			label: "Bash",
			description: "Runs a command",
			parameters: { type: "object", properties: {} },
			effect: "exec",
			execute: async () => {
				await earlierCommand?.();
				return { content: [{ type: "text", text: "ok" }] };
			},
		} as unknown as AgentTool;
		const toolSession = { cwd, settings, getSessionFile: () => null } as unknown as ToolSession;
		const tools = [command, new EditTool(toolSession, mode) as unknown as AgentTool].map(
			tool => new ExtensionToolWrapper(tool, extensionRunner) as AgentTool,
		);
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
		const edit = { type: "toolCall" as const, id: "edit-1", name: "edit", arguments: edits[mode] };
		const earlier = { type: "toolCall" as const, id: "bash-1", name: "bash", arguments: {} };
		const mock = createMockModel({
			responses: [{ content: earlierCommand ? [earlier, edit] : [edit] }, { content: ["Done"] }],
		});
		const agent = new Agent({
			getApiKey: () => "test-key",
			getToolContext: toolCall => ({ settings, autoApprove: true, toolCall }) as AgentToolContext,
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

	// The gate's search ends undecided; the edit's own search, moments later, finds src/guarded.ts.
	it.each([
		["refuses on the judge's yes", "a = 2", "allow", { globs: ["src/guarded.ts"] }, BEFORE],
		["does not take the judge's no for a rule that blocks", "never", "block", { globs: ["src/guarded.ts"] }, BEFORE],
		[
			"covers a path in the tool scope",
			"never",
			"block",
			{ globs: undefined, scope: ["tool:edit(src/*.ts)"] },
			BEFORE,
		],
		["runs on the judge's no for a rule that allows", "never", "allow", { globs: ["src/guarded.ts"] }, AFTER],
	] as const)("[gate-44] when the search for it is cut off, %s", async (_, needle, onJudgeError, paths, content) => {
		vi.spyOn(EditSession.prototype, "recoveredTargets").mockResolvedValue([{ path: "guarded.ts" }]);
		const rule: Partial<Rule> = { onJudgeError, globs: paths.globs && [...paths.globs] };
		if ("scope" in paths) rule.scope = [...paths.scope];

		const result = await runEdit("replace", contentJudge(needle).judge, { rule });

		expect(await guarded()).toBe(content);
		expect(result.includes("frozen guidance")).toBe(content === BEFORE);
	});
});
