import { describe, expect, test } from "bun:test";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { fakeRpcAgent, withScaledDeadline } from "./helpers/fake-rpc-agent";

async function startClient() {
	const agent = fakeRpcAgent();
	const client = new RpcClient({ spawn: () => agent.proc });
	await client.start();
	return { client, requests: agent.requests, emit: agent.emit, reply: agent.reply };
}

describe("RpcClient dictation deadlines", () => {
	test.each([
		["cold start", (client: RpcClient) => client.dictationStart("cold-model"), "dictation_start", undefined],
		["slow flush", (client: RpcClient) => client.dictationStop(), "dictation_stop", { text: "completed draft" }],
	])("%s can finish after an ordinary request has timed out", async (_, send, type, data) => {
		const { client, requests, reply } = await startClient();
		using _client = client;
		let settled = false;
		const pending = withScaledDeadline(() => send(client));
		void pending
			.finally(() => {
				settled = true;
			})
			.catch(() => {});
		await expect(withScaledDeadline(() => client.getState())).rejects.toThrow(
			"Timeout waiting for response to get_state",
		);
		expect(settled).toBe(false);
		expect(requests[0].type).toBe(type);
		reply(requests[0], data);
		await expect(pending).resolves.toEqual(data);
	});

	test("start caller deadline rejects explicitly and can be followed by a stop", async () => {
		const { client, requests, reply } = await startClient();
		using _client = client;
		const start = withScaledDeadline(() => client.dictationStart("short-deadline", 6_000));
		await expect(start).rejects.toThrow("Timeout waiting for response to dictation_start");
		expect(requests[0]).toMatchObject({ type: "dictation_start", captureId: "short-deadline" });
		const stop = client.dictationStop();
		expect(requests[1].type).toBe("dictation_stop");
		reply(requests[1], { text: "" });
		await expect(stop).resolves.toEqual({ text: "" });
	});

	test("stop caller timeout rejects without losing the later terminal transcript", async () => {
		const { client, requests, emit, reply } = await startClient();
		using _client = client;
		const terminal = Promise.withResolvers<string>();
		client.onDictation(frame => {
			if (frame.type === "dictation_end") terminal.resolve(frame.text);
		});
		await expect(withScaledDeadline(() => client.dictationStop(6_000))).rejects.toThrow(
			"Timeout waiting for response to dictation_stop",
		);
		emit({ type: "dictation_end", captureId: "slow-flush", text: "completed draft" });
		reply(requests[0], { text: "completed draft" });
		await expect(terminal.promise).resolves.toBe("completed draft");
	});
});
