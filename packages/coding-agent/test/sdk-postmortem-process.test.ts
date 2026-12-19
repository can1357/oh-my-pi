import { afterEach, describe, expect, it, vi } from "bun:test";
import { postmortem } from "@oh-my-pi/pi-utils";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

/** Runs `source` in a child Bun process, standing in for an embedding host; returns its exit code and stdout. */
async function runHost(source: string) {
	const child = Bun.spawn([process.execPath, "-e", source], { stdout: "pipe", stderr: "pipe" });
	const [exitCode, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);
	return { exitCode, stdout };
}

describe("SDK import process ownership", () => {
	it.skipIf(process.platform === "win32")("lets the embedding host finish its SIGTERM shutdown", async () => {
		// Real signal delivery and an asynchronous stop must overlap the installed handler's exit.
		const result = await runHost(`
			process.on("SIGTERM", async () => {
				await Bun.sleep(100);
				process.stdout.write("host stopped cleanly\\n");
				process.exit(0);
			});
			// Dynamic import tests the host's process listener before the SDK dependency graph evaluates.
			await import("@oh-my-pi/pi-catalog");
			process.kill(process.pid, "SIGTERM");
		`);
		expect(result).toEqual({ exitCode: 0, stdout: expect.stringContaining("host stopped cleanly") });
	});

	it("still runs registered cleanup when the embedding host exits", async () => {
		const result = await runHost(`
			const { postmortem } = await import("@oh-my-pi/pi-utils");
			postmortem.register("host-probe", () => process.stdout.write("cleanup ran\\n"));
			process.exit(0);
		`);
		expect(result).toEqual({ exitCode: 0, stdout: expect.stringContaining("cleanup ran") });
	});
});

// Issue #15386: postmortem callbacks are process-global, so any registration a session leaves behind after dispose()
// pins its closure (and the whole AgentSession graph) for the life of the process.
describe("createAgentSession dispose releases postmortem registrations", () => {
	afterEach(() => vi.restoreAllMocks());

	it("does not accumulate registrations across create/dispose cycles of MCP-owning sessions", async () => {
		await using kit = new LeanSessionKit("pi-sdk-dispose-postmortem-");
		// Registration id → live (uncancelled) count. Process-singleton cleanups (ssh, python kernels) register once
		// and stay; per-session ones must not.
		const live = new Map<string, number>();
		const register = postmortem.register;
		vi.spyOn(postmortem, "register").mockImplementation((id, callback, options) => {
			const cancel = register(id, callback, options);
			live.set(id, (live.get(id) ?? 0) + 1);
			let cancelled = false;
			return () => {
				if (!cancelled) {
					cancelled = true;
					const count = live.get(id)! - 1;
					if (count > 0) live.set(id, count);
					else live.delete(id);
				}
				cancel();
			};
		});
		const cycle = async () => {
			const session = await kit.start({ hasUI: true, bindProcessState: false, enableMCP: true });
			await session.dispose();
		};

		await cycle();
		await cycle();
		await cycle();
		// Process singletons (ssh, python kernels, the local MCP host) register once and stay. A per-session
		// registration left behind adds an unknown id or grows a count.
		const singletons: Record<string, true> = {
			"ssh-cleanup": true,
			"python-cleanup": true,
			"mcp-local-host": true,
		};
		expect([...live].filter(([id, count]) => count > 1 || singletons[id] !== true)).toEqual([]);
	});
});
