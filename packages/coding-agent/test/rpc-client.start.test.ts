import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { type RpcAgentProcess, RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";

describe("RpcClient.start", () => {
	test("rejects when RPC process exits immediately", async () => {
		using client = new RpcClient({
			command: [process.execPath, path.join(import.meta.dir, "..", "src", "cli.ts")],
			cwd: path.join(import.meta.dir, ".."),
			provider: "__missing_provider__",
			model: "claude-sonnet-4-5",
			env: { PI_NO_TITLE: "1" },
		});

		await expect(client.start()).rejects.toThrow(/Unknown provider.*__missing_provider__/);
	});
	test("launcher builder receives the complete agent argv", async () => {
		let received: string[] | undefined;
		using client = new RpcClient({
			command: args => {
				received = args;
				return [process.execPath, "--eval", "process.exit(1)"];
			},
			provider: "openrouter",
			model: "example/model",
			args: ["--no-session"],
		});

		await expect(client.start()).rejects.toThrow(/exited with code 1/);
		expect(received).toEqual([
			"--mode",
			"rpc",
			"--provider",
			"openrouter",
			"--model",
			"example/model",
			"--no-session",
		]);
	});
});

function fakeAgent(overrides: Partial<RpcAgentProcess> = {}) {
	const exited = Promise.withResolvers<number>();
	const encoder = new TextEncoder();
	let stdout!: ReadableStreamDefaultController<Uint8Array>;
	const written: string[] = [];
	const emit = (frame: object) => stdout.enqueue(encoder.encode(`${JSON.stringify(frame)}\n`));
	const proc: RpcAgentProcess = {
		stdin: { write: (data: string) => written.push(data) },
		stdout: new ReadableStream<Uint8Array>({
			start(controller) {
				stdout = controller;
				emit({ type: "ready" });
			},
		}),
		peekStderr: () => "",
		kill: () => exited.resolve(0),
		exited: exited.promise,
		...overrides,
	};
	const client = new RpcClient({ spawn: () => proc });
	return { client, emit, written, exited: exited.promise };
}

async function nextTurn() {
	const turn = Promise.withResolvers<void>();
	setImmediate(turn.resolve);
	await turn.promise;
}

async function withoutUnhandled(run: () => Promise<void>) {
	const unhandled: unknown[] = [];
	const onUnhandled = (reason: unknown) => unhandled.push(reason);
	process.on("unhandledRejection", onUnhandled);
	try {
		await run();
		await nextTurn();
		expect(unhandled).toEqual([]);
	} finally {
		process.off("unhandledRejection", onUnhandled);
	}
}

describe("RpcClient stdin failures", () => {
	test.each(["flush", "kill"] as const)("stops after a broken pipe even if %s throws", async failure => {
		const stdin = {
			write: () => Promise.reject(new Error("EPIPE")),
			flush: () => {
				if (failure === "flush") throw new Error("flush failed");
			},
		};
		const agent = fakeAgent(
			failure === "flush"
				? { stdin }
				: {
						stdin,
						kill: () => {
							throw new Error("kill failed");
						},
					},
		);
		using client = agent.client;
		await client.start();
		await withoutUnhandled(async () => {
			await expect(client.getState()).rejects.toThrow(failure === "flush" ? "flush failed" : "EPIPE");
			if (failure === "flush") expect(await agent.exited).toBe(0);
			await expect(client.getState()).rejects.toThrow("Client not started");
		});
	});

	test("rejects a non-serializable command without killing a healthy agent", async () => {
		let killed = false;
		const done = Promise.withResolvers<number>();
		const agent = fakeAgent({
			exited: done.promise,
			kill: () => {
				killed = true;
				done.resolve(0);
			},
		});
		using client = agent.client;
		await client.start();
		await expect(client.goal("create", { tokenBudget: 1n as unknown as number })).rejects.toThrow(TypeError);
		expect(killed).toBe(false);
	});

	test("drops a manual login code that arrives after the client stopped", async () => {
		const agent = fakeAgent();
		using client = agent.client;
		await client.start();
		const code = Promise.withResolvers<string>();
		const prompted = Promise.withResolvers<void>();
		const login = client.login("test-provider", {
			onManualCodeInput: () => {
				prompted.resolve();
				return code.promise;
			},
		});
		agent.emit({ type: "extension_ui_request", id: "ui_1", method: "input", title: "Paste code" });
		await prompted.promise;
		await withoutUnhandled(async () => {
			await client.stop();
			await expect(login).rejects.toThrow("Client stopped");
			const writesBefore = agent.written.length;
			code.resolve("pasted-code");
			await nextTurn();
			expect(agent.written.length).toBe(writesBefore);
		});
	});

	test("does not route a concurrent secret extension prompt to the login callback", async () => {
		const agent = fakeAgent();
		using client = agent.client;
		await client.start();
		const manualPrompts: string[] = [];
		const login = client.login("test-provider", {
			onManualCodeInput: ({ title }) => {
				manualPrompts.push(title);
				return "oauth-code";
			},
		});
		const input = { type: "extension_ui_request", method: "input" };
		agent.emit({ ...input, id: "ui_secret", title: "Enter API key", secret: true });
		agent.emit({ ...input, id: "ui_oauth", title: "Paste authorization code" });
		await nextTurn();
		expect(manualPrompts).toEqual(["Paste authorization code"]);
		const responses = agent.written
			.map(line => JSON.parse(line))
			.filter(frame => frame.type === "extension_ui_response");
		expect(responses).toEqual([{ type: "extension_ui_response", id: "ui_oauth", value: "oauth-code" }]);
		await client.stop();
		await expect(login).rejects.toThrow("Client stopped");
	});
});
