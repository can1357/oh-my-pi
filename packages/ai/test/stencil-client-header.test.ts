import { describe, expect, it } from "bun:test";
import { complete, completeSimple, generateImage } from "@oh-my-pi/pi-ai";
import { type AuthGatewayClientScope, gatewayChatAdmission, hashAuthGatewayToken } from "@oh-my-pi/pi-ai/auth-gateway";
import { fastModeBeta } from "@oh-my-pi/pi-ai/providers/anthropic-headers";
import type { Api, Context, FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { CLIENT_IDENTITY } from "@oh-my-pi/pi-utils";
import { startGateway } from "./helpers/tai7";
import { textEvents } from "./helpers/tai10-anthropic";
import { responsesSse } from "./helpers/tai12";

/** Each router protocol with the first-party provider that also speaks it, which sends no `x-session-id`. */
const ROUTER_APIS = [
	["openai-completions", "openai", "https://api.openai.com/v1"],
	["openai-responses", "openai", "https://api.openai.com/v1"],
	["anthropic-messages", "anthropic", "https://api.anthropic.com"],
] as const;

function model(api: Api, provider: string, baseUrl: string, id = "router-model"): Model<Api> {
	return buildModel({
		provider,
		id,
		name: id,
		api,
		baseUrl,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 8192,
	});
}

/** Headers of every request one `completeSimple` turn sent; Cloud answers 401 so no stream parsing is involved. */
async function sentHeaders(target: Model<Api>): Promise<Headers[]> {
	const seen: Headers[] = [];
	const fetch: FetchImpl = async (input, init) => {
		seen.push(new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)));
		return Response.json({ error: { type: "authentication_error", message: "Unauthorized" } }, { status: 401 });
	};
	await completeSimple(
		target,
		{ messages: [{ role: "user", content: "hi", timestamp: 0 }] },
		{ apiKey: "key", sessionId: "session-1", fetch },
	);
	expect(seen.length).toBeGreaterThan(0);
	return seen;
}

