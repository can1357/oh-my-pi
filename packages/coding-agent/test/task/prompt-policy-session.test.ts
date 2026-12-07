import { afterEach, beforeEach, expect, it, spyOn, vi } from "bun:test";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import type { DelegationBias } from "@oh-my-pi/pi-catalog/compat/delegation";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { cfgModelRoles } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import * as memoryBackendModule from "@oh-my-pi/pi-coding-agent/memory-backend";
import type { MemoryBackend } from "@oh-my-pi/pi-coding-agent/memory-backend/types";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/sdk";
import * as systemPromptModule from "@oh-my-pi/pi-coding-agent/system-prompt";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils";
import { LeanSessionKit } from "../helpers/sdk-lean-session";

// Both catalog-`balanced`: the Delegation tier a gpt-4o session renders then follows the `smol` role alone.
const full = getBundledModel("openai", "gpt-4o");
const mini = getBundledModel("openai", "gpt-4o-mini");

let kit: LeanSessionKit;
const originalAgentDir = getAgentDir();
beforeEach(() => {
	kit = new LeanSessionKit("@pi-smol-delegation-", { keys: ["openai"] });
	// A user-level SYSTEM.md in the real agent dir would replace the bundled prompt under test.
	setAgentDir(kit.dir.join("global-agent"));
});
afterEach(async () => {
	vi.restoreAllMocks();
	setAgentDir(originalAgentDir);
	await kit[Symbol.asyncDispose]();
});

/**
 * Isolated settings where only the session's own role listener rebuilds the prompt on a role edit:
 * `find.enabled: auto` follows the judge role, and advisors rebuild on role edits.
 */
function isolated(overrides: Record<string, unknown> = {}): Settings {
	return Settings.isolated({
		"find.enabled": "off",
		"advisor.enabled": false,
		"compaction.enabled": false,
		...overrides,
	});
}

/** A gpt-4o session whose prompt renders the Delegation block. */
function start(settings: Settings): Promise<AgentSession> {
	return kit.start({ settings, model: full, toolNames: ["read", "task"] });
}

/** Delegation tier the session's system prompt renders. */
function renderedTier(session: AgentSession): DelegationBias {
	const prompt = session.systemPrompt.join("\n");
	const restrained = prompt.includes("Inline first.");
	if (restrained === prompt.includes("Unfamiliar subsystem?")) throw new Error("Expected one Delegation tier");
	return restrained ? "restrained" : "balanced";
}

/**
 * Resolves once the session has seen the next `modelRoles` change. Setting listeners fire in registration
 * order, one queued microtask each; this probe registers after the session's own listener, so when it
 * fires that listener has queued its prompt sync.
 */
function nextRoleChange(session: AgentSession): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	const stop = cfgModelRoles.listen(session.settings, () => {
		stop();
		resolve();
	});
	return promise;
}

/** Waits for every queued registry mutation, prompt syncs included: the queue runs in order. */
function settle(session: AgentSession): Promise<void> {
	return session.runToolRegistryMutation(async () => {});
}

/** Sets one role and waits for the prompt sync it triggers. */
async function setRole(session: AgentSession, role: string, value: string | undefined): Promise<void> {
	const seen = nextRoleChange(session);
	session.settings.setModelRole(role, value);
	await seen;
	await settle(session);
}

it("re-renders the Delegation block when smol starts or stops naming the active model", async () => {
	const session = await start(isolated({ modelRoles: { smol: "openai/gpt-4o" } }));
	expect(renderedTier(session)).toBe("restrained");
	await setRole(session, "smol", "openai/gpt-4o-mini");
	expect(renderedTier(session)).toBe("balanced");
	await setRole(session, "smol", "openai/gpt-4o");
	expect(renderedTier(session)).toBe("restrained");
	// Unset, smol may fall back to a cheaper model: the catalog tier stands.
	await setRole(session, "smol", undefined);
	expect(renderedTier(session)).toBe("balanced");
});

