import { afterEach, describe, expect, it } from "bun:test";
import { getEnvApiKey } from "@oh-my-pi/pi-ai/env-api-key";
import { getProviderDefinition } from "@oh-my-pi/pi-ai/registry/registry";

const OPENZOO_LOCAL_TOKEN = "openzoo-local";
const openzoo = getProviderDefinition("openzoo")!;
const loginOpenzoo = openzoo.login!;

const ORIGINAL_OPENZOO_API_KEY = Bun.env.OPENZOO_API_KEY;

afterEach(() => {
	if (ORIGINAL_OPENZOO_API_KEY === undefined) {
		delete Bun.env.OPENZOO_API_KEY;
	} else {
		Bun.env.OPENZOO_API_KEY = ORIGINAL_OPENZOO_API_KEY;
	}
});

describe("openzoo login", () => {
	it("stores the keyless local placeholder when no bearer is entered", async () => {
		const apiKey = await loginOpenzoo({ onPrompt: async () => "" });
		expect(apiKey).toBe(OPENZOO_LOCAL_TOKEN);
	});

	it("keeps a pasted tunnel bearer", async () => {
		const apiKey = await loginOpenzoo({ onPrompt: async () => "  oz_tunnel-bearer  " });
		expect(apiKey).toBe("oz_tunnel-bearer");
	});

	it("stays unauthenticated when OPENZOO_API_KEY is unset and resolves the env bearer when set", () => {
		delete Bun.env.OPENZOO_API_KEY;
		expect(getEnvApiKey("openzoo")).toBeUndefined();
		Bun.env.OPENZOO_API_KEY = "oz_tunnel-bearer";
		expect(getEnvApiKey("openzoo")).toBe("oz_tunnel-bearer");
	});

	it("leaves the caller's OPENZOO_API_KEY in place for later tests", () => {
		expect(Bun.env.OPENZOO_API_KEY).toBe(ORIGINAL_OPENZOO_API_KEY);
	});
});
