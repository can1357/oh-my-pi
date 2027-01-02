import { expect, it } from "bun:test";
import * as path from "node:path";
import { type RpcAgentProcess, RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { TempDir } from "@oh-my-pi/pi-utils";

/** A client over the scripted RPC agent; `defaultOn` lists the modes the fixture's settings turn on. */
function clientFor(directory: string, defaultOn: string[] = []): RpcClient {
	return new RpcClient({
		command: [
			process.execPath,
			path.join(import.meta.dir, "..", "fixtures", "fork-rpc-agent.ts"),
			directory,
			defaultOn.join(","),
		],
		cwd: directory,
		env: { PI_CODING_AGENT_DIR: directory, PI_NO_TITLE: "1" },
	});
}

it("get_state reports an advisor that settings turn on by default, and follows /advisor off", async () => {
	using dir = TempDir.createSync("omp-rpc-advisor-state-");
	const client = clientFor(dir.path(), ["advisor"]);
	try {
		await client.start();
		const on = await client.getState();
		expect(on.advisorEnabled).toBe(true);
		expect(on.advisors).toMatchObject([{ status: "running", reviewing: false }]);
		// Only provider and id: transport fields such as credential headers stay off the wire.
		expect(on.advisors[0]?.model).toEqual({ provider: "anthropic", id: "claude-sonnet-4-5" });

		await client.promptAndWait("/advisor off");
		expect(await client.getState()).toMatchObject({ advisorEnabled: false, advisors: [] });
	} finally {
		await client.stop();
	}
}, 30_000);

it("get_state keeps an advisor without a live runtime in the roster, without a model", async () => {
	using dir = TempDir.createSync("omp-rpc-advisor-state-no-model-");
	const client = clientFor(dir.path(), ["advisor-no-model"]);
	try {
		await client.start();
		const state = await client.getState();
		expect(state.advisorEnabled).toBe(true);
		expect(state.advisors).toEqual([{ name: expect.any(String), status: "no_model", reviewing: false }]);
	} finally {
		await client.stop();
	}
}, 30_000);

it("reads a host that predates the advisor fields as no advisor", async () => {
	const exited = Promise.withResolvers<number>();
	const encoder = new TextEncoder();
	let output!: ReadableStreamDefaultController<Uint8Array>;
	const emit = (frame: unknown) => output.enqueue(encoder.encode(`${JSON.stringify(frame)}\n`));
	const proc: RpcAgentProcess = {
		stdin: {
			write(data) {
				const request = JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data)) as {
					id: string;
					type: string;
				};
				// An older host answers get_state without `advisorEnabled` or `advisors`.
				queueMicrotask(() =>
					emit({ type: "response", id: request.id, command: request.type, success: true, data: {} }),
				);
				return 0;
			},
		},
		stdout: new ReadableStream<Uint8Array>({
			start(controller) {
				output = controller;
				emit({ type: "ready" });
			},
		}),
		peekStderr: () => "",
		kill: () => exited.resolve(0),
		exited: exited.promise,
	};
	const client = new RpcClient({ spawn: () => proc });
	await client.start();
	using _client = client;
	expect(await client.getState()).toMatchObject({ advisorEnabled: false, advisors: [] });
});

it("get_state reports no advisor when settings leave it off", async () => {
	using dir = TempDir.createSync("omp-rpc-advisor-state-off-");
	const client = clientFor(dir.path());
	try {
		await client.start();
		expect(await client.getState()).toMatchObject({ advisorEnabled: false, advisors: [] });
	} finally {
		await client.stop();
	}
}, 30_000);
