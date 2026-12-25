/**
 * A transcript must record the security settings its prompt was rendered under, not older or newer
 * ones, also when a `/tan` clone or a cold-revived agent copied that prompt: otherwise a resume
 * under the new settings takes the copied prompt for a current one and keeps its outdated guidance
 * for as long as the provider holds it cached.
 */
import { afterEach, expect, it, vi } from "bun:test";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { offBackend } from "@oh-my-pi/pi-coding-agent/memory-backend/off-backend";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import * as sdk from "@oh-my-pi/pi-coding-agent/sdk";
import { cfgSecretsEnabled } from "@oh-my-pi/pi-coding-agent/secrets/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as settingsStream from "@oh-my-pi/pi-coding-agent/session/settings-stream-fn";
import { createPersistedSubagentReviverFactory } from "@oh-my-pi/pi-coding-agent/task/persisted-revive";
import { LeanSessionKit } from "../helpers/sdk-lean-session";
import { runTanJob } from "../helpers/Ucodingagen10";

/** The Hide Secrets rule the system prompt renders (`system-prompt.md`). */
const SECRETS_RULE = "Secrets: pass `$$SEC<N>$$`";

const model = getBundledModel("anthropic", "claude-sonnet-4-5");

afterEach(() => {
	vi.restoreAllMocks();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

const BASE_SETTINGS = {
	"marketplace.autoUpdate": "off",
	"compaction.enabled": false,
	"task.enableLsp": false,
	// A clone's open assignment item would add reminder turns.
	"todo.enabled": false,
};

/** Answers every request with a scripted reply and records what its system prompt and tools carried. */
function recordRequests() {
	/** Whether each request's system prompt carried the Hide Secrets rule, in order. */
	const requests: boolean[] = [];
	/** The tools each request declared, in order. */
	const requestTools: Array<Array<{ name: string; description: string; parameters: unknown }>> = [];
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
				requestTools.push(
					(context.tools ?? []).map(({ name, description, parameters }) => ({ name, description, parameters })),
				);
				return mock.stream(streamModel, context, options);
			},
			slow,
		),
	);
	return { requests, requestTools, hooks };
}

/** Resumes `file` as a session of its own under `secrets`; whether its request carried the Hide Secrets rule. */
async function resumedRequestHasRule(
	kit: LeanSessionKit,
	requests: boolean[],
	file: string,
	secrets: "auto" | "off" = "off",
): Promise<boolean> {
	const resumed = await kit.start({
		model,
		settings: Settings.isolated({ ...BASE_SETTINGS, "secrets.enabled": secrets }),
		sessionManager: await SessionManager.open(file),
	});
	await resumed.prompt("Go on.");
	return requests.at(-1)!;
}

/** A parent that sent its first request with Hide Secrets on, and the means to fork it. */
async function startParent(kit: LeanSessionKit) {
	const { requests, requestTools, hooks } = recordRequests();
	const settings = Settings.isolated(BASE_SETTINGS);
	const parent = await kit.start({
		model,
		settings,
		hasUI: true,
		// The interactive TUI's `wait` wording differs from a subagent's.
		tuiTranscript: true,
		sessionManager: SessionManager.create(kit.dir.path(), kit.dir.join("parent")),
	});
	await parent.prompt("Start.");
	expect(requests).toEqual([true]);

	// Naming the clone asks a small model, which would take a scripted reply.
	vi.spyOn(parent, "generateTitle").mockResolvedValue(null);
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
		await runTanJob(parent, "Check the deploy host");
		const file = clones.at(-1)?.sessionManager.getSessionFile();
		if (!file) throw new Error("The clone has no session file");
		return file;
	}

	return { parent, settings, requests, requestTools, hooks, clones, runTan };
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
	const { parent, settings, requests, runTan } = await startParent(kit);
	await turnSecretsOff(settings, parent);

	const file = await runTan();
	// The clone opens with the head its copied transcript was sent with.
	expect(requests).toEqual([true, true]);

	expect(await resumedRequestHasRule(kit, requests, file)).toBe(false);
}, 30_000);

it("folds a resumed tan when a security setting changed while the tan ran", async () => {
	await using kit = new LeanSessionKit("pi-tan-security-", { keys: ["anthropic"] });
	const { settings, requests, hooks, clones, runTan } = await startParent(kit);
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

	expect(await resumedRequestHasRule(kit, requests, file)).toBe(false);
}, 30_000);

it("replays a warm tan's prompt and tools on a cold revive after a security change, but folds its resume", async () => {
	await using kit = new LeanSessionKit("pi-tan-security-", { keys: ["anthropic"] });
	const { parent, settings, requests, requestTools, clones, runTan } = await startParent(kit);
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
	// The revived session's own tool wording would miss the tan's cached prefix.
	expect(requestTools[2]).toEqual(requestTools[1]!);
	await revived.dispose();

	expect(await resumedRequestHasRule(kit, requests, file)).toBe(false);
}, 30_000);

it("folds a resumed session whose security setting changed before its first prompt read it", async () => {
	await using kit = new LeanSessionKit("pi-security-head-", { keys: ["anthropic"] });
	const { requests } = recordRequests();
	const settings = Settings.isolated(BASE_SETTINGS);
	// The renderer awaits the memory backend before it reads the security settings.
	vi.spyOn(offBackend, "buildDeveloperInstructions").mockImplementationOnce(async () => {
		cfgSecretsEnabled.set(settings, "off");
		return undefined;
	});
	const live = await kit.start({
		model,
		settings,
		sessionManager: SessionManager.create(kit.dir.path(), kit.dir.join("live")),
	});
	await live.prompt("Start.");
	expect(requests).toEqual([false]);
	const file = live.sessionManager.getSessionFile();
	if (!file) throw new Error("The session has no file");
	await live.dispose();

	expect(await resumedRequestHasRule(kit, requests, file, "auto")).toBe(true);
}, 30_000);
