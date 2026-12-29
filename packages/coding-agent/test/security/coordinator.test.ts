import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Model } from "@oh-my-pi/pi-ai";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { type AuthCredentialStore, AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import {
	createMockModel,
	type MockHandler,
	type MockResponseSource,
	registerMockApi,
} from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { $ } from "bun";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { createAgentHubRuntime } from "../../src/modes/agent-hub-runtime";
import { AgentRegistry } from "../../src/registry/agent-registry";
import {
	createNativeSecurityProvenance,
	DEFAULT_SECURITY_GIT_ADAPTER,
	SecurityCoordinator,
	type SecurityCoordinatorDependencies,
	type SecurityCoordinatorHost,
	type SecurityGitAdapter,
	type SecurityScanBundle,
	type SecurityScanSession,
	SecurityStore,
	type SecurityTargetRequest,
} from "../../src/security";
import { SessionManager } from "../../src/session/session-manager";

const MOCK_SOURCE_ID = "security-coordinator-test";
let temporaryRoot = "";
let registryRoot = "";
let repositoryRoot = "";
let stateRoot = "";
let credentialStore: AuthCredentialStore | null = null;
let authStorage: AuthStorage;
let settings: Settings;
let modelRegistry: ModelRegistry;
let credentialId = 0;

const gitAdapter: SecurityGitAdapter = {
	root: async () => repositoryRoot,
	headSha: async () => "a".repeat(40),
	resolveRef: async (_cwd, refName) => (refName === "base" ? "b".repeat(40) : "c".repeat(40)),
	diffTree: async () => "fixture-diff",
	status: async () => "",
	files: async () => ["src/app.ts"],
	untracked: async () => [],
};

// Credentials and the bundled-model view are immutable fixtures. Keep their SQLite
// store and registry for the suite; repository/store state remains fresh per test.
beforeAll(async () => {
	registryRoot = await fs.mkdtemp(path.join(os.tmpdir(), "omp-security-coordinator-auth-"));
	credentialStore = await SqliteAuthCredentialStore.open(path.join(registryRoot, "agent.db"));
	authStorage = new AuthStorage(credentialStore);
	await authStorage.credentials.set("openai-codex", {
		type: "oauth",
		access: "fixture-access-token",
		refresh: "fixture-refresh-token",
		expires: Date.now() + 60 * 60_000,
		accountId: "workspace-fixture",
		email: "security@example.invalid",
		orgId: "workspace-fixture",
		orgName: "pro",
	});
	const account = authStorage.oauth.accounts("openai-codex")[0];
	if (!account) throw new Error("expected fixture OAuth account");
	credentialId = account.credentialId;
	modelRegistry = new ModelRegistry(authStorage, path.join(registryRoot, "models.yml"));
});

beforeEach(async () => {
	temporaryRoot = await fs.mkdtemp(path.join(os.tmpdir(), "omp-security-coordinator-"));
	repositoryRoot = path.join(temporaryRoot, "repo");
	stateRoot = path.join(temporaryRoot, "state");
	await fs.mkdir(path.join(repositoryRoot, "src"), { recursive: true });
	await Bun.write(path.join(repositoryRoot, "src", "app.ts"), "export const app = true;\n");
	settings = Settings.isolated({ "security.enabled": true, "compaction.enabled": false });
	registerMockApi(MOCK_SOURCE_ID);
});

afterEach(async () => {
	vi.restoreAllMocks();
	unregisterCustomApis(MOCK_SOURCE_ID);
	settings.cancelPendingSaves();
	await fs.rm(temporaryRoot, { recursive: true, force: true });
});

afterAll(async () => {
	credentialStore?.close();
	credentialStore = null;
	await fs.rm(registryRoot, { recursive: true, force: true });
});

function storeFactory(): Promise<SecurityStore> {
	return SecurityStore.open(repositoryRoot, { stateRoot });
}

const FIXTURE_PUBLICATION = {
	findings: [
		{
			rule_id: "fixture.command-injection",
			title: "Untrusted command reaches a shell",
			summary: "A fixture value is interpolated into a shell command.",
			severity: "high",
			confidence: "high",
			category: "command-injection",
			locations: [{ path: "src/app.ts", start_line: 1, role: "sink" }],
			evidence: [{ label: "shell sink", explanation: "Fixture evidence" }],
			remediation: "Use an argument-vector API.",
			validation: "validated",
		},
	],
	coverage: { completeness: "complete" },
	report: "# Fixture security report\n\nOne validated finding.\n",
};

/** A coordinator for the fixture repository whose active model is `activeModel`. */
function coordinator(
	activeModel: Model,
	deps: SecurityCoordinatorDependencies = {},
	host: Partial<SecurityCoordinatorHost> = {},
) {
	return new SecurityCoordinator(
		{ cwd: repositoryRoot, settings, authStorage, modelRegistry, activeModel, rootSessionId: undefined, ...host },
		{ openStore: storeFactory, gitAdapter, ...deps },
	);
}

/** A review session whose `prompt` is `prompt` and whose other lifecycle calls do nothing. */
function fakeSession(
	prompt: (text: string) => Promise<boolean>,
	abort: () => Promise<void> = async () => {},
): SecurityScanSession {
	return {
		prompt,
		waitForIdle: async () => undefined,
		waitForRunEnd: async () => undefined,
		abort,
		dispose: async () => undefined,
	};
}

const mockModel = (responses?: MockResponseSource, handler?: MockHandler) =>
	createMockModel({ id: "security-mock", provider: "openai-codex", responses, handler });

/** Preflights, starts, and waits for one scan on `mock`'s model. */
async function runScan(subject: SecurityCoordinator, mock: { model: Model }, target?: SecurityTargetRequest) {
	const plan = await subject.preflight({ credentialId, model: mock.model, target });
	const started = await subject.start({ planId: plan.id });
	return { started, terminal: await subject.wait(started.operationId) };
}

const MAIN = { sessionId: "parent-session", rootSessionId: "parent-session", agentId: "Main" };
const publishCall = { type: "toolCall", name: "security_publish", arguments: FIXTURE_PUBLICATION } as const;

describe("native security coordinator", () => {
	test("preflight accepts provider-owned Bedrock auth without an OAuth row", async () => {
		const bedrockModel = getBundledModel("amazon-bedrock", "us.anthropic.claude-opus-4-8");
		if (!bedrockModel) throw new Error("Expected bundled Bedrock model");
		const plan = await coordinator(bedrockModel).preflight();
		expect(plan.account).toEqual({ provider: "amazon-bedrock", api: "bedrock-converse-stream" });
	});

	test("scripted mock model publishes a canonical completed scan and restartable session", async () => {
		const mock = mockModel([{ content: [publishCall] }, { content: ["Security publication completed."] }]);
		const { terminal } = await runScan(coordinator(mock.model, {}, MAIN), mock);
		expect(terminal).toMatchObject({ phase: "completed", findingCount: 1 });
		const bundle = await (await storeFactory()).getBundle(terminal.scanId);
		expect(bundle?.scan.status).toBe("completed");
		expect(bundle?.findings).toHaveLength(1);
		if (!terminal.sessionFile) throw new Error("expected persisted security session");
		const reopened = await SessionManager.open(terminal.sessionFile, undefined, undefined, {
			initialCwd: repositoryRoot,
		});
		expect(reopened.getSessionId()).toBeTruthy();
	});

	test("keeps background reviewers in the caller's main Agent Hub and waits for their results", async () => {
		const caller = {
			sessionId: "nested-session",
			rootSessionId: MAIN.sessionId,
			agentId: "NestedCaller",
			ownerAgentId: "NestedOwner",
		};
		const registry = AgentRegistry.global();
		const { inSession } = createAgentHubRuntime({
			registry,
			sessionFile: path.join(temporaryRoot, "parent.jsonl"),
			sessionId: MAIN.sessionId,
		});
		let visibleScanKinds: string[] = [];
		let scanOwner: string | undefined;
		const unsubscribe = registry.onChange(event => {
			if (event.type !== "registered" || event.ref.kind !== "sub" || !event.ref.parentId) return;
			const scan = registry.get(event.ref.parentId);
			if (scan?.kind !== "main" || scan.parentId !== caller.agentId) return;
			scanOwner = scan.parentOwnerId;
			visibleScanKinds = [scan, event.ref].filter(ref => inSession?.(ref)).map(ref => ref.kind);
		});
		// The coordinator delegates, ends its turn while the worker runs as a background job, and publishes only once
		// the worker's result is delivered back.
		const mock = mockModel([], context => {
			if (context.tools?.some(tool => tool.name === "yield")) {
				const data = { coverage_summary: "Reviewed src/app.ts" };
				return {
					delayMs: 200,
					content: [{ type: "toolCall", name: "yield", arguments: { type: "result", data } }],
				};
			}
			const toolResults = context.messages.filter(message => message.role === "toolResult");
			if (toolResults.some(message => message.toolName === "security_publish")) {
				return { content: ["Security publication completed."] };
			}
			if (!toolResults.some(message => message.toolName === "task")) {
				const tasks = [{ task: "Review src/app.ts", solutionSpace: "open" }];
				const args = { context: "Review the fixture repository.", tasks };
				return { content: [{ type: "toolCall", name: "task", arguments: args }] };
			}
			if (context.messages.at(-1)?.role === "toolResult") {
				return { content: ["Waiting for the security-reviewer result."] };
			}
			return { content: [publishCall] };
		});
		try {
			const { terminal } = await runScan(coordinator(mock.model, {}, caller), mock);
			expect(terminal).toMatchObject({ phase: "completed", findingCount: 1 });
			expect(visibleScanKinds).toEqual(["main", "sub"]);
			expect(scanOwner).toBe(caller.ownerAgentId);
		} finally {
			unsubscribe();
		}
	});

	test("records a terminal failure when initial scan persistence fails", async () => {
		const mock = mockModel();
		const store = await storeFactory();
		const subject = coordinator(mock.model, {
			openStore: async () => store,
			createSession: async () => {
				throw new Error("session must not launch when persistence fails");
			},
		});
		const plan = await subject.preflight({ credentialId, model: mock.model });
		vi.spyOn(store, "putBundle").mockRejectedValue(new Error("security store unavailable"));
		const started = await subject.start({ planId: plan.id });
		await expect(subject.wait(started.operationId)).rejects.toThrow("security store unavailable");
		expect(await subject.status(started.operationId)).toMatchObject({
			phase: "failed",
			error: "security store unavailable",
		});
	});

	test("cancellation before session launch has no inference side effects", async () => {
		let sessionCreations = 0;
		const mock = mockModel();
		const subject = coordinator(
			mock.model,
			{
				createSession: async () => {
					sessionCreations++;
					throw new Error("session must not launch after cancellation");
				},
			},
			{ sessionId: "parent-session" },
		);
		const plan = await subject.preflight({ credentialId, model: mock.model });
		const started = await subject.start({ planId: plan.id });
		expect(await subject.cancel(started.operationId)).toBeTrue();
		const terminal = await subject.wait(started.operationId);
		expect(terminal.phase).toBe("cancelled");
		expect(sessionCreations).toBe(0);
		expect(mock.calls).toHaveLength(0);
		expect((await (await storeFactory()).getBundle(terminal.scanId))?.scan.status).toBe("cancelled");
	});

	test("mid-review cancellation aborts the session and retains an honest partial record", async () => {
		const promptStarted = Promise.withResolvers<void>();
		const promptFinished = Promise.withResolvers<void>();
		let abortCalls = 0;
		const mock = mockModel();
		const subject = coordinator(
			mock.model,
			{
				createSession: async () =>
					fakeSession(
						async () => {
							promptStarted.resolve();
							await promptFinished.promise;
							throw new Error("review interrupted");
						},
						async () => {
							abortCalls++;
							promptFinished.resolve();
						},
					),
			},
			{ sessionId: "parent-session" },
		);
		const plan = await subject.preflight({ credentialId, model: mock.model });
		const started = await subject.start({ planId: plan.id });
		await promptStarted.promise;
		expect(await subject.cancel(started.operationId)).toBeTrue();
		const terminal = await subject.wait(started.operationId);
		expect(terminal.phase).toBe("cancelled");
		expect(abortCalls).toBe(1);
		const bundle = await (await storeFactory()).getBundle(terminal.scanId);
		expect(bundle?.scan.status).toBe("cancelled");
		expect(bundle?.findings).toEqual([]);
	});

	test("ref-diff execution checks out the immutable head and supplies the exact diff", async () => {
		const git = (...args: string[]) => $`git ${args}`.cwd(repositoryRoot).quiet();
		const commit = async (message: string) => {
			await git("add", "src/app.ts");
			await git("commit", "-m", message);
			return (await $`git rev-parse HEAD`.cwd(repositoryRoot).text()).trim();
		};
		await git("init", "--initial-branch=main");
		await git("config", "user.name", "Fixture");
		await git("config", "user.email", "fixture@example.invalid");
		// The checked-out head is compared byte-for-byte; Git for Windows' system `core.autocrlf=true` would
		// check it out as CRLF.
		await git("config", "core.autocrlf", "false");
		const baseRevision = await commit("base");
		await Bun.write(path.join(repositoryRoot, "src", "app.ts"), "export const app = 'head';\n");
		const headRevision = await commit("head");
		const mock = mockModel();
		let executionRoot = "";
		let request = "";
		let reviewedContent = "";
		const subject = coordinator(mock.model, {
			gitAdapter: DEFAULT_SECURITY_GIT_ADAPTER,
			createSession: async input => {
				executionRoot = input.executionRoot;
				return fakeSession(async text => {
					request = text;
					reviewedContent = await Bun.file(path.join(input.executionRoot, "src", "app.ts")).text();
					return true;
				});
			},
		});
		const { terminal } = await runScan(subject, mock, { kind: "ref_diff", baseRevision, headRevision });
		expect(terminal.phase).toBe("partial");
		expect(executionRoot).not.toBe(repositoryRoot);
		expect(reviewedContent).toBe("export const app = 'head';\n");
		expect(request).toContain("Requested base-to-head diff");
		expect(request).toContain("+export const app = 'head';");
		await expect(fs.stat(executionRoot)).rejects.toThrow();
	});

	test("restart recovery reconciles an interrupted persisted operation", async () => {
		const mock = mockModel([]);
		const plan = await coordinator(mock.model, {}, MAIN).preflight({ credentialId, model: mock.model });
		const store = await storeFactory();
		const operationId = "secop_restart_fixture";
		const scanId = "secscan_restartfixture";
		const provenance = createNativeSecurityProvenance({
			createdAt: "2026-07-29T00:00:00.000Z",
			account: plan.account,
			planFingerprint: plan.fingerprint,
			workflowFingerprint: plan.workflowFingerprint,
			operationId,
		});
		const interrupted: SecurityScanBundle = {
			scan: {
				documentType: "omp-security.scan",
				schemaVersion: "1.0",
				id: scanId,
				projectKey: store.projectKey,
				status: "running",
				createdAt: plan.createdAt,
				startedAt: "2026-07-29T00:00:00.000Z",
				plan,
				target: plan.target,
				producer: provenance.producer,
				provenance,
				findingIds: [],
				coverage: {
					mode: "repository",
					completeness: "unknown",
					inventoryStrategy: "repository",
					includePaths: [],
					excludePaths: [],
					surfaces: [],
					explicitExclusions: [],
					deferred: [{ id: "scan-pending", reason: "Security review is still running" }],
				},
			},
			findings: [],
		};
		await store.putBundle(interrupted);
		const restarted = coordinator(mock.model);
		const error = "Security scan was interrupted by a process restart";
		expect(await restarted.status(operationId)).toMatchObject({ operationId, scanId, phase: "failed", error });
		expect((await store.getBundle(scanId))?.scan).toMatchObject({ status: "failed", error });
		expect((await restarted.listOperations()).map(operation => operation.operationId)).toContain(operationId);
	});
});