describe("Stencil Cloud per-turn speed", () => {
	const context: Context = { messages: [{ role: "user", content: "hi", timestamp: 0 }] };

	it("sends Claude Fast only for an advertised turn, even with conflicting model headers and payload overrides", async () => {
		const target = {
			...model("anthropic-messages", "stencil", "https://cloud.example.test", "anthropic/claude-opus-5-5"),
			headers: { "X-STENCIL-SPEED": "ultrafast", "anthropic-beta": fastModeBeta },
			serviceTiers: ["priority"],
		};
		const turns = [
			["default", null, undefined, undefined],
			["priority", "fast", "fast", "priority"],
			["ultrafast", null, undefined, undefined],
			["priority", "fast", "standard", "default"],
			["priority", "fast", undefined, undefined],
			["default", null, undefined, undefined],
		] as const;
		for (const [serviceTier, header, speed, served] of turns) {
			const seen: { headers: Headers; body: Record<string, unknown> }[] = [];
			const fetch: FetchImpl = async (_input, init) => {
				seen.push({ headers: new Headers(init?.headers), body: JSON.parse(requestBodyText(init)!) });
				const events = textEvents("hi").map(event => {
					if (event.type === "message_delta") Object.assign(event.usage as object, { speed });
					return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
				});
				return new Response(events.join(""), { headers: { "content-type": "text/event-stream" } });
			};
			const result = await complete(target, context, {
				apiKey: "test-key",
				fetch,
				serviceTier,
				onPayload: payload => ({ ...(payload as object), speed: "fast", service_tier: "priority" }),
			});
			expect(result.stopReason).toBe("stop");
			expect(result.serviceTier).toBe(served);
			expect(result.usage.premiumRequests ?? 0).toBe(served === "priority" ? 1 : 0);
			expect(seen).toHaveLength(1);
			expect(seen[0].headers.get("x-stencil-speed")).toBe(header);
			expect(seen[0].headers.get("anthropic-beta") ?? "").not.toContain(fastModeBeta);
			expect(seen[0].body).not.toHaveProperty("speed");
			expect(seen[0].body).not.toHaveProperty("service_tier");
		}
	});

	it("a switch to an undiscovered Sol row drops both its header and native payload speed knobs", async () => {
		const target = model("openai-responses", "stencil", "https://cloud.example.test/v1", "openai/gpt-6.2-sol");
		const sent: { speed: string | null; body: Record<string, unknown> }[] = [];
		const fetch: FetchImpl = async (_input, init) => {
			sent.push({
				speed: new Headers(init?.headers).get("x-stencil-speed"),
				body: JSON.parse(requestBodyText(init)!),
			});
			return responsesSse("hi");
		};
		for (const serviceTiers of [["priority"], undefined]) {
			await completeSimple({ ...target, serviceTiers }, context, {
				apiKey: "test-key",
				sessionId: "switch",
				serviceTier: "priority",
				headers: { "X-Stencil-Speed": "ultrafast" },
				onPayload: payload => ({ ...(payload as object), speed: "fast", service_tier: "priority" }),
				fetch,
			});
		}
		expect(sent.map(request => request.speed)).toEqual(["fast", null]);
		for (const { body } of sent) {
			expect(body).not.toHaveProperty("speed");
			expect(body).not.toHaveProperty("service_tier");
		}
	});

	it("the gateway forwards only the trusted speed header and returns the actual served tier", async () => {
		const target = {
			...model("openai-responses", "stencil", "https://cloud.example.test/v1", "openai/gpt-6.2-sol"),
			serviceTiers: ["priority", "ultrafast"],
		};
		await using gateway = await startGateway({
			models: [target],
			keys: { stencil: "key" },
			upstream: () => responsesSse("hi", "standard"),
		});
		const body = { model: target.id, input: "hi", service_tier: "ultrafast", stream: false };
		for (const speed of [undefined, "fast"]) {
			const response = await gateway.post("/v1/responses", body, speed ? { "x-stencil-speed": speed } : {});
			expect(response.status).toBe(200);
			expect(await response.json()).toMatchObject({ service_tier: "default" });
			expect(gateway.calls.at(-1)?.headers.get("x-stencil-speed")).toBe(speed ?? null);
			expect(gateway.calls.at(-1)?.json).not.toHaveProperty("service_tier");
		}
	});

	// `omp auth-gateway stdio` asks `gatewayChatAdmission` how the gateway will
	// answer a request on a fallback before it counts that fallback, so the
	// admission refuses a speed as the route does and keeps the tier it selects.
	it.each([
		{ caller: "an unscoped caller", speed: "turbo", scoped: false, status: 400 },
		{ caller: "a scoped client", speed: "fast", scoped: true, status: 403 },
		{ caller: "an unscoped caller", speed: "fast", scoped: false, status: 200 },
	])("admission answers $caller's $speed speed as the route does ($status)", async ({ speed, scoped, status }) => {
		const target = {
			...model("openai-responses", "stencil", "https://cloud.example.test/v1", "openai/gpt-6.2-sol"),
			serviceTiers: ["priority"],
		};
		const clientToken = "client-token";
		await using gateway = await startGateway({
			models: [target],
			keys: { stencil: "key" },
			clients: [{ name: "ci", tokenSha256: hashAuthGatewayToken(clientToken) }],
			upstream: () => responsesSse("hi", "standard"),
		});
		const body = { model: target.id, input: "hi", stream: false };
		const speedHeader = { "x-stencil-speed": speed };
		const response = await gateway.post(
			"/v1/responses",
			body,
			scoped ? { ...speedHeader, Authorization: `Bearer ${clientToken}` } : speedHeader,
		);
		const admission = gatewayChatAdmission(
			{ resolveModel: () => target, client: scoped ? ({ name: "ci" } as AuthGatewayClientScope) : undefined },
			new Request("http://stdio/v1/responses", { method: "POST", headers: speedHeader }),
			body,
		);

		expect(response.status).toBe(status);
		expect(admission).toMatchObject(status === 200 ? { serviceTier: "priority" } : { status });
	});
});

describe("Stencil Cloud client identity", () => {
	it("sends both headers on stencil image generations and edits, and neither to another image provider", async () => {
		const sent = async (provider: string) => {
			const seen: (string | null)[][] = [];
			const target = model("openai-images", provider, `https://${provider}.example.test/v1`);
			for (const inputImages of [undefined, [{ data: "aW1hZ2U=", mimeType: "image/png" }]]) {
				await generateImage(
					target,
					{ prompt: "paint", inputImages },
					{
						apiKey: "key",
						sessionId: "session-1",
						fetch: async (_input, init) => {
							const headers = new Headers(init?.headers);
							seen.push([headers.get("x-stencil-client"), headers.get("x-session-id")]);
							return Response.json({ data: [{ b64_json: "aW1hZ2U=" }] });
						},
					},
				);
			}
			return seen;
		};
		expect(await sent("stencil")).toEqual([
			[CLIENT_IDENTITY, "session-1"],
			[CLIENT_IDENTITY, "session-1"],
		]);
		expect(await sent("deepinfra")).toEqual([
			[null, null],
			[null, null],
		]);
	});

	for (const [api, thirdParty, thirdPartyUrl] of ROUTER_APIS) {
		it(`sends X-Stencil-Client and X-Session-ID to the stencil provider over ${api}`, async () => {
			for (const headers of await sentHeaders(model(api, "stencil", "https://cloud.example.test/v1"))) {
				expect(headers.get("x-stencil-client")).toBe(CLIENT_IDENTITY);
				expect(headers.get("x-session-id")).toBe("session-1");
			}
		});

		it(`keeps both headers from ${thirdParty} over ${api}`, async () => {
			for (const headers of await sentHeaders(model(api, thirdParty, thirdPartyUrl))) {
				expect(headers.get("x-stencil-client")).toBeNull();
				expect(headers.get("x-session-id")).toBeNull();
			}
		});
	}
});
