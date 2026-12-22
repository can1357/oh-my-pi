import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "bun:test";
import type { Api, Model, ModelSpec } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { isSharedLspEnabled } from "@oh-my-pi/pi-coding-agent/lsp/client";
import * as sdk from "@oh-my-pi/pi-coding-agent/sdk";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as structured from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import type {
	StructuredSubagentRequest,
	StructuredSubagentResult,
} from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import { parseWorkloadSpec, resolveWorkloadArgs } from "@oh-my-pi/pi-coding-agent/workload/spec";
import { runWorkload } from "@oh-my-pi/pi-coding-agent/workload/runner";

// Contract: the engine walks the planned waves, threads each step's output into
// the next step's templates, fans `for_each` out one execution per element, and
// applies `retries` / `on_failure` before deciding the run's exit status.
// Shell (`run`) steps need no model, so the whole engine is exercised here
// without a provider: a workload with no `prompt` step never creates a session.

const roots: string[] = [];

async function tempCwd(): Promise<string> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-workload-run-"));
	roots.push(root);
	return root;
}

afterAll(async () => {
	await Promise.all(roots.map(root => fs.rm(root, { recursive: true, force: true })));
});

async function run(yaml: string, options: { set?: string[]; cwd?: string; concurrency?: number } = {}) {
	const spec = parseWorkloadSpec(yaml, "/tmp/test.yml");
	const args = resolveWorkloadArgs(spec, options.set ?? []);
	const cwd = options.cwd ?? (await tempCwd());
	return runWorkload(spec, args, {
		cwd,
		...(options.concurrency !== undefined ? { concurrency: options.concurrency } : {}),
	});
}

const authStorages: AuthStorage[] = [];

afterEach(() => {
	vi.restoreAllMocks();
	for (const storage of authStorages.splice(0)) storage.close();
});

function testModel(provider: string, id: string): Model<Api> {
	return buildModel({
		id,
		name: id,
		api: "openai-completions",
		provider,
		baseUrl: "http://127.0.0.1:8080/v1",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 4096,
		maxTokens: 1024,
	} as ModelSpec<Api>) as Model<Api>;
}

/**
 * Stub the session bootstrap a `prompt` step needs so the spawn path can be
 * driven without credentials: every spawn goes through the mocked
 * `runStructuredSubagent`, so nothing here is used for inference.
 */
async function stubSpawnEnvironment(
	execution: (request: StructuredSubagentRequest) => StructuredSubagentResult,
	overrides: Record<string, unknown> = {},
	models: Model<Api>[] = [testModel("openrouter", "z-ai/workload-test-model")],
) {
	const sessionManager = {
		setSessionName: async () => {},
		appendCustomEntry: () => {},
		ensureOnDisk: async () => {},
		getSessionFile: () => path.join(os.tmpdir(), "omp-workload-test-session.jsonl"),
		getSessionId: () => "workload-test",
		// No artifacts directory: the ledger write is skipped, so the test
		// touches no real session storage.
		getArtifactsDir: () => null,
		getArtifactManager: () => null,
		close: async () => {},
	} as unknown as SessionManager;
	const authStorage = await AuthStorage.create(":memory:");
	authStorages.push(authStorage);
	const settings = Settings.isolated(overrides);
	vi.spyOn(Settings, "init").mockResolvedValue(settings);
	const discoverAuth = vi.spyOn(sdk, "discoverAuthStorage").mockResolvedValue(authStorage);
	vi.spyOn(ModelRegistry.prototype, "refresh").mockResolvedValue(undefined);
	vi.spyOn(ModelRegistry.prototype, "getAvailable").mockReturnValue(models);
	vi.spyOn(SessionManager, "create").mockReturnValue(sessionManager);
	const spy = vi.spyOn(structured, "runStructuredSubagent").mockImplementation(async request => execution(request));
	return { spawns: () => spy.mock.calls.length, spy, authStorage, discoverAuth, settings };
}

function subagentResult(overrides: { error?: string } = {}): StructuredSubagentResult {
	return {
		result: {
			index: 0,
			id: "ask",
			agent: "task",
			agentSource: "bundled",
			task: "do work",
			exitCode: 0,
			output: "partial work",
			stderr: "",
			truncated: false,
			durationMs: 1,
			...overrides,
		},
		policy: {},
		mergeSummary: "",
		changesApplied: null,
		artifactsDir: os.tmpdir(),
		temporaryArtifacts: true,
	} as unknown as StructuredSubagentResult;
}

