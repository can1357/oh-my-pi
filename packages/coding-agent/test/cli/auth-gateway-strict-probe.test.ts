import { afterEach, describe, expect, test, vi } from "bun:test";
import * as ai from "@oh-my-pi/pi-ai";
import type { Provider } from "@oh-my-pi/pi-ai";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import * as catalogModels from "@oh-my-pi/pi-catalog/models";
import { decodeKiroCredential } from "@oh-my-pi/pi-catalog/wire/kiro";
import { createStrictCompletionProbe } from "../../src/cli/auth-gateway-cli";

afterEach(() => vi.restoreAllMocks());

const mockPong = () =>
	vi.spyOn(ai, "completeSimple").mockResolvedValue({
		stopReason: "stop",
		content: [{ type: "text", text: "pong" }],
	} as never);

describe("auth-gateway check --strict completion probe", () => {
	test.each([
		["the structured credential blob for a structured-format", "alibaba-coding-plan"],
		["the raw access token for a bearer-format", "anthropic"],
	])("sends %s OAuth provider", async (_label, provider) => {
		const complete = mockPong();
		const result = await createStrictCompletionProbe()({
			provider: provider as Provider,
			credentialId: 1,
			credential: {
				type: "oauth",
				accessToken: "access-token",
				refreshToken: "refresh-token",
				expiresAt: 1_900_000_000_000,
				projectId: "project-1",
			},
			signal: new AbortController().signal,
		});
		expect(result.ok).toBe(true);
		const apiKey = String(complete.mock.calls[0]?.[2]?.apiKey);
		if (provider === "anthropic") expect(apiKey).toBe("access-token");
		else expect(JSON.parse(apiKey)).toMatchObject({ token: "access-token", projectId: "project-1" });
	});

	test("probes a Kiro login with the key its requests send", async () => {
		const runtime = "https://runtime.us-east-1.kiro.dev/";
		const model = buildModel({
			id: "auto",
			name: "Auto",
			api: "kiro-api",
			provider: "kiro",
			baseUrl: runtime,
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 32_000,
			maxTokens: 4_000,
		});
		// Kiro's roster is discovered per account, never bundled; give the probe a model to try.
		vi.spyOn(catalogModels, "getBundledModels").mockImplementation((() => [model]) as never);
		const complete = mockPong();
		const storage = await AuthStorage.create(":memory:");
		try {
			await storage.credentials.set("kiro", {
				type: "oauth",
				access: "kiro-access",
				refresh: "kiro-refresh",
				expires: Date.now() + 3_600_000,
				region: "us-east-1",
				accountId: "login-a",
			});
			const [result] = await storage.health.check({ completionProbe: createStrictCompletionProbe() });
			expect(result?.completion?.ok).toBe(true);
			const apiKey = complete.mock.calls[0]?.[2]?.apiKey;
			expect(decodeKiroCredential(typeof apiKey === "string" ? apiKey : "", {})).toEqual({
				kind: "oauth",
				token: "kiro-access",
				region: "us-east-1",
				loginId: "login-a",
			});
		} finally {
			storage.close();
		}
	});
});
