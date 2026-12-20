import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	Shell,
	type ShellCommandRequest,
	type ShellCommandResult,
	type ShellRunOptions,
	shellReservedCommandNames,
} from "../native/index.js";
import { useTempDirs } from "./helpers/tnatives1";

type Handler = (request: ShellCommandRequest) => Promise<ShellCommandResult>;

const tempDir = useTempDirs();
const ok = (stdout: string): ShellCommandResult => ({ stdout, stderr: "", exitCode: 0 });
const never = () => new Promise<ShellCommandResult>(() => {});

async function run(
	shell: Shell,
	command: string,
	commands?: { names: string[]; handler: Handler },
	options: Omit<ShellRunOptions, "command" | "commands"> = {},
) {
	let output = "";
	const result = await shell.run({ command, commands, ...options }, (error, chunk) => {
		if (error) throw error;
		output += chunk;
	});
	return { result, output };
}

describe("Shell session commands", () => {
	it("passes name, argv, cwd and dash-requested stdin through the handler", async () => {
		const cwd = path.join(tempDir("pi-shell-commands-"), "nested");
		await fs.mkdir(cwd);
		const requests: ShellCommandRequest[] = [];
		const { result, output } = await run(
			new Shell(),
			"printf payload | probe read - | tr a-z A-Z; printf 'a\\nb\\n' | while read -r l; do probe \"$l\"; done",
			{
				names: ["probe"],
				handler: async request => {
					requests.push(request);
					await Promise.resolve();
					return ok(`${request.stdin}:${request.argv.join(",")}\n`);
				},
			},
			{ cwd },
		);
		expect(result.exitCode).toBe(0);
		expect(output).toBe("PAYLOAD:READ,-\n:a\n:b\n");
		expect(requests.map(request => [request.name, request.stdin])).toEqual([
			["probe", "payload"],
			["probe", ""],
			["probe", ""],
		]);
		for (const request of requests) expect(await fs.realpath(request.cwd)).toBe(await fs.realpath(cwd));
	});

	it("routes every command of a pipeline to the handler", async () => {
		const requests: ShellCommandRequest[] = [];
		const { result, output } = await run(new Shell(), "upper hello | wrap -", {
			names: ["upper", "wrap"],
			handler: async request => {
				requests.push(request);
				return ok(
					request.name === "upper"
						? `${request.argv.join(" ").toUpperCase()}\n`
						: `[${request.stdin.trimEnd()}]\n`,
				);
			},
		});
		expect(result.exitCode).toBe(0);
		expect(output).toBe("[HELLO]\n");
		expect(requests.map(request => [request.name, request.argv])).toEqual([
			["upper", ["hello"]],
			["wrap", ["-"]],
		]);
	});

	it("reaches the handler even when an earlier run defined a function of the same name", async () => {
		const shell = new Shell();
		expect((await run(shell, "github() { echo function; }")).result.exitCode).toBe(0);
		let calls = 0;
		const { result, output } = await run(shell, "github pr_view", {
			names: ["github"],
			handler: async request => {
				calls++;
				return ok(`tool:${request.argv.join(",")}\n`);
			},
		});
		expect(result.exitCode).toBe(0);
		expect(output).toBe("tool:pr_view\n");
		expect(calls).toBe(1);
	});

	it("maps out-of-range statuses to 255 and rejections, throws and malformed replies to status 1", async () => {
		const shell = new Shell();
		const probe = async (handler: Handler) =>
			(await run(shell, 'probe 2>&1; echo "s=$?"', { names: ["probe"], handler })).output;

		expect(await probe(async () => ({ stdout: "partial\n", stderr: "diag\n", exitCode: 300 }))).toBe(
			"partial\ndiag\ns=255\n",
		);
		expect(
			await probe(async () => {
				await Promise.resolve();
				throw new Error("js handler rejected");
			}),
		).toBe("probe: js handler rejected\ns=1\n");
		for (const handler of [
			() => {
				throw new Error("sync throw");
			},
			async () => JSON.parse('{"stdout":1}'),
		]) {
			const output = await probe(handler);
			expect(output).toStartWith("probe: ");
			expect(output).toEndWith("s=1\n");
		}
	});

	it("never reaches the handler for reserved names", async () => {
		const reserved = shellReservedCommandNames();
		for (const name of ["cd", "echo", "grep", "timeout", "if"]) expect(reserved).toContain(name);
		expect(reserved).not.toContain("omp_unused_command_name");

		let calls = 0;
		const { result, output } = await run(new Shell(), "echo hi; github", {
			names: ["echo", "github"],
			handler: async request => {
				calls++;
				return ok(`${request.name}\n`);
			},
		});
		expect(result.exitCode).toBe(0);
		expect(output).toBe("hi\ngithub\n");
		expect(calls).toBe(1);
	});

	it("keeps a run's commands for the background jobs it leaves, never for later runs", async () => {
		const root = tempDir("pi-shell-commands-");
		const go = `'${path.join(root, "go")}'`;
		const late = `'${path.join(root, "late")}'`;
		const shell = new Shell();
		const first = await run(
			shell,
			`{ while [ ! -e ${go} ]; do sleep 0.01; done; omp_probe late > ${late} 2>&1; echo "status=$?" >> ${late}; } & printf done`,
			{ names: ["omp_probe"], handler: async request => ok(`${request.argv.join(",")}\n`) },
		);
		expect(first.output).toBe("done");

		const second = await run(
			shell,
			`omp_probe 2>/dev/null; echo "fg=$?"; touch ${go}; while ! grep -q status ${late} 2>/dev/null; do sleep 0.01; done; cat ${late}`,
		);
		expect(second.result.exitCode).toBe(0);
		expect(second.output).toBe("fg=127\nlate\nstatus=0\n");
	});

	it("cancels a pending call on timeout and serves the next run", async () => {
		const shell = new Shell();
		const timedOut = await run(shell, "probe pending", { names: ["probe"], handler: never }, { timeoutMs: 50 });
		expect(timedOut.result.timedOut).toBeTrue();
		expect(timedOut.result.exitCode).toBeUndefined();

		const after = await run(shell, "probe after", { names: ["probe"], handler: async () => ok("after") });
		expect(after.result.exitCode).toBe(0);
		expect(after.output).toBe("after");
	});

	it("does not abort a command signal after the handler returns successfully", async () => {
		const shell = new Shell();
		let aborted = false;
		const second = Promise.withResolvers<boolean>();
		const { result, output } = await run(shell, "{ probe one; probe two; } & echo started", {
			names: ["probe"],
			handler: async request => {
				if (request.argv[0] === "one") {
					request.signal.addEventListener("abort", () => {
						aborted = true;
					});
					return ok("one\n");
				}
				// The first command's task has been dropped. Give its cancel notice a turn to arrive.
				await new Promise(resolve => setImmediate(resolve));
				await new Promise(resolve => setImmediate(resolve));
				second.resolve(aborted);
				return ok("two\n");
			},
		});
		expect(result.exitCode).toBe(0);
		expect(output).toContain("started");
		expect(await second.promise).toBe(false);
		await new Promise(resolve => setImmediate(resolve));
		expect(aborted).toBe(false);
	});

	it("aborts a command signal when the shell abandons the call", async () => {
		const started = Promise.withResolvers<void>();
		let aborted = false;
		const active = run(
			new Shell(),
			"probe pending",
			{
				names: ["probe"],
				handler: request => {
					request.signal.addEventListener("abort", () => {
						aborted = true;
					});
					started.resolve();
					return never();
				},
			},
			{ timeoutMs: 50 },
		);
		await started.promise;
		const { result } = await active;
		expect(result.timedOut).toBeTrue();
		await new Promise(resolve => setImmediate(resolve));
		await new Promise(resolve => setImmediate(resolve));
		expect(aborted).toBe(true);
	});

	it("cancels a pending call when the run's signal aborts", async () => {
		const controller = new AbortController();
		const started = Promise.withResolvers<void>();
		const handler = () => {
			started.resolve();
			return never();
		};
		const active = run(new Shell(), "probe pending", { names: ["probe"], handler }, { signal: controller.signal });
		await started.promise;
		controller.abort();
		const { result } = await active;
		expect(result.cancelled).toBeTrue();
		expect(result.exitCode).toBeUndefined();
	});
});
