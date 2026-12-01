import { afterEach, describe, expect, it } from "bun:test";
import { type AuthGatewayClient, hashAuthGatewayToken } from "@oh-my-pi/pi-ai/auth-gateway";
import { DEFAULT_SPOTLIGHT_URL } from "@oh-my-pi/pi-wire";
import { type Gateway, GW_HEADERS, startGateway } from "./helpers/tai7";

const REQUEST = {
	model: "whiskers-latest",
	state: { task: "find the bug" },
	source: "bash",
	items: ["ok", "FAIL: boom"],
	questions: { q: { probe: "The failing line is: `" } },
	thinking: "low",
};
const REPLY = { answers: { q: { scores: [0.1, 0.9] } }, usage: { input_tokens: 42 } };

const CLIENT_TOKEN = "client-token";
const client = (models?: string[]): AuthGatewayClient => ({
	name: "ci",
	tokenSha256: hashAuthGatewayToken(CLIENT_TOKEN),
	...(models && { models }),
});

describe("auth-gateway POST /v1/spotlight", () => {
	let gw: Gateway | undefined;
	afterEach(async () => {
		await gw?.close();
		gw = undefined;
	});
	const boot = async (options: Parameters<typeof startGateway>[0] = {}) => {
		gw = await startGateway({
			keys: { stencil: "stencil-secret" },
			upstream: () =>
				Response.json(REPLY, { headers: { "stencil-cost-usd": "0.0007", "x-request-id": "cloud-req-1" } }),
			...options,
		});
		return gw;
	};
	const asClient = (harness: Gateway, token: string) =>
		fetch(`${harness.url}/v1/spotlight`, {
			method: "POST",
			headers: { ...GW_HEADERS, Authorization: `Bearer ${token}` },
			body: JSON.stringify(REQUEST),
		});

	it("forwards the body to Stencil Cloud under the stencil credential, never the gateway token", async () => {
		const harness = await boot();
		const response = await harness.post("/v1/spotlight", REQUEST);

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual(REPLY);
		expect(response.headers.get("stencil-cost-usd")).toBe("0.0007");
		expect(response.headers.get("x-request-id")).toBe("cloud-req-1");
		expect(harness.calls).toHaveLength(1);
		expect(harness.calls[0]).toMatchObject({ url: DEFAULT_SPOTLIGHT_URL, method: "POST", json: REQUEST });
		expect(harness.calls[0]?.auth).toBe("Bearer stencil-secret");
	});

	it("relays Cloud's refusal with its status, error code and backoff hint", async () => {
		const harness = await boot({
			upstream: () =>
				Response.json(
					{ error: "waitlisted", message: "Stencil Cloud is invite only" },
					{ status: 403, headers: { "retry-after": "30" } },
				),
		});
		const response = await harness.post("/v1/spotlight", REQUEST);

		expect(response.status).toBe(403);
		expect(response.headers.get("retry-after")).toBe("30");
		expect(await response.json()).toEqual({ error: "waitlisted", message: "Stencil Cloud is invite only" });
	});

	it("answers 401 in Cloud's envelope, without calling Cloud, when the gateway holds no stencil credential", async () => {
		const harness = await boot({ keys: {} });
		const response = await harness.post("/v1/spotlight", REQUEST);

		expect(response.status).toBe(401);
		expect(await response.json()).toEqual({
			error: "authentication_error",
			message: "No credential available for provider stencil",
		});
		expect(harness.calls).toHaveLength(0);
	});

	it("answers 502 in Cloud's envelope when Cloud cannot be reached", async () => {
		const harness = await boot({
			upstream: () => {
				throw new TypeError("fetch failed");
			},
		});
		const response = await harness.post("/v1/spotlight", REQUEST);

		expect(response.status).toBe(502);
		expect(await response.json()).toEqual({ error: "bad_gateway", message: "Stencil Cloud is unreachable" });
	});

	it("rejects a body over 8 MiB before any credential lookup", async () => {
		const harness = await boot();
		const response = await harness.post("/v1/spotlight", { ...REQUEST, source: "x".repeat(8 * 1024 * 1024) });

		expect(response.status).toBe(413);
		expect(await response.json()).toMatchObject({ error: "payload_too_large" });
		expect(harness.calls).toHaveLength(0);
	});

	it("serves a scoped client granted the whole stencil provider, and refuses one limited to other models", async () => {
		const granted = await boot({ clients: [client(["stencil/*"])] });
		const ok = await asClient(granted, CLIENT_TOKEN);
		expect(ok.status).toBe(200);
		expect(granted.calls[0]?.auth).toBe("Bearer stencil-secret");
		await granted.close();

		const limited = await boot({ clients: [client(["mock/granted"])] });
		const refused = await asClient(limited, CLIENT_TOKEN);
		expect(refused.status).toBe(403);
		expect(await refused.json()).toEqual({ error: "forbidden", message: "Client ci may not use Spotlight" });
		expect(limited.calls).toHaveLength(0);
	});

	it("counts Cloud's reported cost against a client's budget and refuses the client once it is spent", async () => {
		const harness = await boot({ clients: [{ ...client(), budgets: [{ usd: 0.001, window: "1h" }] }] });
		expect((await asClient(harness, CLIENT_TOKEN)).status).toBe(200);
		expect((await asClient(harness, CLIENT_TOKEN)).status).toBe(200);
		const refused = await asClient(harness, CLIENT_TOKEN);
		expect(refused.status).toBe(429);
		expect(refused.headers.get("retry-after")).not.toBeNull();
		expect(await refused.json()).toMatchObject({ error: "rate_limit_error" });
		expect(harness.calls).toHaveLength(2);
	});
});