describe("runWorkload", () => {
	it("threads one step's stdout into a later step's arguments", async () => {
		const result = await run(`
name: chain
args:
  who: { default: "world" }
steps:
  - id: greet
    run: ["echo", "hello \${args.who}"]
  - id: echo_back
    needs: [greet]
    run: ["echo", "saw: \${steps.greet.stdout}"]
`);
		expect(result.status).toBe("ok");
		expect(result.steps.map(step => step.id)).toEqual(["greet", "echo_back"]);
		expect(result.steps.every(step => step.kind === "shell")).toBe(true);
		// No prompt step, so no session and no ledger were created.
		expect(result.sessionFile).toBeUndefined();
	});

	it("exposes exit_code and treats a non-zero shell step as a failure", async () => {
		const result = await run(`
name: gate
steps:
  - id: fails
    run: ["false"]
    on_failure: continue
  - id: report
    needs: [fails]
    run: ["echo", "code=\${steps.fails.exit_code}"]
`);
		expect(result.status).toBe("failed");
		const failed = result.steps.find(step => step.id === "fails");
		expect(failed?.status).toBe("failed");
		expect(failed?.error).toMatch(/exit 1/);
		// `continue` keeps the run going, but a dependent of a failed step is
		// still skipped: its inputs never materialized.
		const report = result.steps.find(step => step.id === "report");
		expect(report?.status).toBe("skipped");
		expect(report?.skipReason).toMatch(/needs "fails"/);
	});

	it("fans a for_each step out over a JSON list produced by an earlier step", async () => {
		const cwd = await tempCwd();
		const result = await run(
			`
name: fanout
steps:
  - id: list
    run: ["echo", "[\\"alpha\\",\\"beta\\",\\"gamma\\"]"]
  - id: touch_each
    needs: [list]
    for_each: "\${steps.list.output}"
    concurrency: 2
    run: ["touch", "\${item}-\${item_index}.txt"]
`,
			{ cwd },
		);
		expect(result.status).toBe("ok");
		const fan = result.steps.find(step => step.id === "touch_each");
		expect(fan?.items).toBe(3);
		expect((await fs.readdir(cwd)).sort()).toEqual(["alpha-0.txt", "beta-1.txt", "gamma-2.txt"]);
	});

	it("fails the whole fan-out step when one item fails, naming the count", async () => {
		const result = await run(`
name: partial
steps:
  - id: list
    run: ["echo", "[\\"ok\\",\\"\\"]"]
  - id: check
    needs: [list]
    for_each: "\${steps.list.output}"
    run: ["test", "-n", "\${item}"]
`);
		expect(result.status).toBe("failed");
		expect(result.steps.find(step => step.id === "check")?.error).toMatch(/1\/2 items failed/);
	});

	it("retries a failing step up to its retry budget", async () => {
		const result = await run(`
name: retry
steps:
  - id: doomed
    run: ["false"]
    retries: 2
`);
		expect(result.status).toBe("failed");
		expect(result.steps[0]?.attempts).toBe(3);
	});

	it("aborts downstream waves on failure but lets independent branches finish", async () => {
		const cwd = await tempCwd();
		const result = await run(
			`
name: abort
steps:
  - id: broken
    run: ["false"]
  - id: sibling
    run: ["touch", "sibling.txt"]
  - id: downstream
    needs: [broken]
    run: ["touch", "downstream.txt"]
`,
			{ cwd },
		);
		expect(result.status).toBe("failed");
		// Same wave as the failure: it was already launched, so it completes.
		expect(result.steps.find(step => step.id === "sibling")?.status).toBe("ok");
		const downstream = result.steps.find(step => step.id === "downstream");
		expect(downstream?.status).toBe("skipped");
		expect(downstream?.skipReason).toMatch(/on_failure: abort/);
		expect(await fs.readdir(cwd)).toEqual(["sibling.txt"]);
	});

	it("reports a for_each expression that is not a list instead of spawning", async () => {
		const result = await run(`
name: badfan
steps:
  - id: text
    run: ["echo", "not a list"]
  - id: fan
    needs: [text]
    for_each: "\${steps.text.output}"
    run: ["echo", "\${item}"]
`);
		expect(result.status).toBe("failed");
		expect(result.steps.find(step => step.id === "fan")?.error).toMatch(/fan-out needs a list/);
	});

	it("reports an unknown template reference as a step failure, not a crash", async () => {
		const result = await run(`
name: badref
steps:
  - id: oops
    run: ["echo", "\${args.nope}"]
`);
		expect(result.status).toBe("failed");
		expect(result.steps[0]?.error).toMatch(/args\.nope/);
	});

	it("records a shell step whose spawn never starts as a failed attempt, honoring retries", async () => {
		// A missing executable makes `Bun.spawn` throw rather than hand back a
		// child, which must not bypass the retry / on_failure path.
		const result = await run(`
name: ghost
steps:
  - id: missing
    run: ["./omp-workload-no-such-binary"]
    retries: 1
  - id: after
    needs: [missing]
    run: ["echo", "unreachable"]
`);
		expect(result.status).toBe("failed");
		const missing = result.steps.find(step => step.id === "missing");
		expect(missing?.status).toBe("failed");
		expect(missing?.attempts).toBe(2);
		expect(missing?.error).toMatch(/spawn failed:.*omp-workload-no-such-binary/);
		expect(result.steps.find(step => step.id === "after")?.status).toBe("skipped");
	});

	it("terminates a running shell step when the run is aborted, without retrying it", async () => {
		const spec = parseWorkloadSpec(
			`
name: cancel
steps:
  - id: slow
    run: ["sleep", "30"]
    retries: 2
`,
			"/tmp/test.yml",
		);
		const controller = new AbortController();
		const started = Date.now();
		const pending = runWorkload(spec, resolveWorkloadArgs(spec, []), {
			cwd: await tempCwd(),
			signal: controller.signal,
		});
		setTimeout(() => controller.abort(), 100);
		const result = await pending;
		expect(Date.now() - started).toBeLessThan(10_000);
		expect(result.status).toBe("failed");
		const slow = result.steps.find(step => step.id === "slow");
		expect(slow?.attempts).toBe(1);
		expect(slow?.error).toBe("aborted");
	});

	it("fails a prompt step whose subagent reports an error with exit code 0", async () => {
		// `runStructuredSubagent` attaches capture/merge failures to
		// `result.error` while the subagent itself exited 0; that is a failed
		// step, not a silent success.
		const { spawns } = await stubSpawnEnvironment(() =>
			subagentResult({ error: "isolated changes could not be captured" }),
		);
		const result = await run(`
name: capture
steps:
  - id: ask
    prompt: "do work"
    retries: 1
  - id: gate
    needs: [ask]
    run: ["echo", "unreachable"]
`);
		expect(result.status).toBe("failed");
		const ask = result.steps.find(step => step.id === "ask");
		expect(ask?.status).toBe("failed");
		expect(ask?.error).toBe("isolated changes could not be captured");
		// Retried once, so the error went through the same policy path a
		// non-zero exit does.
		expect(ask?.attempts).toBe(2);
		expect(spawns()).toBe(2);
		expect(result.steps.find(step => step.id === "gate")?.status).toBe("skipped");
	});

	it("spawns with the configured role's routing pin, settings-scoped auth and shared LSP", async () => {
		const sessions: { selector?: string; sharedLsp: boolean }[] = [];
		const { discoverAuth, settings } = await stubSpawnEnvironment(
			request => {
				sessions.push({ selector: request.session.getActiveModelString?.(), sharedLsp: isSharedLspEnabled() });
				return subagentResult();
			},
			{ modelRoles: { default: "openrouter/z-ai/workload-test-model@cerebras:high" }, "lsp.shared": true },
		);
		const result = await run(`name: boot\nsteps:\n  - id: ask\n    prompt: "do work"\n`);
		expect(result.status).toBe("ok");
		expect(sessions).toEqual([{ selector: "openrouter/z-ai/workload-test-model@cerebras", sharedLsp: true }]);
		expect(discoverAuth.mock.calls[0]?.[1]?.settings).toBe(settings);
		// The run's hold must not outlive it.
		expect(isSharedLspEnabled()).toBe(false);
	});

	it("refuses to run on an arbitrary model when the configured role matches nothing", async () => {
		const { spawns } = await stubSpawnEnvironment(() => subagentResult(), {
			modelRoles: { default: "no-such-model-anywhere" },
		});
		await expect(run(`name: nomodel\nsteps:\n  - id: ask\n    prompt: "do work"\n`)).rejects.toThrow(/No model/);
		expect(spawns()).toBe(0);
	});

	it("runs when only the tiny and memory roles are set, to models that are not chat models", async () => {
		const selectors: (string | undefined)[] = [];
		await stubSpawnEnvironment(
			request => {
				selectors.push(request.session.getActiveModelString?.());
				return subagentResult();
			},
			{ modelRoles: { tiny: "local/lfm2.5-230m", memory: "local/lfm2-1.2b" } },
			[testModel("openai", "gpt-5.4")],
		);
		const result = await run(`name: local-roles\nsteps:\n  - id: ask\n    prompt: "do work"\n`);
		expect(result.status).toBe("ok");
		expect(selectors).toEqual(["openai/gpt-5.4"]);
	});

	it("inherits a model only from the enabledModels allow-list", async () => {
		const models = [testModel("anthropic", "claude-sonnet-4-5"), testModel("openai", "gpt-5.4")];
		const yaml = `name: scoped\nsteps:\n  - id: ask\n    prompt: "do work"\n`;
		const selectors: (string | undefined)[] = [];
		const record = (request: StructuredSubagentRequest) => {
			selectors.push(request.session.getActiveModelString?.());
			return subagentResult();
		};
		await stubSpawnEnvironment(record, {}, models);
		await run(yaml);
		await stubSpawnEnvironment(record, { enabledModels: ["openai/gpt-5.4"] }, models);
		await run(yaml);
		// The first run shows that the allow-list, not the default pick, chose the second model.
		expect(selectors).toEqual(["anthropic/claude-sonnet-4-5", "openai/gpt-5.4"]);
	});

	it.each<[string, Record<string, unknown>]>([
		["the allow-list matches nothing", { enabledModels: ["openai/no-such-model"] }],
		[
			"the configured role is outside the allow-list",
			{ enabledModels: ["openai/gpt-5.4"], modelRoles: { default: "anthropic/claude-sonnet-4-5" } },
		],
	])("refuses to run when %s", async (_case, overrides) => {
		const { spawns } = await stubSpawnEnvironment(() => subagentResult(), overrides, [
			testModel("anthropic", "claude-sonnet-4-5"),
			testModel("openai", "gpt-5.4"),
		]);
		await expect(run(`name: excluded\nsteps:\n  - id: ask\n    prompt: "do work"\n`)).rejects.toThrow(/No model/);
		expect(spawns()).toBe(0);
	});

	it("uses the configured role's thinking level only for an agent that inherits the model and sets no level", async () => {
		const { spy, authStorage } = await stubSpawnEnvironment(
			() => subagentResult(),
			{ modelRoles: { default: "openai/gpt-5.4:high" } },
			[testModel("openai", "gpt-5.4"), testModel("openai", "gpt-5.4-mini")],
		);
		authStorage.keys.setRuntime("openai", "test-key");
		// Drive the real spawn path up to the child's session, where its level is final.
		spy.mockRestore();
		const children: Record<string, string> = {};
		vi.spyOn(sdk, "createAgentSession").mockImplementation(async (options = {}) => {
			children[options.agentDisplayName ?? "?"] = `${options.model?.id}:${options.thinkingLevel}`;
			throw new Error("child captured");
		});
		const cwd = await tempCwd();
		const agent = (name: string, frontmatter = "") =>
			Bun.write(
				path.join(cwd, ".omp", "agents", `${name}.md`),
				`---\nname: ${name}\ndescription: Test agent\n${frontmatter}---\nCheck.\n`,
			);
		await Promise.all([
			agent("leveled", "thinking-level: low\n"),
			agent("plain"),
			agent("own-model", "model: openai/gpt-5.4-mini\n"),
		]);
		await run(
			`
name: levels
defaults: { on_failure: continue }
steps:
  - { id: a, agent: leveled, prompt: "do work" }
  - { id: b, agent: task, prompt: "do work" }
  - { id: c, agent: plain, prompt: "do work" }
  - { id: d, agent: own-model, prompt: "do work" }
`,
			{ cwd },
		);
		expect(children).toEqual({
			leveled: "gpt-5.4:low",
			task: "gpt-5.4:auto",
			plain: "gpt-5.4:high",
			"own-model": "gpt-5.4-mini:undefined",
		});
	});

	it("gives every spawn in a wave its own index, however wide a fan-out is", async () => {
		const indexes: (number | undefined)[] = [];
		await stubSpawnEnvironment(request => {
			indexes.push(request.index);
			return subagentResult();
		});
		const items = JSON.stringify(Array.from({ length: 1025 }, (_, index) => index));
		const result = await run(`
name: wide
steps:
  - id: list
    run: ["echo", "${items}"]
  - id: fan
    needs: [list]
    for_each: "\${steps.list.output}"
    prompt: "check \${item}"
  - id: sibling
    needs: [list]
    prompt: "do work"
`);
		expect(result.status).toBe("ok");
		expect(indexes).toHaveLength(1026);
		expect(new Set(indexes).size).toBe(1026);
	});
});
