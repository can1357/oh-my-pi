import { expect, test } from "bun:test";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { offlineFetch, providerIds, useRegistryFixture } from "./helpers/t-model-3";

const fx = useRegistryFixture("omp-aptible-");

test("refreshing Aptible after listing models still discovers changes at the gateway root", async () => {
	fx.auth.keys.setRuntime("aptible", "org-a");
	let id = "claude-sonnet-5";
	const registry = new ModelRegistry(fx.auth, fx.dir.join("models.yml"), {
		cacheDbPath: fx.dir.join("models.db"),
		fetch: async input =>
			String(input) === "https://llm-gateway.aptible.com/openai/v1/models"
				? Response.json({ data: [{ id }] })
				: new Response(null, { status: 404 }),
	});
	await registry.refreshProvider("aptible", "online");
	expect(providerIds(registry, "aptible")).toEqual([id]);
	id = "gpt-5.4";
	await registry.refreshDiscoverableProviders(["aptible"], "online");
	expect(providerIds(registry, "aptible")).toEqual([id]);
});

test("offline startup restores the current Aptible key's models but never another organization's list", async () => {
	const open = (key: string, fetch: FetchImpl = offlineFetch) => {
		fx.auth.keys.setRuntime("aptible", key);
		return new ModelRegistry(fx.auth, fx.dir.join("models.yml"), { fetch, cacheDbPath: fx.dir.join("models.db") });
	};
	const online = open("org-a", async () => Response.json({ data: [{ id: "claude-sonnet-5" }] }));
	await online.refreshProvider("aptible", "online");
	const sameKey = open("org-a");
	await sameKey.refreshProvider("aptible", "offline");
	expect(providerIds(sameKey, "aptible")).toEqual(["claude-sonnet-5"]);
	const otherKey = open("org-b");
	await otherKey.refreshProvider("aptible", "offline");
	expect(providerIds(otherKey, "aptible")).toEqual([]);
});
