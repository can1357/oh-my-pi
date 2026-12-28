/**
 * Regression: a `/tan` background fork reuses the parent's live ModelRegistry. The child must rebind the
 * extension and re-register its provider before the SDK's `syncExtensionSources` prune runs against that
 * shared registry, or the prune unregisters the provider and requests fail with "No API key found".
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import type { Model } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { type CreateAgentSessionOptions, createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { LEAN_STARTUP } from "./helpers/sdk-lean-session";

const PROVIDER = "tan-fixture-gw";
const MODEL_ID = "tan-fixture-model";
const SENTINEL = "tan-fixture-sentinel-key";
const INLINE_PROVIDER = "tan-inline-fixture-gw";
const INLINE_MODEL_ID = "tan-inline-fixture-model";
const INLINE_SENTINEL = "tan-inline-fixture-sentinel-key";

// No streamSimple / oauth: registration mutates only this ModelRegistry
// instance, never a process-global custom-API/OAuth table.
const EXTENSION_SOURCE = `export default function (pi) {
	pi.registerProvider(${JSON.stringify(PROVIDER)}, {
		baseUrl: "https://tan-fixture.example.invalid/v1",
		apiKey: ${JSON.stringify(SENTINEL)},
		api: "openai-completions",
		models: [{
			id: ${JSON.stringify(MODEL_ID)},
			name: "Tan Fixture Model",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128000,
			maxTokens: 8192,
		}],
	});
}
`;
const INLINE_EXTENSION: ExtensionFactory = pi => {
	pi.registerProvider(INLINE_PROVIDER, {
		baseUrl: "https://tan-inline-fixture.example.invalid/v1",
		apiKey: INLINE_SENTINEL,
		api: "openai-completions",
		models: [
			{
				id: INLINE_MODEL_ID,
				name: "Tan Inline Fixture Model",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128000,
				maxTokens: 8192,
			},
		],
	});
};

describe("/tan extension auth over a shared registry", () => {
	it.each<[string, boolean, (parent: AgentSession, extPath: string) => Partial<CreateAgentSessionOptions>]>([
		[
			"keeps file and inline provider credentials resolvable after a forwarded tan-like child is created",
			true,
			// Forwards the parent's prepared extensions + root policy, so the provider re-registers before the prune.
			parent => ({ preloadedPreparedExtensions: parent.preparedExtensions }),
		],
		[
			"preserves auth via the extension-paths fallback when no prepared factories are forwarded",
			false,
			// The rare parent build that yields no prepared factories: the child rebinds from source paths.
			(_parent, extPath) => ({ preloadedExtensionPaths: [extPath] }),
		],
	])(
		"%s",
		async (_label, withInline, childOptions) => {
			using tempDir = TempDir.createSync("omp-tan-ext-auth-");
			const cwd = path.resolve(tempDir.path());
			const extPath = path.join(cwd, "provider-ext.ts");
			await Bun.write(extPath, EXTENSION_SOURCE);
			const authStorage = createInMemoryAuthStorage();
			const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"), { cacheDbPath: ":memory:" });
			const create = async (options: Partial<CreateAgentSessionOptions>) =>
				(
					await createAgentSession({
						...LEAN_STARTUP,
						cwd,
						agentDir: cwd,
						settings: Settings.isolated({ "marketplace.autoUpdate": "off", "compaction.enabled": false }),
						sessionManager: SessionManager.inMemory(cwd),
						authStorage,
						modelRegistry,
						...options,
					})
				).session;
			try {
				const parent = await create({
					additionalExtensionPaths: [extPath],
					extensions: withInline ? [INLINE_EXTENSION] : [],
				});
				const expected: Array<[Model, string]> = [[modelRegistry.find(PROVIDER, MODEL_ID)!, SENTINEL]];
				if (withInline) expected.push([modelRegistry.find(INLINE_PROVIDER, INLINE_MODEL_ID)!, INLINE_SENTINEL]);
				for (const [model, key] of expected) expect(await modelRegistry.getApiKey(model)).toBe(key);
				if (withInline) expect(parent.preparedExtensions?.length).toBeGreaterThan(0);

				const tanChild = await create({
					extensionRoots: () => parent.effectiveExtensionRoots,
					...childOptions(parent, extPath),
				});
				// Child request auth resolves AND the parent's registration survives on the shared registry.
				for (const [model, key] of expected) {
					expect(await tanChild.modelRegistry.getApiKey(model)).toBe(key);
					expect(await modelRegistry.getApiKey(model)).toBe(key);
				}
				await tanChild.dispose();
				await parent.dispose();
			} finally {
				authStorage.close();
			}
		},
		20_000,
	);
});
