import { describe, expect, it, vi } from "bun:test";
import { pollOAuthDeviceCodeFlow } from "@oh-my-pi/pi-ai/oauth";

describe("OAuth device-code polling", () => {
	it("surfaces provider failure messages", async () => {
		await expect(
			pollOAuthDeviceCodeFlow({
				poll: () => ({ status: "failed", message: "authorization denied" }),
			}),
		).rejects.toThrow("authorization denied");
	});

	it("keeps a successful poll that finishes after the deadline", async () => {
		let now = 1_000;
		const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
		try {
			const value = await pollOAuthDeviceCodeFlow({
				expiresInSeconds: 1,
				poll: () => {
					now = 2_001;
					return { status: "complete", value: "authorized" };
				},
			});
			expect(value).toBe("authorized");
		} finally {
			clock.mockRestore();
		}
	});

	it("prefers caller cancellation over a completed poll", async () => {
		const controller = new AbortController();
		await expect(
			pollOAuthDeviceCodeFlow({
				signal: controller.signal,
				poll: () => {
					controller.abort();
					return { status: "complete", value: "authorized" };
				},
			}),
		).rejects.toThrow("Login cancelled");
	});

	it("cancels an in-flight poll when the caller aborts instead of waiting for the provider", async () => {
		const controller = new AbortController();
		const flow = pollOAuthDeviceCodeFlow({
			signal: controller.signal,
			poll: signal => {
				const { promise, reject } = Promise.withResolvers<never>();
				signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
				controller.abort();
				return promise;
			},
		});
		await expect(flow).rejects.toThrow("Login cancelled");
	});

	it("times out pending device flows", async () => {
		await expect(
			pollOAuthDeviceCodeFlow({
				expiresInSeconds: 0.001,
				poll: () => ({ status: "pending" }),
			}),
		).rejects.toThrow("Device flow timed out");
	});
});
