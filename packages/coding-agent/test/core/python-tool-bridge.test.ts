import { afterAll, describe, expect, it } from "bun:test";
import type { AgentTool, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import * as net from "node:net";
import { isEvalTimeoutControlEvent } from "@oh-my-pi/pi-coding-agent/eval/bridge-timeout";
import {
	disposePyToolBridge,
	ensurePyToolBridge,
	registerPyToolBridge,
} from "@oh-my-pi/pi-coding-agent/eval/py/tool-bridge";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import { INTENT_FIELD } from "@oh-my-pi/pi-wire";
import { runPrelude } from "../eval/py/run-prelude";

const text = (value: string): AgentToolResult => ({ content: [{ type: "text", text: value }] });

function fakeTool(
	name: string,
	execute: (args: unknown) => Promise<AgentToolResult>,
	parameters: object = { type: "object" },
): AgentTool {
	return {
		name,
		label: name,
		description: name,
		parameters,
		execute: (_id: string, args: unknown) => execute(args),
	} as unknown as AgentTool;
}

async function call(body: Record<string, unknown>, token?: string): Promise<Response> {
	const info = await ensurePyToolBridge();
	return await fetch(`${info.url}/v1/tool`, {
		method: "POST",
		headers: { "Content-Type": "application/json", Authorization: `Bearer ${token ?? info.token}` },
		body: JSON.stringify(body),
	});
}

/** Registers `tools` under a fresh session id; returns that id and the unregister hook. */
function register(tools: AgentTool[], emitStatus?: (event: { op: string }) => void) {
	const session = `session-${crypto.randomUUID()}`;
	const toolSession = {
		getToolByName: (name: string) => tools.find(tool => tool.name === name),
	} as unknown as ToolSession;
	const unregister = registerPyToolBridge(session, "run", { toolSession, emitStatus });
	return {
		session,
		unregister,
		callTool: (name: string, args: unknown = {}) => call({ session, run: "run", name, args }),
	};
}

describe("Python tool bridge HTTP server", () => {
	afterAll(async () => {
		await disposePyToolBridge();
	});

	it("dispatches calls to the registered ToolSession and returns the tool value, dropping undeclared intent", async () => {
		const calls: unknown[] = [];
		const { callTool, unregister } = register([
			fakeTool("read", async args => {
				calls.push(args);
				return text("file body");
			}),
		]);
		try {
			const res = await callTool("read", { path: "foo.ts", [INTENT_FIELD]: "caller supplied" });
			expect(res.status).toBe(200);
			expect(await res.json()).toEqual({ ok: true, value: "file body" });
			expect(calls).toEqual([{ path: "foo.ts" }]);
		} finally {
			unregister();
		}
	});

	it("keeps Python defaults out of schema-owned intent parameters", async () => {
		let executions = 0;
		const constrained = fakeTool(
			"constrained",
			async args => {
				executions++;
				if (!isRecord(args)) throw new Error("Expected object arguments");
				return text(String(args.i ?? "omitted"));
			},
			{ type: "object", properties: { i: { type: "string", enum: ["allowed"] } }, additionalProperties: false },
		);
		const info = await ensurePyToolBridge();
		const { session, unregister } = register([constrained]);
		try {
			const code = `print(await tool.constrained())
print(await tool.constrained(i=None))
print(await tool.constrained(i="allowed"))
try:
    await tool.constrained(i="py prelude")
except RuntimeError:
    print("invalid rejected")
else:
    raise AssertionError("Invalid tool-owned intent reached execution")
`;
			const output = await runPrelude(code, {
				PI_TOOL_BRIDGE_URL: info.url,
				PI_TOOL_BRIDGE_TOKEN: info.token,
				PI_TOOL_BRIDGE_SESSION: session,
			});
			expect(output).toBe("omitted\nomitted\nallowed\ninvalid rejected\n");
			expect(executions).toBe(3);
		} finally {
			unregister();
		}
	}, 15_000);

	it("finishes local Python write() only when the bridge reports an inactive run", async () => {
		const tmp = await TempDir.create("@py-write-race-");
		const uncodedServer = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () =>
				Response.json({ ok: false, error: "No active Python tool bridge session: fake:run" }, { status: 200 }),
		});
		const dropServer = net.createServer(socket => {
			socket.once("data", () => socket.destroy());
		});
		const listening = Promise.withResolvers<void>();
		dropServer.listen(0, "127.0.0.1", listening.resolve);
		try {
			await listening.promise;
			const dropAddress = dropServer.address();
			if (!dropAddress || typeof dropAddress === "string") throw new Error("Expected TCP address");

			const info = await ensurePyToolBridge();
			const { session, unregister } = register([]);
			unregister();

			const lateFile = tmp.join("late.txt");
			await runPrelude(`write(${JSON.stringify(lateFile)}, "late")`, {
				PI_TOOL_BRIDGE_URL: info.url,
				PI_TOOL_BRIDGE_TOKEN: info.token,
				PI_TOOL_BRIDGE_SESSION: session,
			});
			expect(await Bun.file(lateFile).text()).toBe("late");

			const uncodedFile = tmp.join("uncoded.txt");
			const uncodedOut = await runPrelude(
				[
					"try:",
					`    write(${JSON.stringify(uncodedFile)}, "nope")`,
					"except RuntimeError as exc:",
					'    print("raised:", exc)',
				].join("\n"),
				{
					PI_TOOL_BRIDGE_URL: uncodedServer.url.toString(),
					PI_TOOL_BRIDGE_TOKEN: "test-token",
					PI_TOOL_BRIDGE_SESSION: "test-session",
				},
			);
			expect(uncodedOut).toBe("raised: No active Python tool bridge session: fake:run\n");
			expect(await Bun.file(uncodedFile).exists()).toBe(false);

			const droppedFile = tmp.join("dropped.txt");
			const droppedOut = await runPrelude(
				[
					"try:",
					`    write(${JSON.stringify(droppedFile)}, "nope")`,
					"except OSError as exc:",
					'    print("transport:", type(exc).__name__)',
				].join("\n"),
				{
					PI_TOOL_BRIDGE_URL: `http://127.0.0.1:${dropAddress.port}`,
					PI_TOOL_BRIDGE_TOKEN: "test-token",
					PI_TOOL_BRIDGE_SESSION: "test-session",
				},
			);
			expect(droppedOut).toStartWith("transport: ");
			expect(await Bun.file(droppedFile).exists()).toBe(false);
		} finally {
			uncodedServer.stop(true);
			dropServer.close();
			tmp.removeSync();
		}
	}, 15_000);

	it("returns ok=false for an unknown session, a throwing tool, and yield (which never executes)", async () => {
		const missing = await call({ session: "missing", run: "run-missing", name: "read", args: {} });
		expect(missing.status).toBe(200);
		expect(await missing.json()).toMatchObject({ ok: false, error: expect.any(String) });

		let yielded = false;
		const { callTool, unregister } = register([
			fakeTool("boom", async () => {
				throw new Error("kapow");
			}),
			fakeTool("yield", async () => {
				yielded = true;
				return text("Result submitted.");
			}),
		]);
		try {
			expect(await (await callTool("boom")).json()).toEqual({ ok: false, error: "kapow" });
			expect(await (await callTool("yield", { data: { result: "done" } })).json()).toMatchObject({
				ok: false,
				error: expect.stringContaining("call the direct `yield` tool"),
			});
			expect(yielded).toBe(false);
		} finally {
			unregister();
		}
	});

	it("rejects a bad bearer token with 403 and a body missing required fields with 400", async () => {
		expect((await call({ session: "anything", run: "run-anything", name: "read", args: {} }, "wrong")).status).toBe(
			403,
		);
		expect((await call({ name: "read" })).status).toBe(400);
	});

	it("invokes emitStatus alongside the tool result", async () => {
		const statusEvents: Array<{ op: string }> = [];
		const { callTool, unregister } = register([fakeTool("read", async () => text("abc"))], event =>
			statusEvents.push(event),
		);
		try {
			expect((await callTool("read", { path: "foo.ts" })).status).toBe(200);
			// Timeout pause/resume control events surround the tool's own status.
			expect(statusEvents.filter(event => !isEvalTimeoutControlEvent(event)).map(event => event.op)).toEqual([
				"read",
			]);
		} finally {
			unregister();
		}
	});

	it("force-stops with an in-flight response without an unhandled socket rejection", async () => {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const { callTool, unregister } = register([
			fakeTool("slow", async () => {
				started.resolve();
				await release.promise;
				return text("done");
			}),
		]);
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on("unhandledRejection", onUnhandled);
		try {
			const response = callTool("slow").then(
				res => res.text(),
				() => undefined,
			);
			await started.promise;
			const stopping = disposePyToolBridge();
			await Promise.resolve();
			release.resolve();
			await stopping;
			await response;
			const nextTurn = Promise.withResolvers<void>();
			setImmediate(nextTurn.resolve);
			await nextTurn.promise;
			expect(unhandled).toEqual([]);
		} finally {
			release.resolve();
			unregister();
			process.off("unhandledRejection", onUnhandled);
			await disposePyToolBridge();
		}
	});
});
