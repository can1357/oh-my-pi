import { describe, expect, it } from "bun:test";
import type { Context } from "@oh-my-pi/pi-ai/types";
import { startMockGateway } from "./helpers/tai7";

const context: Context = {
	messages: [{ role: "user", content: "hi", timestamp: 0 }],
};

describe("auth-gateway concurrency admission", () => {
	it("answers 503 + Retry-After over the ceiling and releases the slot once the body completes", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		await using gw = await startMockGateway(
			{
				provider: "openrouter",
				id: "slow",
				handler: async () => {
					entered.resolve();
					await release.promise;
					return { content: ["ok"] };
				},
			},
			{ maxConcurrentRequests: 1 },
		);
		const body = { modelId: "slow", context, stream: false };

		const first = gw.post("/v1/pi/stream", body);
		await entered.promise;

		const rejected = await gw.post("/v1/pi/stream", body);
		expect(rejected.status).toBe(503);
		expect(rejected.headers.get("Retry-After")).toBe("1");
		expect(await rejected.json()).toEqual({
			error: { type: "overloaded_error", message: "auth-gateway concurrency limit reached" },
		});

		const busyMetrics = (await (await gw.get("/metrics")).json()) as Record<string, unknown>;
		expect(busyMetrics).toMatchObject({
			ok: true,
			activeRequests: 1,
			activeStreams: 0,
			totalRequests: 2,
			rejectedRequests: 1,
			maxConcurrentRequests: 1,
		});

		release.resolve();
		const firstResponse = await first;
		expect(firstResponse.status).toBe(200);
		// The slot is held until the response body completes (the stream closes).
		await firstResponse.json();

		const idleMetrics = (await (await gw.get("/metrics")).json()) as Record<string, unknown>;
		expect(idleMetrics).toMatchObject({ activeRequests: 0, activeStreams: 0, rejectedRequests: 1 });

		const third = await gw.post("/v1/pi/stream", body);
		expect(third.status).toBe(200);
		await third.json();
	});

	it("releases the slot when a streaming response body is cancelled", async () => {
		const release = Promise.withResolvers<void>();
		await using gw = await startMockGateway(
			{
				provider: "openrouter",
				id: "slow-stream",
				handler: async () => {
					await release.promise;
					return { content: ["ok"] };
				},
			},
			{ maxConcurrentRequests: 1 },
		);
		const body = { modelId: "slow-stream", context, stream: true };

		const response = await gw.post("/v1/pi/stream", body);
		expect(response.status).toBe(200);
		expect(response.body).not.toBeNull();
		// Headers are out, the SSE body is still open: the slot stays held.
		expect((await gw.post("/v1/pi/stream", body)).status).toBe(503);
		const busyMetrics = (await (await gw.get("/metrics")).json()) as Record<string, unknown>;
		expect(busyMetrics).toMatchObject({ activeRequests: 1, activeStreams: 1, rejectedRequests: 1 });

		// Cancellation closes the body stream and releases the slot without waiting.
		await response.body!.cancel();
		const idleMetrics = (await (await gw.get("/metrics")).json()) as Record<string, unknown>;
		expect(idleMetrics).toMatchObject({ activeRequests: 0, activeStreams: 0, rejectedRequests: 1 });
		release.resolve();
	});

	it("maxConcurrentRequests: 0 disables admission rejection", async () => {
		await using gw = await startMockGateway(
			{ provider: "openrouter", id: "unlimited", responses: [{ content: ["ok"] }, { content: ["ok"] }] },
			{ maxConcurrentRequests: 0 },
		);
		const body = { modelId: "unlimited", context, stream: false };
		const first = await gw.post("/v1/pi/stream", body);
		expect(first.status).toBe(200);
		await first.json();
		const metrics = (await (await gw.get("/metrics")).json()) as Record<string, unknown>;
		expect(metrics).toMatchObject({ maxConcurrentRequests: 0, rejectedRequests: 0 });
	});

	it("rejects a negative maxConcurrentRequests at startup", async () => {
		await expect(
			startMockGateway({ provider: "openrouter", id: "bad" }, { maxConcurrentRequests: -1 }),
		).rejects.toThrow(/maxConcurrentRequests/);
	});
});
