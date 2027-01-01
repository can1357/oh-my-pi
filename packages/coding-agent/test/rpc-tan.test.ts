import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import type { SubagentLifecyclePayload } from "@oh-my-pi/pi-coding-agent/task/types";
import { isRecord, removeWithRetries, withTimeout } from "@oh-my-pi/pi-utils";

/** A 1x1 PNG. */
const PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhWmjnwAAAABJRU5ErkJggg==";

/** Collects what matches and resolves once `count` of it has arrived. */
function collector<T>(label: string) {
	const items: T[] = [];
	const waiters: { count: number; resolve: (items: T[]) => void }[] = [];
	return {
		items,
		push(item: T) {
			items.push(item);
			for (const waiter of waiters) if (items.length >= waiter.count) waiter.resolve(items);
		},
		take(count: number): Promise<T[]> {
			if (items.length >= count) return Promise.resolve(items);
			const waiter = Promise.withResolvers<T[]>();
			waiters.push({ count, resolve: waiter.resolve });
			return withTimeout(waiter.promise, 15_000, `Timed out waiting for ${count} ${label}`);
		},
	};
}

const FIXTURE = [process.execPath, path.join(import.meta.dir, "fixtures", "tan-rpc-agent.ts")];
const REFUSAL = "/tan was not started: it was cancelled, or the session changed.";
const PLAN_REFUSAL = "/tan is not available in plan mode.";

interface TanRow {
	customType: "background-tan-dispatch" | "tan-result";
	agentId: string;
	work: string;
	report?: string;
	failed?: boolean;
}

/** The tan row a message shows the user, with the details it carries checked; `undefined` for any other message. */
function tanRow(message: AgentMessage): TanRow | undefined {
	if (message.role !== "custom" || !message.display) return undefined;
	const { customType } = message;
	const details: unknown = message.details;
	if (customType !== "background-tan-dispatch" && customType !== "tan-result") return undefined;
	if (!isRecord(details)) throw new Error(`${customType} carries no details`);
	const { agentId, work, report, failed } = details;
	if (typeof agentId !== "string" || typeof work !== "string") throw new Error(`${customType} names no agent or work`);
	if (customType === "background-tan-dispatch") return { customType, agentId, work };
	if (typeof report !== "string" || typeof failed !== "boolean") throw new Error("tan-result carries no outcome");
	return { customType, agentId, work, report, failed };
}

