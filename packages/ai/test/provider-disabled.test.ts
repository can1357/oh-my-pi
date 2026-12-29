import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import { complete } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import * as compatAuth from "@oh-my-pi/pi-catalog/compat/auth";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import {
	getOAuthProviders,
	refreshOAuthToken,
	registerOAuthProvider,
	setUnpausedProviders,
	unregisterOAuthProviders,
} from "@oh-my-pi/pi-ai/registry/oauth";
import { diskAuthFixture } from "./helpers/uai1";

const PROVIDER = "anthropic";
const REASON = "paused for now";

describe("a provider disabled in its auth rules", () => {
	const fixture = diskAuthFixture();
	beforeEach(() => fixture.auth.credentials.set(PROVIDER, [{ type: "api_key", key: "sk-stored" }]));
	afterEach(() => vi.restoreAllMocks());

	const disable = () =>
		vi
			.spyOn(compatAuth, "providerDisabledReason")
			.mockImplementation(provider => (provider === PROVIDER ? REASON : undefined));

	test("resolves no key from stored, runtime or config sources, and comes back untouched when re-enabled", async () => {
		const spy = disable();
		fixture.auth.keys.setRuntime(PROVIDER, "sk-runtime");
		await fixture.auth.credentials.reload();
		expect(fixture.auth.keys.source(PROVIDER)).toBeUndefined();
		expect(await fixture.auth.keys.get(PROVIDER)).toBeUndefined();
		expect(await fixture.auth.keys.peek(PROVIDER)).toBeUndefined();
		expect(fixture.auth.credentials.list(PROVIDER)).toEqual([]);
		await expect(fixture.auth.keys.getWithCredential(PROVIDER)).rejects.toBeInstanceOf(AIError.ProviderDisabledError);

		spy.mockRestore();
		fixture.auth.keys.removeRuntime(PROVIDER);
		await fixture.auth.credentials.reload();
		expect(await fixture.auth.keys.get(PROVIDER)).toBe("sk-stored");
	});

	test("a scheduled pause reaches an already loaded pool once its instant passes", async () => {
		let inEffect = false;
		vi.spyOn(compatAuth, "providerDisabledReason").mockImplementation(provider =>
			inEffect && provider === PROVIDER ? REASON : undefined,
		);
		vi.spyOn(compatAuth, "scheduledDisablesInEffect").mockImplementation(() => (inEffect ? 1 : 0));
		await fixture.auth.credentials.reload();
		expect(await fixture.auth.keys.get(PROVIDER)).toBe("sk-stored");

		inEffect = true;
		expect(await fixture.auth.keys.get(PROVIDER)).toBeUndefined();
		expect(fixture.auth.credentials.list(PROVIDER)).toEqual([]);
	});

	test("refuses a request even when the caller passes a key, naming the reason", async () => {
		disable();
		const model = getBundledModel(PROVIDER, "claude-haiku-4-5");
		const outcome = await complete(model, { messages: [] }, { apiKey: "sk-direct" }).then(
			message => message.errorMessage,
			(error: unknown) => (error instanceof Error ? error.message : String(error)),
		);
		expect(outcome).toContain(REASON);
	});

	test("refuses to start a login", async () => {
		disable();
		await expect(
			fixture.auth.oauth.login(PROVIDER, {
				onAuth: () => {},
				onPrompt: async () => "",
				onProgress: () => {},
			}),
		).rejects.toBeInstanceOf(AIError.ProviderDisabledError);
	});

	test("never probes usage, even through a runtime usage provider with its own key", async () => {
		disable();
		const fetchUsage = vi.fn(async () => null);
		fixture.auth.usage.setProvider(PROVIDER, { id: PROVIDER, fetchUsage }, "sk-ext");
		await fixture.auth.usage.reports({ provider: PROVIDER });
		expect(fetchUsage).not.toHaveBeenCalled();
	});

	test("never starts a token exchange for an old credential", async () => {
		disable();
		const fetchSpy = vi.spyOn(globalThis, "fetch");
		await expect(
			refreshOAuthToken(PROVIDER, { access: "old", refresh: "old-refresh", expires: 0 }),
		).rejects.toBeInstanceOf(AIError.ProviderDisabledError);
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	test("an extension that registers its own login under the paused id takes it back", async () => {
		disable();
		registerOAuthProvider({
			id: PROVIDER,
			name: "Extension login",
			sourceId: "provider-disabled-test",
			login: async () => "",
		});
		try {
			await fixture.auth.credentials.reload();
			expect(getOAuthProviders().some(provider => provider.name === "Extension login")).toBe(true);
			expect(await fixture.auth.keys.get(PROVIDER)).toBe("sk-stored");
		} finally {
			unregisterOAuthProviders("provider-disabled-test");
		}
	});

	test("listing the id as unpaused brings back its login and loaded credentials without a reload", async () => {
		disable();
		await fixture.auth.credentials.reload();
		expect(await fixture.auth.keys.get(PROVIDER)).toBeUndefined();
		const pausedGeneration = fixture.auth.credentials.generation;

		setUnpausedProviders([PROVIDER]);
		try {
			// Generation-keyed snapshot consumers (broker clients) see the change before any other read.
			expect(fixture.auth.credentials.generation).toBeGreaterThan(pausedGeneration);
			expect(getOAuthProviders().some(provider => provider.id === PROVIDER)).toBe(true);
			expect(await fixture.auth.keys.get(PROVIDER)).toBe("sk-stored");
		} finally {
			setUnpausedProviders([]);
		}
		expect(await fixture.auth.keys.get(PROVIDER)).toBeUndefined();
		expect(getOAuthProviders().some(provider => provider.id === PROVIDER)).toBe(false);
	});
});
