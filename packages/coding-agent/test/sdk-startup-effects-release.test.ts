import { afterAll, afterEach, describe, expect, it } from "bun:test";
import { isProviderEnabled, resetCapabilityForTests } from "@oh-my-pi/pi-coding-agent/capability";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { cfgDisabledProviders } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { effectsSettings } from "@oh-my-pi/pi-coding-agent/config/registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { initializeWithSettings } from "@oh-my-pi/pi-coding-agent/discovery";
import { isSharedLspEnabled } from "@oh-my-pi/pi-coding-agent/lsp/client";
import { cfgLspShared } from "@oh-my-pi/pi-coding-agent/lsp/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createSubagentSettings } from "@oh-my-pi/pi-coding-agent/task/executor";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

// A top-level SDK session holds process-wide state on its settings until disposed: setting effects (theme, credential
// redaction fallback, request limits), the discovery provider toggles and the shared-LSP flag. Holds stack across
// concurrent sessions; none may outlive its session, a startup failure must not leave them bound to a discarded
// Settings instance, and subagent overlays and helper sessions must not take them over.
describe("createAgentSession process-state holds", () => {
	const kit = new LeanSessionKit("pi-sdk-process-state-");
	const releases: Array<() => void> = [];
	const topLevel = (values: Record<string, unknown> = {}) =>
		Settings.isolated({ "compaction.enabled": false, ...values });
	const startSubagent = (parent: Settings) =>
		kit.start({
			settings: createSubagentSettings(parent),
			parentTaskPrefix: "0-Sub",
			taskDepth: 1,
			agentId: "0-Sub",
		});
	/** A helper session (e.g. a security scan) on a clone of the host settings. */
	const startHelper = async (host: Settings, agentId?: string) =>
		kit.start({ settings: await host.cloneForCwd(kit.dir.path()), bindProcessState: false, agentId });

	afterEach(async () => {
		await kit.disposeSessions();
		for (const release of releases.splice(0).reverse()) release();
		resetCapabilityForTests();
	});
	afterAll(() => kit[Symbol.asyncDispose]());

	it("releases the effects and provider holds when startup fails", async () => {
		const previousEffects = effectsSettings();
		releases.push(initializeWithSettings(Settings.isolated({ disabledProviders: ["claude"] })));
		const otherAuth = createInMemoryAuthStorage();
		releases.push(() => otherAuth.close());
		await expect(kit.create({ modelRegistry: new ModelRegistry(otherAuth) })).rejects.toThrow(
			"must be the same instance",
		);
		expect(effectsSettings()).toBe(previousEffects);
		expect(isProviderEnabled("claude")).toBe(false);
	});

	it("keeps effects and provider toggles driven by the remaining session when the first of two is disposed", async () => {
		const previousEffects = effectsSettings();
		releases.push(initializeWithSettings(Settings.isolated()));
		const secondSettings = Settings.isolated({ disabledProviders: ["cursor"] });
		const first = await kit.start({ settings: Settings.isolated({ disabledProviders: ["claude"] }) });
		const second = await kit.start({ settings: secondSettings });

		await first.dispose();
		expect(effectsSettings()).toBe(secondSettings);
		expect(isProviderEnabled("claude")).toBe(true);
		expect(isProviderEnabled("cursor")).toBe(false);

		await second.dispose();
		expect(effectsSettings()).toBe(previousEffects);
		expect(isProviderEnabled("cursor")).toBe(true);
	});

	it("keeps following the parent's disabledProviders after a subagent session starts", async () => {
		const parent = topLevel();
		await kit.start({ settings: parent });
		await startSubagent(parent);
		cfgDisabledProviders.set(parent, ["claude"]);
		expect(isProviderEnabled("claude")).toBe(false);
		cfgDisabledProviders.set(parent, []);
		expect(isProviderEnabled("claude")).toBe(true);
	});

	it("keeps host edits reaching discovery during a helper session and after a top-level session ends", async () => {
		const host = topLevel();
		releases.push(initializeWithSettings(host));
		const helper = await startHelper(host);
		cfgDisabledProviders.set(host, ["claude"]);
		expect(isProviderEnabled("claude")).toBe(false);
		await helper.dispose();

		const session = await kit.start({ settings: topLevel() });
		expect(isProviderEnabled("claude")).toBe(true);
		await session.dispose();

		cfgDisabledProviders.set(host, ["cursor"]);
		expect(isProviderEnabled("claude")).toBe(true);
		expect(isProviderEnabled("cursor")).toBe(false);
	});

	it("a subagent or helper session does not turn shared LSP off for its parent", async () => {
		const parent = topLevel({ "lsp.shared": true });
		await kit.start({ settings: parent, enableLsp: true });
		expect(isSharedLspEnabled()).toBe(true);
		await startSubagent(parent);
		expect(isSharedLspEnabled()).toBe(true);
		await startHelper(parent);
		expect(isSharedLspEnabled()).toBe(true);

		// `Settings.isolated` values sit in the override layer, so flip that one.
		cfgLspShared.override(parent, false);
		// `listen` coalesces changes per microtask; let the queued one run.
		await Promise.resolve();
		expect(isSharedLspEnabled()).toBe(false);
	});

	// Without an id of its own, the helper is registered as "Main", like its host.
	it.each(["Scan", undefined])("a disposed helper session (id %p) releases only its own subagents", async agentId => {
		const settings = topLevel();
		const host = await kit.start({ settings });
		const registry = AgentRegistry.global();
		const spawn = (id: string, parentId: string, ownerKey: string) => {
			registry.register({
				id,
				displayName: id,
				kind: "sub",
				parentId,
				ownerKey,
				session: null,
				status: "parked",
			});
			AgentLifecycleManager.global().adopt(id, { idleTtlMs: 0 });
		};
		spawn("Worker", MAIN_AGENT_ID, host.instanceKey);
		const helper = await startHelper(settings, agentId);
		spawn("Reviewer", agentId ?? MAIN_AGENT_ID, helper.instanceKey);

		await helper.dispose();

		expect(["Worker", "Reviewer"].filter(id => registry.get(id))).toEqual(["Worker"]);
		expect(AgentLifecycleManager.global().has("Worker")).toBe(true);
	});

	it("a disposed top-level session hands shared LSP back to the previous holder", async () => {
		await kit.start({ settings: topLevel({ "lsp.shared": true }), enableLsp: true });
		const newer = await kit.start({ settings: topLevel({ "lsp.shared": false }), enableLsp: true });
		expect(isSharedLspEnabled()).toBe(false);
		await newer.dispose();
		expect(isSharedLspEnabled()).toBe(true);
		await kit.disposeSessions();
		// No holder left: later cold starts in this process spawn private servers.
		expect(isSharedLspEnabled()).toBe(false);
	});
});
