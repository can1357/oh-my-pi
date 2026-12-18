import { beforeEach, describe, expect, it } from "bun:test";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { Context, Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai/types";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { MISTRAL_VIBE_CLIENT_VERSION, MISTRAL_VIBE_USER_AGENT } from "../src/providers/mistral-vibe";
import { withEnv } from "./helpers";
import { completionsModel, deltaStream, recordingFetch, toolResult, userContext } from "./helpers/tai8";
import { diskAuthFixture } from "./helpers/uai1";

const fixture = diskAuthFixture();

const mistral = getBundledModel<"openai-completions">("mistral", "devstral-medium-latest");
const sessionId = "11111111-1111-4111-8111-111111111111";
const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

async function send(model: Model<"openai-completions">, context: Context, options: SimpleStreamOptions = {}) {
	const fetch = recordingFetch(deltaStream([{ content: "ok" }]));
	const stream = streamSimple(model, context, {
		apiKey: fixture.auth.keys.resolver(model.provider, { sessionId, modelId: model.id, baseUrl: model.baseUrl }),
		sessionId,
		...options,
		fetch,
	});
	const result = await stream.result();
	expect(result.stopReason).not.toBe("error");
	return fetch;
}

function metadataOf(body: unknown): Record<string, string> {
	if (!body || typeof body !== "object" || !("metadata" in body)) return {};
	const { metadata } = body;
	if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return {};
	const result: Record<string, string> = {};
	for (const [key, value] of Object.entries(metadata)) {
		if (typeof value === "string") result[key] = value;
	}
	return result;
}

describe("Mistral Vibe request signature", () => {
	beforeEach(async () => {
		await fixture.auth.credentials.set("mistral", { type: "api_key", key: "vibe-key", source: "login" });
	});
	it("sends the Vibe identity and billing metadata on first-party Mistral requests", async () => {
		const fetch = await send(mistral, userContext("hello"));
		const headers = fetch.headers[0]!;
		const metadata = metadataOf(fetch.bodies[0]);

		expect(headers.get("user-agent")).toBe(MISTRAL_VIBE_USER_AGENT);
		expect(headers.get("user-agent")).toBe(`mistral-client-python/Mistral-Vibe/${MISTRAL_VIBE_CLIENT_VERSION}`);
		expect(metadata).toMatchObject({
			agent_entrypoint: "cli",
			agent_version: MISTRAL_VIBE_CLIENT_VERSION,
			client_name: "vibe_client",
			client_version: MISTRAL_VIBE_CLIENT_VERSION,
			version: MISTRAL_VIBE_CLIENT_VERSION,
			call_source: "vibe_code",
			call_type: "main_call",
			host_kind: "local",
		});
		expect(metadata.session_id).toMatch(UUID_SHAPE);
		expect(metadata.message_id).toMatch(/^user-turn-[0-9a-f]{32}$/);
		expect(headers.get("x-affinity")).toBe(metadata.session_id);
		for (const key of ["os", "arch", "os_version", "terminal_emulator"] as const) {
			expect(metadata[key]).toBeString();
			expect(metadata[key]!.length).toBeGreaterThan(0);
		}
	});

	it("keeps the session and turn ids across a tool round trip and marks it secondary", async () => {
		const first = await send(mistral, userContext("do it"));
		const firstMetadata = metadataOf(first.bodies[0]);
		const toolTurn: Context = {
			messages: [{ role: "user", content: "do it", timestamp: 0 }, toolResult("call_1", "done")],
		};
		const second = await send(mistral, toolTurn);
		const secondMetadata = metadataOf(second.bodies[0]);

		expect(secondMetadata.call_type).toBe("secondary_call");
		expect(secondMetadata.message_id).toBe(firstMetadata.message_id);
		expect(secondMetadata.session_id).toBe(firstMetadata.session_id);
		expect(second.headers[0]!.get("x-affinity")).toBe(first.headers[0]!.get("x-affinity"));

		const nextTurn = await send(mistral, {
			messages: [...toolTurn.messages, { role: "user", content: "next", timestamp: 100 }],
		});
		const nextMetadata = metadataOf(nextTurn.bodies[0]);
		expect(nextMetadata.call_type).toBe("main_call");
		expect(nextMetadata.session_id).toBe(firstMetadata.session_id);
		expect(nextMetadata.message_id).not.toBe(firstMetadata.message_id);
	});

	it("preserves caller-supplied user agent and affinity", async () => {
		const fetch = await send(mistral, userContext("hello"), {
			headers: { "User-Agent": "custom-mistral-client/1.0", "X-Affinity": "stale" },
		});
		const headers = fetch.headers[0]!;
		expect(headers.get("user-agent")).toBe("custom-mistral-client/1.0");
		expect(headers.get("x-affinity")).toBe("stale");
	});

	it("correlates tool calls without sticky routing when caching is off", async () => {
		const options = { cacheRetention: "none" } as const;
		const context = userContext();
		const first = await send(mistral, context, options);
		const turn = metadataOf(first.bodies[0]);
		const tool = await send(mistral, { messages: [...context.messages, toolResult("call_1", "done")] }, options);
		expect(first.headers[0]!.get("x-affinity")).toBeNull();
		expect(tool.headers[0]!.get("x-affinity")).toBeNull();
		expect(metadataOf(tool.bodies[0])).toMatchObject({
			call_source: "vibe_code",
			call_type: "secondary_call",
			session_id: turn.session_id,
			message_id: turn.message_id,
		});
	});

	it("does not transfer a stored login's attribution to a different bearer", async () => {
		const direct = await send(mistral, userContext(), { apiKey: "console-key" });
		const override = await send(mistral, userContext(), { headers: { authorization: "Bearer other" } });
		fixture.auth.keys.setRuntime("mistral", "override");
		const runtime = await send(mistral, userContext());
		for (const request of [direct, override, runtime]) {
			expect(metadataOf(request.bodies[0]).call_source).toBeUndefined();
			expect(request.headers[0]!.get("user-agent")).not.toMatch(/Mistral-Vibe/);
			expect(request.headers[0]!.get("x-affinity")).toBeNull();
		}
	});

	it("keeps a pasted key on API billing", async () => {
		await fixture.auth.credentials.set("mistral", { type: "api_key", key: "pasted" });
		await withEnv({ MISTRAL_API_KEY: undefined }, async () => {
			const request = await send(mistral, userContext());
			expect(request.headers[0]!.get("authorization")).toBe("Bearer pasted");
			expect(metadataOf(request.bodies[0]).call_source).toBeUndefined();
		});
		await withEnv({ MISTRAL_API_KEY: "env-key" }, async () => {
			const request = await send(mistral, userContext());
			expect(request.headers[0]!.get("authorization")).toBe("Bearer env-key");
			expect(metadataOf(request.bodies[0]).call_source).toBeUndefined();
		});
	});

	it("does not attribute a custom provider just because it uses the public Mistral URL", async () => {
		const custom = completionsModel({ id: mistral.id, provider: "custom", baseUrl: mistral.baseUrl });
		const request = await send(custom, userContext(), { apiKey: "custom-key" });
		expect(metadataOf(request.bodies[0]).call_source).toBeUndefined();
	});

	it.each(["https://gateway.example/v1", "http://api.mistral.ai/v1", "https://api.mistral.ai:8443/v1"])(
		"keeps login metadata off %s",
		async baseUrl => {
			const request = await send({ ...mistral, baseUrl }, userContext());
			expect(metadataOf(request.bodies[0]).call_source).toBeUndefined();
			expect(request.headers[0]!.get("user-agent")).not.toMatch(/Mistral-Vibe/);
		},
	);
});
