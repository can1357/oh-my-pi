import { afterEach, expect, test, vi } from "bun:test";
import type { OAuthCredential } from "@oh-my-pi/pi-ai/auth-storage";
import * as agyAcp from "@oh-my-pi/pi-ai/providers/antigravity-cli/acp";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { modelKind } from "@oh-my-pi/pi-catalog/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { offlineFetch, useRegistryFixture } from "./helpers/t-model-3";

const fx = useRegistryFixture("pi-test-agy-");
const registries: ModelRegistry[] = [];

afterEach(() => {
	for (const registry of registries.splice(0)) registry.dispose();
	vi.restoreAllMocks();
});

function credential(account: string): OAuthCredential {
	return {
		type: "oauth",
		access: `test-token-${account}`,
		refresh: `test-refresh-${account}`,
		expires: Date.now() + 3_600_000,
		accountId: `acct-${account}`,
		email: `${account}@example.test`,
	};
}

async function signIn(...accounts: string[]): Promise<void> {
	await fx.auth.credentials.set("antigravity-cli", accounts.map(credential));
}

/** Stub the ACP roster probe by account id; a roster of `undefined` omits the `model` option. */
function stubRosters(rosters: Record<string, string[] | undefined>) {
	return vi.spyOn(agyAcp, "listAntigravityCliModels").mockImplementation(async apiKey => {
		let account = apiKey;
		try {
			const parsed: unknown = JSON.parse(apiKey);
			if (typeof parsed === "object" && parsed !== null && "accountId" in parsed) {
				const id = Reflect.get(parsed, "accountId");
				if (typeof id === "string") account = id;
			}
		} catch {
			// Bare key: use it directly as the lookup key.
		}
		return rosters[account];
	});
}

function registry(): ModelRegistry {
	const created = new ModelRegistry(fx.auth, fx.dir.join("models.json"), { fetch: offlineFetch });
	registries.push(created);
	return created;
}

function chatIds(r: ModelRegistry): string[] {
	return r
		.getAll("chat")
		.filter(model => model.provider === "antigravity-cli")
		.map(model => model.id)
		.sort();
}

function bundledChatIds(): string[] {
	return getBundledModels("antigravity-cli")
		.filter(model => modelKind(model) === "chat")
		.map(model => model.id)
		.sort();
}

test("a cached multi-account union stops listing a removed account's models and tags", async () => {
	await signIn("a", "b");
	stubRosters({
		"acct-a": ["gemini-4-hydrogen"],
		"acct-b": ["gemini-4-carbon"],
	});

	const first = registry();
	await first.refreshProvider("antigravity-cli", "online");
	expect(chatIds(first)).toEqual(["gemini-4-carbon", "gemini-4-hydrogen"]);
	first.dispose();

	// Remove account B, then read caches with A still the first/peeked login.
	await fx.auth.credentials.set("antigravity-cli", [credential("a")]);
	const warm = registry();
	await warm.refreshProvider("antigravity-cli", "online-if-uncached");
	expect(chatIds(warm)).toEqual(["gemini-4-hydrogen"]);
	expect(warm.find("antigravity-cli", "gemini-4-hydrogen")?.accountAccess).toEqual({ "acct-a": {} });

	const offline = registry();
	await offline.refreshProvider("antigravity-cli", "offline");
	expect(chatIds(offline)).not.toContain("gemini-4-carbon");
	for (const model of offline.getAll("all")) {
		if (model.provider !== "antigravity-cli") continue;
		expect(model.accountAccess ?? {}).not.toHaveProperty("acct-b");
	}
});

test("an explicit empty chat roster still lists no chat models on a second lookup", async () => {
	await signIn("a");
	const listModels = stubRosters({ "acct-a": [] });

	const first = registry();
	await first.refreshProvider("antigravity-cli", "online");
	expect(chatIds(first)).toEqual([]);

	const second = registry();
	await second.refreshProvider("antigravity-cli", "online-if-uncached");
	expect(chatIds(second)).toEqual([]);
	expect(listModels).toHaveBeenCalledTimes(1);
});

test("a missing model roster keeps the bundled chat fallback", async () => {
	await signIn("a");
	stubRosters({ "acct-a": undefined });

	const r = registry();
	await r.refreshProvider("antigravity-cli", "online");
	expect(chatIds(r)).toEqual(bundledChatIds());
});

test("a mixed result keeps confirmed account rosters and scopes fallback rows to unknown-roster accounts", async () => {
	await signIn("a", "b");
	stubRosters({
		"acct-a": ["gemini-4-hydrogen-low"],
		"acct-b": undefined,
	});

	const r = registry();
	await r.refreshProvider("antigravity-cli", "online");

	const hydrogen = r.find("antigravity-cli", "gemini-4-hydrogen");
	expect(hydrogen?.thinking?.efforts).toEqual([Effort.Low]);
	expect(hydrogen?.accountAccess).toEqual({ "acct-a": {} });
	// B's roster is unknown: Carbon stays available as fallback, but only on B —
	// never on A, whose confirmed roster proved it does not offer Carbon.
	const carbon = r.find("antigravity-cli", "gemini-4-carbon");
	expect(carbon).toBeDefined();
	expect(carbon?.accountAccess).toEqual({ "acct-b": {} });
});

test("a union never advertises an effort ladder on accounts that cannot serve every level of it", async () => {
	await signIn("a", "b");
	stubRosters({
		"acct-a": ["gemini-4-hydrogen-medium"],
		"acct-b": ["gemini-4-hydrogen-high"],
	});

	const disjoint = registry();
	await disjoint.refreshProvider("antigravity-cli", "online");
	const disjointHydrogen = disjoint.find("antigravity-cli", "gemini-4-hydrogen");
	// A serves only medium and B only high: no level is shared, so only A may be tagged with its ladder.
	expect(disjointHydrogen?.thinking?.efforts).toEqual([Effort.Medium]);
	expect(disjointHydrogen?.accountAccess).toEqual({ "acct-a": {} });
});

test("a union advertises only the shared effort levels when accounts overlap", async () => {
	await signIn("a", "b");
	stubRosters({
		"acct-a": ["gemini-4-hydrogen-medium", "gemini-4-hydrogen-high"],
		"acct-b": ["gemini-4-hydrogen-high"],
	});
	const overlapping = registry();
	await overlapping.refreshProvider("antigravity-cli", "online");
	const overlappingHydrogen = overlapping.find("antigravity-cli", "gemini-4-hydrogen");
	// Both accounts serve high, so high is the only ladder level safe to advertise on both.
	expect(overlappingHydrogen?.thinking?.efforts).toEqual([Effort.High]);
	expect(overlappingHydrogen?.accountAccess).toEqual({ "acct-a": {}, "acct-b": {} });
});