describe("RPC /tan", () => {
	let client: RpcClient | undefined;
	let directory: string | undefined;

	afterEach(async () => {
		await client?.stop();
		client = undefined;
		if (directory) await removeWithRetries(directory);
		directory = undefined;
	});

	/** Sends `commands`, closes stdin, and returns every frame written until the process exits. */
	async function runToEnd(commands: object[], env: Record<string, string>): Promise<Record<string, unknown>[]> {
		directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-tan-"));
		const child = Bun.spawn(FIXTURE, {
			cwd: directory,
			env: { ...process.env, PI_CODING_AGENT_DIR: directory, PI_NO_TITLE: "1", ...env },
			stdin: new Blob([commands.map(command => `${JSON.stringify(command)}\n`).join("")]),
			stdout: "pipe",
			stderr: "ignore",
			timeout: 20_000,
		});
		const lines = (await new Response(child.stdout).text()).split("\n").filter(Boolean);
		return lines.map(line => JSON.parse(line)).filter(isRecord);
	}

	async function start(env: Record<string, string> = {}) {
		directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-tan-"));
		const rpc = new RpcClient({
			command: FIXTURE,
			cwd: directory,
			env: { PI_CODING_AGENT_DIR: directory, PI_NO_TITLE: "1", ...env },
		});
		client = rpc;
		await rpc.start();
		await rpc.setSubagentSubscription("progress");

		const lifecycle = collector<SubagentLifecyclePayload>("lifecycle frames");
		const errors = collector<string>("tan errors");
		const rows = collector<TanRow>("tan rows");
		rpc.onSubagentLifecycle(payload => lifecycle.push(payload));
		rpc.onSessionEvent(event => {
			if (event.type === "notice" && event.source === "tan") errors.push(event.message);
			const row = event.type === "message_end" ? tanRow(event.message) : undefined;
			if (row) rows.push(row);
		});
		return { rpc, lifecycle, errors, rows };
	}

	const statuses = (frames: SubagentLifecyclePayload[]) => frames.map(frame => frame.status).sort();

	test("lists /tan and reports a finished run through subagent frames and transcript rows", async () => {
		const { rpc, lifecycle, rows } = await start();
		const listed = (await rpc.getAvailableCommands()).find(command => command.name === "tan");
		expect(listed?.source).toBe("builtin");

		await rpc.prompt("/tan write the notes");
		const [started, settled] = await lifecycle.take(2);
		expect(started).toMatchObject({ agent: "tan", status: "started", detached: true });
		expect(settled).toMatchObject({ id: started!.id, status: "completed" });

		const [dispatch, result] = await rows.take(2);
		expect(dispatch).toEqual({
			customType: "background-tan-dispatch",
			agentId: started!.id,
			work: "write the notes",
		});
		expect(result).toEqual({
			customType: "tan-result",
			agentId: started!.id,
			work: "write the notes",
			report: "Report.",
			failed: false,
		});
		// A host reloading the transcript reads the same rows.
		expect((await rpc.getMessages()).filter(message => tanRow(message))).toHaveLength(2);
	}, 30_000);

	test("runs two tans beside a streaming main turn, passing images to the clone", async () => {
		const { rpc, lifecycle, rows } = await start();
		await rpc.prompt("slow main");
		await rpc.prompt("/tan first", [{ type: "image", data: PIXEL, mimeType: "image/png" }]);
		await rpc.prompt("/tan second");

		const frames = await lifecycle.take(4);
		expect(statuses(frames)).toEqual(["completed", "completed", "started", "started"]);
		expect(new Set(frames.map(frame => frame.id)).size).toBe(2);
		expect((await rpc.getState()).isStreaming).toBe(true);

		await rpc.abort();
		const reports = (await rows.take(4))
			.filter(row => row.customType === "tan-result")
			.map(row => [row.work, row.report]);
		expect(reports.sort()).toEqual([
			["first", "Report with image."],
			["second", "Report."],
		]);
	}, 30_000);

	test("reports a failed run, and cancel_subagent stops a running one", async () => {
		const { rpc, lifecycle, rows } = await start();
		await rpc.prompt("/tan fail please");
		expect((await lifecycle.take(2))[1]?.status).toBe("failed");
		await rows.take(2);

		await rpc.prompt("/tan slow work");
		const running = (await lifecycle.take(3))[2]!;
		expect(running.status).toBe("started");
		expect(await rpc.cancelSubagent(running.id)).toBe(true);
		expect((await lifecycle.take(4))[3]).toMatchObject({ id: running.id, status: "aborted" });
	}, 30_000);

	test("says why it did not dispatch, without a model turn", async () => {
		const { rpc, lifecycle, errors } = await start({ TAN_RPC_IN_MEMORY: "1" });
		await rpc.prompt("/tan write the notes");
		expect(await errors.take(1)).toEqual(["/tan requires a persisted session."]);
		expect(lifecycle.items).toEqual([]);
		expect(await rpc.getMessages()).toEqual([]);
	}, 30_000);

	test("keeps taking commands while naming, and never starts after an abort, a clear or a session change", async () => {
		const { rpc, lifecycle, errors, rows } = await start();
		await rpc.prompt("/tan held name one");
		// Answered while the tan is still being named: the input queue is free.
		expect((await rpc.getState()).isStreaming).toBe(false);
		await rpc.abort();
		expect(await errors.take(1)).toEqual([REFUSAL]);

		// A clear keeps the session file, so only the input fence can take this one back.
		await rpc.prompt("/tan held name two");
		await rpc.clearContext();
		await rpc.prompt("/tan held name three");
		await rpc.newSession();
		await rpc.prompt("/tantest-release-name");
		expect(await errors.take(3)).toEqual([REFUSAL, REFUSAL, REFUSAL]);
		expect(lifecycle.items).toEqual([]);
		expect(rows.items).toEqual([]);
		expect(await rpc.getMessages()).toEqual([]);
	}, 30_000);

	test("never starts when its name resolves inside a session change", async () => {
		const { rpc, lifecycle, errors } = await start({ TAN_RPC_HOLD_SWITCH: "1" });
		await rpc.prompt("/tan held name");
		await rpc.newSession();
		expect(await errors.take(1)).toEqual([REFUSAL]);
		expect(lifecycle.items).toEqual([]);
		// The fork made for it is gone: no transcript is left nested under its parent's.
		const nested = new Bun.Glob("sessions/*/**/*.jsonl").scan({ cwd: directory! });
		expect(await Array.fromAsync(nested)).toEqual([]);
	}, 30_000);

	test("never starts once stdin closed, while accepted commands still drain", async () => {
		const frames = await runToEnd(
			[
				{ type: "prompt", message: "/tan held name" },
				{ type: "set_session_name", name: "drained" },
				{ type: "prompt", message: "/tan accepted before the close" },
			],
			{ TAN_RPC_HOLD_RENAME: "1" },
		);
		const refused = frames.filter(frame => frame.type === "notice" && frame.source === "tan");
		expect(refused.map(frame => frame.message)).toEqual([REFUSAL, REFUSAL]);
		expect(frames).toContainEqual(expect.objectContaining({ command: "set_session_name", success: true }));
		expect(JSON.stringify(frames)).not.toContain("background-tan-dispatch");
	}, 30_000);

	test("is refused in plan mode, also when planning starts while the tan is named", async () => {
		const { rpc, lifecycle, errors } = await start();
		await rpc.prompt("/tan held name");
		await rpc.prompt("/plan on");
		await rpc.prompt("/tan write a file");
		expect(await errors.take(1)).toEqual([PLAN_REFUSAL]);
		await rpc.prompt("/tantest-release-name");
		expect(await errors.take(2)).toEqual([PLAN_REFUSAL, PLAN_REFUSAL]);
		expect(lifecycle.items).toEqual([]);

		await rpc.prompt("/plan off");
		await rpc.prompt("/tan write the notes");
		expect(statuses(await lifecycle.take(2))).toEqual(["completed", "started"]);
	}, 30_000);

	test.each([
		["runs an extension's own /tan in a host that cannot run the builtin", "1", true],
		["runs the builtin over an extension's own /tan where it can", "", false],
	])(
		"%s",
		async (_name, noBus, own) => {
			const frames = await runToEnd(
				[{ type: "get_available_commands" }, { type: "prompt", message: "/tan my notes" }],
				{ TAN_RPC_NO_BUS: noBus, TAN_RPC_OWN_COMMAND: "1" },
			);
			const listed = JSON.stringify(frames.find(frame => frame.command === "get_available_commands"));
			expect(listed.includes("the extension's own tan")).toBe(own);
			expect(frames.some(frame => frame.source === "own-tan" && frame.message === "my notes")).toBe(own);
		},
		30_000,
	);

	test("is neither listed nor run by a host without a subagent bus", async () => {
		const frames = await runToEnd(
			[{ type: "get_available_commands" }, { type: "prompt", message: "/tan write the notes" }],
			{ TAN_RPC_NO_BUS: "1" },
		);
		const listed = frames.find(frame => frame.command === "get_available_commands");
		expect(listed).toMatchObject({ success: true });
		expect(JSON.stringify(listed)).not.toContain('"name":"tan"');
		expect(frames).toContainEqual({ type: "command_output", text: "/tan is not available in this mode." });
	}, 30_000);
});
