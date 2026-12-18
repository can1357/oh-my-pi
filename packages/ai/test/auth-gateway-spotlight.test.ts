import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { type AuthGatewayClient, hashAuthGatewayToken } from "@oh-my-pi/pi-ai/auth-gateway";
import { CLIENT_IDENTITY } from "@oh-my-pi/pi-utils";
import { stencilCloudUrl } from "@oh-my-pi/pi-catalog/wire/stencil-cloud";
import { type Gateway, type GatewayOptions, GW_HEADERS, startGateway } from "./helpers/tai7";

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

describe("auth-gateway /v1/spotlight", () => {
	let gw: Gateway | undefined;
	let previousCloudKey: string | undefined;
	beforeEach(() => {
		previousCloudKey = Bun.env.STENCIL_CLOUD_API_KEY;
		Bun.env.STENCIL_CLOUD_API_KEY = "cloud-key";
	});
	afterEach(async () => {
		await gw?.close();
		gw = undefined;
		if (previousCloudKey === undefined) delete Bun.env.STENCIL_CLOUD_API_KEY;
		else Bun.env.STENCIL_CLOUD_API_KEY = previousCloudKey;
	});
	const boot = async (options: GatewayOptions = {}) => {
		gw = await startGateway({
			keys: { stencil: "private-gateway-key" },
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

	it("forwards to Stencil Cloud with its dedicated key, not a generic or inbound gateway key", async () => {
		const harness = await boot();
		const response = await harness.post("/v1/spotlight", REQUEST);

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual(REPLY);
		expect(response.headers.get("stencil-cost-usd")).toBe("0.0007");
		expect(response.headers.get("x-request-id")).toBe("cloud-req-1");
		expect(harness.calls).toHaveLength(1);
		expect(harness.calls[0]).toMatchObject({ url: stencilCloudUrl("/v1/spotlight"), method: "POST", json: REQUEST });
		expect(harness.calls[0]?.auth).toBe("Bearer cloud-key");
	});

	it("checks access under the stencil credential without forwarding a ranking body", async () => {
		const harness = await boot({ upstream: () => new Response(null, { status: 204 }) });
		const response = await harness.get("/v1/spotlight");

		expect(response.status).toBe(204);
		expect(await response.text()).toBe("");
		expect(response.headers.get("cache-control")).toBe("no-store");
		expect(harness.calls).toHaveLength(1);
		const [call] = harness.calls;
		expect(call).toMatchObject({
			url: stencilCloudUrl("/v1/spotlight"),
			method: "GET",
			auth: "Bearer stencil-secret",
		});
		expect(call.init?.body).toBeUndefined();
	});

	it("does not check Cloud access for a client scoped away from the stencil provider", async () => {
		const harness = await boot({ clients: [client(["mock/granted"])] });
		const response = await harness.get("/v1/spotlight", { Authorization: `Bearer ${CLIENT_TOKEN}` });
		expect(response.status).toBe(403);
		expect(await response.json()).toMatchObject({ error: "forbidden" });
		expect(harness.calls).toHaveLength(0);
	});

	it("names the client and session behind the gateway to Cloud, else the gateway itself", async () => {
		const harness = await boot();
		await harness.post("/v1/spotlight", REQUEST, {
			"X-Stencil-Client": "tern/2.1.0 (darwin-arm64)",
			"X-Session-ID": "session-1",
		});
		await harness.post("/v1/spotlight", REQUEST);

		expect(harness.calls.map(call => call.headers.get("x-stencil-client"))).toEqual([
			"tern/2.1.0 (darwin-arm64)",
			CLIENT_IDENTITY,
		]);
		expect(harness.calls.map(call => call.headers.get("x-session-id"))).toEqual(["session-1", null]);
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

	it("answers 401 without calling Cloud when only a generic Stencil override is configured", async () => {
		delete Bun.env.STENCIL_CLOUD_API_KEY;
		const harness = await boot();
		const response = await harness.post("/v1/spotlight", REQUEST);

		expect(response.status).toBe(401);
		expect(await response.json()).toEqual({
			error: "authentication_error",
			message: "No Spotlight Cloud credential available",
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

	it.each(["identity", "gzip", "zstd"])(
		"relays a 1.3 MB %s request without altering bytes or coding",
		async encoding => {
			const harness = await boot();
			const data = { ...REQUEST, items: ["🔭星".repeat(190_000)] };
			const plain = Buffer.from(JSON.stringify(data));
			const body =
				encoding === "gzip" ? Bun.gzipSync(plain) : encoding === "zstd" ? await Bun.zstdCompress(plain) : plain;
			const response = await fetch(`${harness.url}/v1/spotlight`, {
				method: "POST",
				headers: { ...GW_HEADERS, "content-encoding": encoding },
				body,
			});
			expect(response.status).toBe(200);
			const [call] = harness.calls;
			expect(call.headers.get("content-encoding")).toBe(encoding);
			expect(Buffer.compare(call.init?.body as Uint8Array, body)).toBe(0);
			expect(call.json).toEqual(data);
		},
	);

	it.each(["br", "gzip, identity"])("refuses unsupported Content-Encoding %s without forwarding", async encoding => {
		const harness = await boot();
		const response = await harness.post("/v1/spotlight", REQUEST, { "content-encoding": encoding });
		expect(response.status).toBe(415);
		expect(harness.calls).toHaveLength(0);
	});

	it("accepts exactly 32 MiB and refuses one extra byte without forwarding", async () => {
		const harness = await boot();
		const url = `${harness.url}/v1/spotlight`;
		const body = JSON.stringify(REQUEST).padEnd(32 * 1024 * 1024);
		expect((await fetch(url, { method: "POST", headers: GW_HEADERS, body })).status).toBe(200);
		const response = await fetch(url, { method: "POST", headers: GW_HEADERS, body: `${body} ` });
		expect(response.status).toBe(413);
		expect(await response.json()).toMatchObject({ error: "payload_too_large" });
		expect(harness.calls).toHaveLength(1);
	});

	it("serves a scoped client granted the whole stencil provider, and refuses one limited to other models", async () => {
		const granted = await boot({ clients: [client(["stencil/*"])] });
		const ok = await asClient(granted, CLIENT_TOKEN);
		expect(ok.status).toBe(200);
		expect(granted.calls[0]?.auth).toBe("Bearer cloud-key");
		await granted.close();

		const limited = await boot({ clients: [client(["mock/granted"])] });
		const refused = await asClient(limited, CLIENT_TOKEN);
		expect(refused.status).toBe(403);
		expect(await refused.json()).toEqual({ error: "forbidden", message: "Client ci may not use Spotlight" });
		expect(limited.calls).toHaveLength(0);
	});

	it("does not let an account-bound client fall back to the gateway's shared Cloud key", async () => {
		const harness = await boot({
			clients: [{ ...client(["stencil/*"]), accounts: { stencil: ["email:allowed@example.test"] } }],
		});
		const response = await asClient(harness, CLIENT_TOKEN);
		expect(response.status).toBe(401);
		expect(harness.calls).toHaveLength(0);
	});
});
