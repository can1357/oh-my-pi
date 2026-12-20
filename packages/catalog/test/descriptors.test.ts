import { describe, expect, test } from "bun:test";
import { PROVIDER_DESCRIPTORS } from "@oh-my-pi/pi-catalog/provider-models";

describe("catalog provider descriptors", () => {
	test("every descriptor has a default model and a factory that preserves provider identity", () => {
		for (const descriptor of PROVIDER_DESCRIPTORS) {
			expect(descriptor.defaultModel).toBeTruthy();
			expect(typeof descriptor.createModelManagerOptions).toBe("function");
			expect(descriptor.createModelManagerOptions({ apiKey: "k" }).providerId).toBe(descriptor.providerId);
		}
	});

	test("a descriptor states as data whether its keyed manager makes discovery authoritative", () => {
		// A catalog entry that makes discovery authoritative says so itself (`dynamicModelsAuthoritative`);
		// for the others, `keyedDiscoveryAuthoritative` says what the factory builds for a key.
		const declared: string[] = [];
		const built: string[] = [];
		for (const descriptor of PROVIDER_DESCRIPTORS) {
			if (descriptor.dynamicModelsAuthoritative === true) continue;
			const options = descriptor.createModelManagerOptions({ apiKey: "k", baseUrl: "https://gateway.example/v1" });
			if (descriptor.keyedDiscoveryAuthoritative === true) declared.push(descriptor.providerId);
			if (options.dynamicModelsAuthoritative === true) built.push(descriptor.providerId);
		}
		expect(built.length).toBeGreaterThan(0);
		expect(declared).toEqual(built);
	});

	test("a descriptor states as data whether its manager lists the endpoint it is configured at", () => {
		// For a key and another endpoint, as a gateway configures it; a catalog entry that makes discovery
		// authoritative has its own rules.
		const declared: string[] = [];
		const built: string[] = [];
		for (const descriptor of PROVIDER_DESCRIPTORS) {
			if (descriptor.dynamicModelsAuthoritative === true) continue;
			const options = descriptor.createModelManagerOptions({ apiKey: "k", baseUrl: "https://gateway.example/v1" });
			if (descriptor.listsEndpointModels === false) declared.push(descriptor.providerId);
			if (options.fetchDynamicModels === undefined) built.push(descriptor.providerId);
		}
		expect(built).toContain("google-vertex");
		expect(declared).toEqual(built);
	});
});
