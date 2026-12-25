/**
 * A `/tan` clone and a cold-revived agent send a prompt copied from an earlier render. Their
 * transcripts must record the security settings of that render, not newer ones: otherwise a resume
 * under the new settings takes the copied prompt for a current one and keeps its outdated guidance
 * for as long as the provider holds it cached.
 */
import { afterEach, expect, it, vi } from "bun:test";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { TanCommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/tan-command-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import * as sdk from "@oh-my-pi/pi-coding-agent/sdk";
import { cfgSecretsEnabled } from "@oh-my-pi/pi-coding-agent/secrets/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as settingsStream from "@oh-my-pi/pi-coding-agent/session/settings-stream-fn";
import { createPersistedSubagentReviverFactory } from "@oh-my-pi/pi-coding-agent/task/persisted-revive";
import { LeanSessionKit } from "../helpers/sdk-lean-session";

/** The Hide Secrets rule the system prompt renders (`system-prompt.md`). */
const SECRETS_RULE = "Secrets: pass `$$SEC<N>$$`";

const model = getBundledModel("anthropic", "claude-sonnet-4-5");

afterEach(() => {
	vi.restoreAllMocks();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

/** A parent that sent its first request with Hide Secrets on, and the means to fork and resume it. */
async function startParent(kit: LeanSessionKit) {
	/** Whether each request's system prompt carried the Hide Secrets rule, in order. */
	const requests: boolean[] = [];
	/** Runs while a request awaits its reply, and may replace that reply. */
	const hooks: { onRequest?: () => Promise<MockResponse | undefined> } = {};
	// Replies report cache writes, so the model's prompt cache is warm after each of them.
	const usage = { input: 10, cacheWrite: 100 };
	const mock = createMockModel({
		id: model.id,
		provider: model.provider,
		handler: async () => ({ content: ["Done."], ...(await hooks.onRequest?.()), usage }),
	});
	const realStreamFactory = settingsStream.createSettingsAwareStreamFn;
	vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Network is disabled in this test"));
	vi.spyOn(settingsStream, "createSettingsAwareStreamFn").mockImplementation((settings, _base, slow) =>
		realStreamFactory(
			settings,
			(streamModel, context, options) => {
				requests.push((context.systemPrompt ?? []).join("\n").includes(SECRETS_RULE));
				return mock.stream(streamModel, context, options);
			},
			slow,
		),
	);
	const base = {
		"marketplace.autoUpdate": "off",
		"compaction.enabled": false,
		"task.enableLsp": false,
		// A clone's open assignment item would add reminder turns.
		"todo.enabled": false,
	};
	const settings = Settings.isolated(base);
	const parent = await kit.start({
		model,
		settings,
		hasUI: true,
		sessionManager: SessionManager.create(kit.dir.path(), kit.dir.join("parent")),
	});
	await parent.prompt("Start.");
	expect(requests).toEqual([true]);

	const clones: AgentSession[] = [];
	const realCreate = sdk.createAgentSession;
	vi.spyOn(sdk, "createAgentSession").mockImplementation(async options => {
		const created = await realCreate(options);
		clones.push(created.session);
		kit.sessions.push(created.session);
		return created;
	});

	/** Runs `/tan` to its end and returns the clone's session file. */
	async function runTan(): Promise<string> {
		const manager = parent.asyncJobManager;
		if (!manager) throw new Error("Missing async job manager");
		let runJob: (() => Promise<unknown>) | undefined;
		vi.spyOn(manager, "register").mockImplementation((_type, _label, run) => {
			runJob = () =>
				run({
					jobId: "tan-test",
					signal: new AbortController().signal,
					reportProgress: async () => {},
					markRunning: () => {},
				});
			return "tan-test";
		});
		const context = {
			session: parent,
			sessionManager: parent.sessionManager,
			settings,
			showError: (message: string) => {
				throw new Error(message);
			},
			showWarning: () => {},
			showStatus: () => {},
			dispatchTangent: () => ({ start: () => {}, [Symbol.dispose]: () => {} }),
		} as unknown as InteractiveModeContext;
		// Naming the clone asks a small model, which would take a scripted reply.
		vi.spyOn(parent, "generateTitle").mockResolvedValue(null);
		await new TanCommandController(context).start("Check the deploy host");
		if (!runJob) throw new Error("Tan did not register its job");
		await runJob();
		const file = clones.at(-1)?.sessionManager.getSessionFile();
		if (!file) throw new Error("The clone has no session file");
		return file;
	}

	/** Resumes `file` as a session of its own with Hide Secrets off; whether its request carried the rule. */
	async function resumedRequestHasRule(file: string): Promise<boolean> {
		const resumed = await kit.start({
			model,
			settings: Settings.isolated({ ...base, "secrets.enabled": "off" }),
			sessionManager: await SessionManager.open(file),
		});
		await resumed.prompt("Go on.");
		return requests.at(-1)!;
	}

	return { parent, settings, requests, hooks, clones, runTan, resumedRequestHasRule };
}

/** Turns Hide Secrets off and waits for the head fold `session`'s settings listener makes for it. */
async function turnSecretsOff(settings: Settings, session: AgentSession): Promise<void> {
	const folded = Promise.withResolvers<void>();
	const forceHeadFold = session.forceHeadFold.bind(session);
	const spy = vi.spyOn(session, "forceHeadFold").mockImplementation(async () => {
		const fold = forceHeadFold();
		folded.resolve(fold);
		await fold;
	});
	cfgSecretsEnabled.set(settings, "off");
	await folded.promise;
	spy.mockRestore();
}

it("folds a resumed tan that was forked after a security change its parent had not sent yet", async () => {
	await using kit = new LeanSessionKit("pi-tan-security-", { keys: ["anthropic"] });
	const { parent, settings, requests, runTan, resumedRequestHasRule } = await startParent(kit);
	await turnSecretsOff(settings, parent);

	const file = await runTan();
	// The clone opens with the head its copied transcript was sent with.
	expect(requests).toEqual([true, true]);

	expect(await resumedRequestHasRule(file)).toBe(false);
}, 30_000);

it("folds a resumed tan when a security setting changed while the tan ran", async () => {
	await using kit = new LeanSessionKit("pi-tan-security-", { keys: ["anthropic"] });
	const { settings, requests, hooks, clones, runTan, resumedRequestHasRule } = await startParent(kit);
	hooks.onRequest = async () => {
		hooks.onRequest = undefined;
		await turnSecretsOff(settings, clones[0]!);
		return {
			content: [{ type: "toolCall", id: "call_read", name: "read", arguments: { path: "missing.txt" } }],
			stopReason: "toolUse",
		};
	};

	const file = await runTan();
	expect(requests).toEqual([true, true, true]);

	expect(await resumedRequestHasRule(file)).toBe(false);
}, 30_000);

it("folds a resumed agent whose cold revive replayed its prompt after a security change", async () => {
	await using kit = new LeanSessionKit("pi-tan-security-", { keys: ["anthropic"] });
	const { parent, settings, requests, clones, runTan, resumedRequestHasRule } = await startParent(kit);
	const file = await runTan();
	await turnSecretsOff(settings, parent);

	const ref = AgentRegistry.global()
		.list()
		.find(candidate => candidate.sessionFile === file);
	if (!ref) throw new Error("The finished tan is not registered");
	const reviver = await createPersistedSubagentReviverFactory({
		session: parent,
		authStorage: kit.authStorage,
		modelRegistry: kit.modelRegistry,
		settings,
		enableLsp: false,
	})(ref);
	if (typeof reviver !== "function") throw new Error("Expected a persisted reviver");
	await reviver(ref);
	const revived = clones.at(-1)!;
	await revived.prompt("Anything else?");
	expect(requests).toEqual([true, true, true]);
	await revived.dispose();

	expect(await resumedRequestHasRule(file)).toBe(false);
}, 30_000);
