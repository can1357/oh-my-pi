import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import type { SubagentLifecyclePayload } from "@oh-my-pi/pi-coding-agent/task/types";
import { removeWithRetries, withTimeout } from "@oh-my-pi/pi-utils";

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

interface TanRow {
	customType: string;
	details: { agentId: string; work: string; report?: string; failed?: boolean };
}

const isTanRow = (message: AgentMessage): boolean =>
	message.role === "custom" &&
	(message.customType === "background-tan-dispatch" ||
		(message.customType === "tan-result" && message.display !== false));

describe("RPC /tan", () => {
	let client: RpcClient | undefined;
	let directory: string | undefined;

	afterEach(async () => {
		await client?.stop();
		client = undefined;
		if (directory) await removeWithRetries(directory);
		directory = undefined;
	});

	async function start(env: Record<string, string> = {}) {
		directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-tan-"));
		const rpc = new RpcClient({
			command: [process.execPath, path.join(import.meta.dir, "fixtures", "tan-rpc-agent.ts")],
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
			if (event.type === "message_end" && isTanRow(event.message)) rows.push(event.message as unknown as TanRow);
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
		expect(dispatch).toMatchObject({ customType: "background-tan-dispatch", details: { agentId: started!.id } });
		expect(result).toMatchObject({
			customType: "tan-result",
			details: { agentId: started!.id, work: "write the notes", report: "Report.", failed: false },
		});
		// A host reloading the transcript reads the same rows.
		expect((await rpc.getMessages()).filter(isTanRow)).toHaveLength(2);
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
			.map(row => [row.details.work, row.details.report]);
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
		const refusal = "/tan was not started: it was cancelled, or the session changed.";
		expect(await errors.take(1)).toEqual([refusal]);

		// A clear keeps the session file, so only the input fence can take this one back.
		await rpc.prompt("/tan held name two");
		await rpc.clearContext();
		await rpc.prompt("/tan held name three");
		await rpc.newSession();
		await rpc.prompt("/tantest-release-name");
		expect(await errors.take(3)).toEqual([refusal, refusal, refusal]);
		expect(lifecycle.items).toEqual([]);
		expect(rows.items).toEqual([]);
		expect(await rpc.getMessages()).toEqual([]);
	}, 30_000);
});
