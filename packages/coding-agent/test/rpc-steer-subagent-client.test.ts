import { describe, expect, test } from "bun:test";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { fakeRpcAgent, withScaledDeadline } from "./helpers/fake-rpc-agent";

describe("RpcClient steer_subagent deadlines", () => {
	// Regression: a TypeScript caller that relied on the request's 30 s deadline, as the Python, Go
	// and Rust SDKs keep it, waits on a steer the RPC process never answers.
	test("a steer without a caller deadline rejects once the default 30 s deadline lapses", async () => {
		const agent = fakeRpcAgent();
		using client = new RpcClient({ spawn: () => agent.proc });
		await client.start();

		let steerError: unknown;
		const steer = withScaledDeadline(() => client.steerSubagent("OmpWorker", "Drop the glob.")).catch(
			(error: unknown) => {
				steerError = error;
			},
		);
		// Started after the steer, with the same default deadline, so it lapses after the steer's.
		const ordinary = withScaledDeadline(() => client.getState());
		await expect(ordinary).rejects.toThrow("Timeout waiting for response to get_state");

		expect(String(steerError)).toContain("Timeout waiting for response to steer_subagent");
		await steer;
	});

	test("a steer with no deadline (`null`) answered after an ordinary request has timed out resolves", async () => {
		const agent = fakeRpcAgent();
		using client = new RpcClient({ spawn: () => agent.proc });
		await client.start();

		let steerSettled = false;
		const steer = withScaledDeadline(() => client.steerSubagent("OmpWorker", "Drop the glob.", { timeoutMs: null }));
		void steer.then(
			() => {
				steerSettled = true;
			},
			() => {
				steerSettled = true;
			},
		);
		const ordinary = withScaledDeadline(() => client.getState());
		await expect(ordinary).rejects.toThrow("Timeout waiting for response to get_state");
		expect(steerSettled).toBe(false);
		expect(agent.requests[0]).toMatchObject({
			type: "steer_subagent",
			subagentId: "OmpWorker",
			message: "Drop the glob.",
		});

		agent.reply(agent.requests[0], { held: true });
		await expect(steer).resolves.toBe(true);
	});

	// Regression: with no client-side deadline, a steer still waiting hangs forever once the RPC
	// process is gone.
	test("a steer with no deadline still waiting rejects once the RPC process exits", async () => {
		const agent = fakeRpcAgent();
		using client = new RpcClient({ spawn: () => agent.proc });
		await client.start();

		const steer = client.steerSubagent("OmpWorker", "Drop the glob.", { timeoutMs: null });
		agent.exit(1);

		await expect(steer).rejects.toThrow("Agent process exited with code 1");
	});

	test("a steer with a caller deadline rejects once it lapses", async () => {
		const agent = fakeRpcAgent();
		using client = new RpcClient({ spawn: () => agent.proc });
		await client.start();

		const steer = withScaledDeadline(() => client.steerSubagent("OmpWorker", "Drop the glob.", { timeoutMs: 6_000 }));

		await expect(steer).rejects.toThrow("Timeout waiting for response to steer_subagent");
	});

	test("resolves whether the message is held for the subagent's next run", async () => {
		const agent = fakeRpcAgent();
		using client = new RpcClient({ spawn: () => agent.proc });
		await client.start();

		const queued = client.steerSubagent("OmpWorker", "Drop the glob.");
		agent.reply(agent.requests[0], { held: false });
		const held = client.steerSubagent("OmpWorker", "Keep the direct path.");
		agent.reply(agent.requests[1], { held: true });

		expect(await Promise.all([queued, held])).toEqual([false, true]);
	});
});
