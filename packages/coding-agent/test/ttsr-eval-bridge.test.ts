import { afterAll, afterEach, describe, expect, it } from "bun:test";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import type { Rule } from "@oh-my-pi/pi-coding-agent/capability/rule";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as jsContextManager from "@oh-my-pi/pi-coding-agent/eval/js/context-manager";
import { disposeAllKernelSessions } from "@oh-my-pi/pi-coding-agent/eval/py/executor";
import { TtsrManager } from "@oh-my-pi/pi-coding-agent/export/ttsr";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { ExtensionToolWrapper } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { EvalTool } from "@oh-my-pi/pi-coding-agent/tools/eval";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const authStorage = createInMemoryAuthStorage();
for (const provider of ["anthropic", "mock"]) authStorage.keys.setRuntime(provider, "test-key");
const modelRegistry = new ModelRegistry(authStorage, undefined, { settings: Settings.isolated() });

afterAll(() => authStorage.close());
afterEach(async () => {
	await jsContextManager.disposeAllVmContexts();
	await disposeAllKernelSessions();
});

type RuleSpec = Pick<Rule, "name" | "content"> &
	Partial<Pick<Rule, "condition" | "astCondition" | "interruptMode" | "description">>;

/**
 * Runs one model turn whose only tool call is a JS eval issuing `tool.write(file)` per file, with
 * `rule` armed in TTSR (interrupt "always") and eval/write wrapped like extension tools.
 */
async function writeThroughEval(id: string, cwd: string, files: { path: string; content: string }[], rule: RuleSpec) {
	const manager = SessionManager.inMemory(cwd);
	const settings = Settings.isolated({
		"compaction.enabled": false,
		"tools.approvalMode": "yolo",
	});
	const extensionRunner = new ExtensionRunner(
		[],
		new ExtensionRuntime(),
		cwd,
		manager,
		modelRegistry,
		undefined,
		settings,
	);
	const code = files.map(file => `await tool.write(${JSON.stringify(file)})`).join(";\n");
	const mock = createMockModel({
		responses: [
			{ content: [{ type: "toolCall", name: "eval", arguments: { language: "js", code } }] },
			{ content: ["Done"] },
		],
	});
	const sessionRef: { current?: AgentSession } = {};
	const toolSession: ToolSession = {
		cwd,
		hasUI: false,
		getSessionFile: () => null,
		getSessionId: () => manager.getSessionId(),
		getSessionSpawns: () => "*",
		sessionManager: manager,
		settings,
		getActiveModel: () => mock.model,
		getEvalSessionId: () => id,
		getEvalKernelOwnerId: () => id,
		getAdvertisedEvalToolNames: () => sessionRef.current?.getAdvertisedEvalToolNames() ?? [],
		getToolForEvalBridge: name => sessionRef.current?.getToolForEvalBridge(name),
		getToolContext: () => ({ settings, autoApprove: true }) as never,
	};
	const tools = [new EvalTool(toolSession), new WriteTool(toolSession)].map(
		tool => new ExtensionToolWrapper(tool as unknown as AgentTool, extensionRunner) as AgentTool,
	);
	const ttsrManager = new TtsrManager({
		enabled: true,
		contextMode: "keep",
		interruptMode: "always",
		repeatMode: "once",
		repeatGap: 10,
	});
	const path = `${rule.name}.md`;
	expect(
		ttsrManager.addRule({
			...rule,
			path,
			scope: ["tool:write(*.ts)"],
			_source: { provider: "test", providerName: "test", path, level: "project" },
		}),
	).toBe(true);
	const agent = new Agent({
		getApiKey: () => "test-key",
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
	sessionRef.current = session;
	try {
		await session.prompt("Use eval to write the source files.");
		await session.waitForIdle();
		const injectedRules = manager
			.getEntries()
			.flatMap(entry => (entry.type === "ttsr_injection" ? entry.injectedRules : []));
		return { transcript: JSON.stringify(agent.state.messages), injectedRules };
	} finally {
		await session.dispose();
	}
}

describe("TTSR eval bridge enforcement", () => {
	it.each([
		["regex", "always", true],
		["ast", "always", true],
		["regex", "never", false],
		["ast", "never", false],
	] as const)("%s %s rule on a write issued inside eval", async (kind, interruptMode, blocks) => {
		using tempDir = TempDir.createSync(`pi-ttsr-${kind}-bridge-`);
		const target = `${tempDir.path()}/probe.ts`;
		const rule: RuleSpec =
			kind === "regex"
				? { name: "no-forbidden-token", content: "Do not write FORBIDDEN_TOKEN.", condition: ["FORBIDDEN_TOKEN"] }
				: { name: "no-console-log", content: "Do not add console.log calls.", astCondition: ["console.log($$$)"] };
		const content = kind === "regex" ? "FORBIDDEN_TOKEN\n" : 'console.log("FORBIDDEN_TOKEN");\n';
		const { transcript, injectedRules } = await writeThroughEval(
			`ttsr-${kind}-bridge`,
			tempDir.path(),
			[{ path: target, content }],
			{ ...rule, interruptMode, description: "eval bridge regression rule" },
		);

		expect(await Bun.file(target).exists()).toBe(!blocks);
		expect(transcript).toContain(rule.name);
		expect(transcript).toContain(rule.content);
		expect(injectedRules).toEqual([rule.name]);
	});

	it.each(["regex", "ast"] as const)("allows %s near-miss source through eval", async kind => {
		using tempDir = TempDir.createSync(`pi-ttsr-${kind}-near-miss-`);
		const files = [
			{ path: `${tempDir.path()}/string.ts`, content: `const marker = "console.log(";\n` },
			{ path: `${tempDir.path()}/comment.ts`, content: "// console.log(\nexport const ok = true;\n" },
			{ path: `${tempDir.path()}/README.md`, content: "console.log(\n" },
			{ path: `${tempDir.path()}/real.ts`, content: 'console.log("bad");\n' },
		];
		const { transcript } = await writeThroughEval(`ttsr-${kind}-near-miss`, tempDir.path(), files, {
			name: `near-miss-${kind}`,
			content: "Do not write the real call.",
			...(kind === "regex" ? { condition: ["^console\\.log\\("] } : { astCondition: ["console.log($$$)"] }),
		});

		for (const file of files.slice(0, 3)) expect(await Bun.file(file.path).exists()).toBe(true);
		expect(await Bun.file(files[3]!.path).exists()).toBe(false);
		expect(transcript).toContain(`near-miss-${kind}`);
	});
});
