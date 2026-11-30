import { afterAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentTool, AgentToolResult } from "@oh-my-pi/pi-agent-core";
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

function toolSessionOf(tools: AgentTool[]): ToolSession {
	return { getToolByName: (name: string) => tools.find(tool => tool.name === name) } as unknown as ToolSession;
}

/** Registers `tools` under a fresh session id; returns that id and the unregister hook. */
function register(tools: AgentTool[], emitStatus?: (event: { op: string }) => void) {
	const session = `session-${crypto.randomUUID()}`;
	const toolSession = toolSessionOf(tools);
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

	describe.skipIf(process.platform === "win32")("Unix-socket bridge restart", () => {
		async function postUnix(info: { url: string; token: string }, body: Record<string, unknown>): Promise<unknown> {
			const res = await fetch("http://localhost/v1/tool", {
				unix: info.url.slice("unix:".length),
				method: "POST",
				headers: { "Content-Type": "application/json", Authorization: `Bearer ${info.token}` },
				body: JSON.stringify(body),
			});
			return await res.json();
		}

		function textSession(name: string, value: string): ToolSession {
			return toolSessionOf([fakeTool(name, async () => text(value))]);
		}

		it("replaces a bridge whose socket file was deleted, keeping its path and token", async () => {
			using dir = TempDir.createSync("@omp-py-bridge-sock-");
			const first = await ensurePyToolBridge(dir.path());
			const socketPath = first.url.slice("unix:".length);
			// A contained `rm -rf "$TMPDIR"/*`: the socket directory is writable from inside the sandbox.
			fs.rmSync(socketPath);
			const unregister = registerPyToolBridge("unix-session", "run-unix", {
				toolSession: textSession("read", "after restart"),
			});
			try {
				const info = await ensurePyToolBridge(dir.path());
				expect(info).not.toBe(first);
				expect(info.url).toBe(first.url);
				expect(info.token).toBe(first.token);
				expect(fs.lstatSync(socketPath).isSocket()).toBe(true);
				expect(await postUnix(info, { session: "unix-session", run: "run-unix", name: "read", args: {} })).toEqual({
					ok: true,
					value: "after restart",
				});
				// An intact socket keeps the running server.
				expect(await ensurePyToolBridge(dir.path())).toBe(info);
			} finally {
				unregister();
				await disposePyToolBridge();
			}
		});

		it("gives concurrent callers after a socket deletion one replacement", async () => {
			using dir = TempDir.createSync("@omp-py-bridge-sock-");
			const first = await ensurePyToolBridge(dir.path());
			fs.rmSync(first.url.slice("unix:".length));
			const unregister = registerPyToolBridge("unix-concurrent", "run-concurrent", {
				toolSession: textSession("read", "shared"),
			});
			try {
				const [a, b] = await Promise.all([ensurePyToolBridge(dir.path()), ensurePyToolBridge(dir.path())]);
				expect(a).toBe(b);
				expect(a).not.toBe(first);
				expect(
					await postUnix(a, { session: "unix-concurrent", run: "run-concurrent", name: "read", args: {} }),
				).toEqual({ ok: true, value: "shared" });
			} finally {
				unregister();
				await disposePyToolBridge();
			}
		});

		it("recovers when a directory replaced the socket file", async () => {
			using dir = TempDir.createSync("@omp-py-bridge-sock-");
			const first = await ensurePyToolBridge(dir.path());
			const socketPath = first.url.slice("unix:".length);
			fs.rmSync(socketPath);
			fs.mkdirSync(path.join(socketPath, "inner"), { recursive: true });
			const unregister = registerPyToolBridge("unix-dir", "run-dir", {
				toolSession: textSession("read", "recovered"),
			});
			try {
				const info = await ensurePyToolBridge(dir.path());
				expect(fs.lstatSync(socketPath).isSocket()).toBe(true);
				expect(await postUnix(info, { session: "unix-dir", run: "run-dir", name: "read", args: {} })).toEqual({
					ok: true,
					value: "recovered",
				});
			} finally {
				unregister();
				await disposePyToolBridge();
			}
		});

		it("lets a call in flight on the replaced bridge finish", async () => {
			using dir = TempDir.createSync("@omp-py-bridge-sock-");
			const started = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const slow = {
				name: "slow",
				label: "slow",
				description: "slow",
				parameters: { type: "object" },
				async execute(): Promise<AgentToolResult> {
					started.resolve();
					await release.promise;
					return { content: [{ type: "text", text: "done" }] };
				},
			} as unknown as AgentTool;
			const unregister = registerPyToolBridge("unix-inflight", "run-inflight", {
				toolSession: toolSessionOf([slow]),
			});
			try {
				const first = await ensurePyToolBridge(dir.path());
				const inFlight = postUnix(first, { session: "unix-inflight", run: "run-inflight", name: "slow", args: {} });
				await started.promise;
				fs.rmSync(first.url.slice("unix:".length));
				const info = await ensurePyToolBridge(dir.path());
				release.resolve();
				expect(await inFlight).toEqual({ ok: true, value: "done" });
				// Retiring the old server leaves the replacement's socket in place.
				expect(fs.lstatSync(first.url.slice("unix:".length)).isSocket()).toBe(true);
				expect(
					await postUnix(info, { session: "unix-inflight", run: "run-inflight", name: "slow", args: {} }),
				).toEqual({ ok: true, value: "done" });
			} finally {
				release.resolve();
				unregister();
				await disposePyToolBridge();
			}
		});
	});
});