it("keeps a retry fallback's prompt byte-identical across a role edit that leaves its tier alone", async () => {
	const settings = isolated({
		"retry.baseDelayMs": 5,
		"retry.fallbackChains": { default: ["openai/gpt-4o-mini"] },
		// Same edit mode on both models, so the hop's edit-mode re-sync does not rebuild the prompt.
		"edit.modelVariants": { [full.id]: "replace", [mini.id]: "replace" },
	});
	settings.setModelRole("default", "openai/gpt-4o");
	const session = await start(settings);
	const mock = createMockModel();
	session.agent.streamFn = (model, context, options) => {
		mock.push(
			model.id === full.id
				? { throw: "overloaded_error: provider returned error 503" }
				: { content: ["Recovered on the fallback"] },
		);
		return mock.stream(model, context, options);
	};
	await session.prompt("Force a fallback");
	await session.waitForIdle();
	expect(session.model?.id).toBe(mini.id);
	// The hop kept the prompt rendered for gpt-4o, Model line included, so the cached prefix survives.
	const kept = session.systemPrompt.slice();
	expect(kept.join("\n")).not.toContain("openai/gpt-4o-mini");

	await setRole(session, "commit", "openai/gpt-4o-mini");
	expect(session.systemPrompt).toEqual(kept);
});

it("renders the latest smol tier when a role edit lands while the previous edit's prompt renders", async () => {
	const session = await start(isolated({ modelRoles: { smol: "openai/gpt-4o" } }));
	await settle(session);
	const build = systemPromptModule.buildSystemPrompt;
	const rendered = Promise.withResolvers<DelegationBias | undefined>();
	const release = Promise.withResolvers<void>();
	let holdNext = true;
	spyOn(systemPromptModule, "buildSystemPrompt").mockImplementation(async options => {
		const built = await build(options);
		if (holdNext) {
			holdNext = false;
			rendered.resolve(options?.delegationBias);
			await release.promise;
		}
		return built;
	});

	const distinct = nextRoleChange(session);
	session.settings.setModelRole("smol", "openai/gpt-4o-mini");
	await distinct;
	// That edit's rebuild rendered the distinct smol's tier and now waits before its commit.
	expect(await rendered.promise).toBe("balanced");
	const reverted = nextRoleChange(session);
	session.settings.setModelRole("smol", "openai/gpt-4o");
	await reverted;
	release.resolve();
	await settle(session);
	expect(renderedTier(session)).toBe("restrained");
});

it("renders the latest smol tier when role edits overlap a turn's memory-prepared prompt", async () => {
	// Holds the turn between preparing its prompt and committing it until every queued prompt sync ran.
	const holdCommit: ExtensionFactory = pi => {
		pi.on("before_agent_start", () => settle(session));
	};
	const session = await kit.start({
		settings: isolated({ modelRoles: { smol: "openai/gpt-4o" } }),
		model: full,
		toolNames: ["read", "task"],
		extensions: [holdCommit],
	});
	await settle(session);
	expect(renderedTier(session)).toBe("restrained");
	const mock = createMockModel();
	session.agent.streamFn = (model, context, options) => {
		mock.push({ content: ["Done"] });
		return mock.stream(model, context, options);
	};

	// The turn prepares its prompt inside the registry queue but commits it after the queue released it.
	const loading = Promise.withResolvers<void>();
	const loaded = Promise.withResolvers<void>();
	let holdInstructions = true;
	const backend: MemoryBackend = {
		id: "mnemopi",
		async start() {},
		async buildDeveloperInstructions() {
			if (holdInstructions) {
				holdInstructions = false;
				loading.resolve();
				await loaded.promise;
			}
			return "";
		},
		async clear() {},
		async enqueue() {},
		async beforeAgentStartPrompt() {
			return { context: "Recalled memory", commit: () => true };
		},
	};
	spyOn(memoryBackendModule, "resolveMemoryBackend").mockResolvedValue(backend);
	const build = systemPromptModule.buildSystemPrompt;
	const rendered = Promise.withResolvers<DelegationBias | undefined>();
	const release = Promise.withResolvers<void>();
	let holdRender = true;
	spyOn(systemPromptModule, "buildSystemPrompt").mockImplementation(async options => {
		const built = await build(options);
		if (holdRender) {
			holdRender = false;
			rendered.resolve(options?.delegationBias);
			await release.promise;
		}
		return built;
	});

	const turn = session.prompt("Recall something");
	// The preparation captured the restrained roles; a distinct smol lands before it reads the tier.
	await loading.promise;
	const distinct = nextRoleChange(session);
	session.settings.setModelRole("smol", "openai/gpt-4o-mini");
	await distinct;
	loaded.resolve();
	expect(await rendered.promise).toBe("balanced");
	// The revert lands while the preparation holds that balanced render: both edits' syncs run before the turn
	// commits it, against the restrained record.
	const reverted = nextRoleChange(session);
	session.settings.setModelRole("smol", "openai/gpt-4o");
	await reverted;
	release.resolve();
	await turn;
	await session.waitForIdle();
	await settle(session);
	expect(renderedTier(session)).toBe("restrained");
});
