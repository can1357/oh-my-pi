import { afterAll, afterEach, beforeAll, beforeEach, type Mock, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentTool, AgentToolContext, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { TSchema } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { EvalPreludeDefinition } from "@oh-my-pi/pi-coding-agent/eval/preludes";
import { disposeV8IsolatesByOwner } from "@oh-my-pi/pi-coding-agent/eval/v8/context-manager";
import { resolveV8KernelIdentity } from "@oh-my-pi/pi-coding-agent/eval/v8/index";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionUIContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { ExtensionToolWrapper } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import type { EvalToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/eval";
import { EvalTool } from "@oh-my-pi/pi-coding-agent/tools/eval";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import { resolveV8EvalBinary } from "@oh-my-pi/pi-natives/v8-eval";
import { getAgentDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";

export const hasV8Binary = resolveV8EvalBinary() !== null;

export interface MockToolSpec {
	name: string;
	execute: (id: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<AgentToolResult<unknown>>;
}

export interface V8EvalSuiteOptions {
	onAfterEach?: (owners: ReadonlySet<string>) => void | Promise<void>;
}

export interface V8EvalHarnessOptions {
	workerName?: string;
	ownerId?: string;
	sessionId?: string;
	settings?: Record<string, unknown>;
	selectHandler?: ExtensionUIContext["select"];
	extraTools?: MockToolSpec[];
	preludes?: EvalPreludeDefinition[];
}

export interface V8EvalRunOptions {
	language?: "py" | "js" | "v8";
	timeout?: number;
	reset?: boolean;
	id?: string;
	signal?: AbortSignal;
}

export interface V8EvalHarness {
	ownerId: string;
	sessionId: string;
	sessionKey: string;
	cwd: string;
	artifactsDir: string;
	evalWrapper: AgentTool<TSchema, EvalToolDetails>;
	context: AgentToolContext;
	select: Mock<ExtensionUIContext["select"]>;
	toolSession: ToolSession;
	run: (code: string, extra?: V8EvalRunOptions) => Promise<AgentToolResult<EvalToolDetails>>;
}

export interface V8EvalSuite {
	readonly cwd: string;
	readonly artifactsDir: string;
	readonly modelRegistry: ModelRegistry;
	createHarness: (options?: V8EvalHarnessOptions) => V8EvalHarness;
}

export function resultText(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content
		.filter(
			(block): block is { type: "text"; text: string } => block.type === "text" && typeof block.text === "string",
		)
		.map(block => block.text)
		.join("\n");
}

/**
 * Shared test suite harness for V8 sandbox `EvalTool` tests.
 * Manages temp workspace/artifacts/agent dirs, `AuthStorage`/`ModelRegistry`,
 * `ExtensionRunner`/`ExtensionToolWrapper`, and deterministic per-owner isolate disposal.
 */
export function createV8EvalSuite(prefix: string, options?: V8EvalSuiteOptions): V8EvalSuite {
	let root: TempDir | undefined;
	let cwd = "";
	let artifactsDir = "";
	let authStorage: AuthStorage | undefined;
	let modelRegistry: ModelRegistry;
	let originalAgentDir: string | undefined;
	let runCounter = 0;
	let callSeq = 0;
	const activeOwners = new Set<string>();

	beforeAll(async () => {
		root = TempDir.createSync(`@omp-${prefix}-`);
		authStorage = await AuthStorage.create(path.join(root.path(), "auth.db"));
		modelRegistry = new ModelRegistry(authStorage);
	});

	afterAll(() => {
		authStorage?.close();
		root?.removeSync();
	});

	beforeEach(() => {
		originalAgentDir = getAgentDir();
		activeOwners.clear();
		const runRoot = path.join(root!.path(), `run-${++runCounter}`);
		cwd = path.join(runRoot, "cwd");
		artifactsDir = path.join(runRoot, "artifacts");
		const agentDir = path.join(runRoot, "agent");
		fs.mkdirSync(cwd, { recursive: true });
		fs.mkdirSync(artifactsDir, { recursive: true });
		fs.mkdirSync(agentDir, { recursive: true });
		setAgentDir(agentDir);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		const owners = new Set(activeOwners);
		activeOwners.clear();
		try {
			await options?.onAfterEach?.(owners);
		} finally {
			await Promise.all([...owners].map(ownerId => disposeV8IsolatesByOwner(ownerId)));
			if (originalAgentDir !== undefined) {
				setAgentDir(originalAgentDir);
			}
		}
	});

	function createHarness(harnessOptions?: V8EvalHarnessOptions): V8EvalHarness {
		const workerName = harnessOptions?.workerName;
		const ownerId =
			harnessOptions?.ownerId ??
			(workerName ? `${prefix}-owner-${runCounter}-${workerName}` : `${prefix}-owner-${runCounter}`);
		activeOwners.add(ownerId);
		const sessionId =
			harnessOptions?.sessionId ??
			(workerName ? `${prefix}-session-${runCounter}-${workerName}` : `${prefix}-session-${runCounter}`);

		let harnessCwd = cwd;
		let harnessArtifactsDir = artifactsDir;
		if (workerName) {
			const workRoot = path.join(root!.path(), `work-${runCounter}-${workerName}`);
			harnessCwd = path.join(workRoot, "cwd");
			harnessArtifactsDir = path.join(workRoot, "artifacts");
			fs.mkdirSync(harnessCwd, { recursive: true });
			fs.mkdirSync(harnessArtifactsDir, { recursive: true });
		}

		const settings = Settings.isolated({
			"eval.v8": true,
			...harnessOptions?.settings,
		});
		const sessionManager = SessionManager.inMemory(harnessCwd);
		const selectHandler: ExtensionUIContext["select"] = harnessOptions?.selectHandler ?? (async () => "Approve");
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
			cwd: harnessCwd,
			hasUI: true,
			settings,
			getAgentId: () => ownerId,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			getSessionId: () => sessionId,
			getEvalSessionId: () => sessionId,
			getEvalKernelOwnerId: () => ownerId,
			getArtifactsDir: () => harnessArtifactsDir,
			getToolContext: () => context,
			getToolByName: name => wrappedTools.get(name),
			getToolForEvalBridge: name => wrappedTools.get(name),
			...(harnessOptions?.preludes ? { getEvalPreludes: () => harnessOptions.preludes! } : {}),
		};

		const evalWrapper = new ExtensionToolWrapper(
			new EvalTool(toolSession) as unknown as AgentTool<TSchema, EvalToolDetails>,
			runner,
		);
		wrappedTools.set("eval", evalWrapper as unknown as AgentTool);
		wrappedTools.set("read", new ExtensionToolWrapper(new ReadTool(toolSession) as unknown as AgentTool, runner));
		wrappedTools.set("write", new ExtensionToolWrapper(new WriteTool(toolSession) as unknown as AgentTool, runner));

		for (const mock of harnessOptions?.extraTools ?? []) {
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

		const sessionKey = resolveV8KernelIdentity(toolSession).sessionKey;
		return {
			ownerId,
			sessionId,
			sessionKey,
			cwd: harnessCwd,
			artifactsDir: harnessArtifactsDir,
			evalWrapper,
			context,
			select,
			toolSession,
			run: (code: string, extra?: V8EvalRunOptions): Promise<AgentToolResult<EvalToolDetails>> => {
				const { id, signal, ...params } = extra ?? {};
				return evalWrapper.execute(
					id ?? `${prefix}-cell-${++callSeq}`,
					{ language: "v8", code, ...params },
					signal,
					undefined,
					context,
				);
			},
		};
	}

	return {
		get cwd() {
			return cwd;
		},
		get artifactsDir() {
			return artifactsDir;
		},
		get modelRegistry() {
			return modelRegistry;
		},
		createHarness,
	};
}
