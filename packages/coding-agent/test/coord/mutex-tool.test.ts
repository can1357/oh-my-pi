/**
 * The `mutex` tool, the `mutex.guards` gate and the holder notices, against
 * the room's unit in this process (see test/fixtures/coord-room.ts). The tool
 * speaks for instance 100; a second link plays another omp session.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { AsyncJobManager } from "../../src/async/job-manager";
import { Settings } from "../../src/config/settings";
import { newContention } from "../../src/coord/bind";
import { mutexGuardRefusal } from "../../src/coord/guard";
import { CoordLink, setCoordLinkForTests } from "../../src/coord/link";
import type { MutexGuardRule } from "../../src/coord/settings";
import type { ToolSession } from "../../src/tools";
import { MutexTool } from "../../src/tools/mutex";
import { LocalCoordRoom } from "../fixtures/coord-room";
import { delivered } from "../fixtures/local-module-daemon";

const SELF = 100;
const OTHER = 200;

let room: LocalCoordRoom;
let self: CoordLink;
let other: CoordLink;
let manager: AsyncJobManager;

function tool(agent: string, jobs = true): MutexTool {
	const session = {
		settings: Settings.isolated({ "mutex.enabled": true }),
		getAgentId: () => agent,
		asyncJobManager: jobs ? manager : undefined,
	} as unknown as ToolSession;
	const created = MutexTool.createIf(session);
	if (!created) throw new Error("mutex tool not created");
	return created;
}

async function run(agent: string, params: { op: "acquire" | "release" | "list"; name?: string; reason?: string }) {
	const result = await tool(agent).execute("call", params);
	const text = result.content.map(part => (part.type === "text" ? part.text : "")).join("");
	return { text, details: result.details };
}

beforeEach(() => {
	room = new LocalCoordRoom();
	self = new CoordLink({ connect: async () => room.as(SELF), pid: SELF, replyMs: 200 });
	other = new CoordLink({ connect: async () => room.as(OTHER), pid: OTHER, replyMs: 200 });
	other.announce({ title: "bench run" });
	setCoordLinkForTests(self);
	manager = new AsyncJobManager({});
});

afterEach(async () => {
	manager.cancelAll();
	await manager.waitForAll();
	setCoordLinkForTests(undefined);
	other.stop();
});

describe("mutex tool", () => {
	it("takes a free mutex at once and gives it back", async () => {
		const taken = await run("Main", { op: "acquire", name: "gpu", reason: "benchmark" });
		expect(taken.details).toMatchObject({ op: "acquire", name: "gpu", position: 0 });
		expect((await other.ready()).mutexes).toMatchObject([
			{ name: "gpu", holder: { pid: SELF, agent: "Main", reason: "benchmark" } },
		]);

		expect((await run("Main", { op: "release", name: "gpu" })).text).toContain("Released `gpu`");
		await delivered();
		expect(other.state?.mutexes).toEqual([]);
		expect((await run("Main", { op: "release", name: "gpu" })).text).toContain("no claim");
	});

	it("waits for a held mutex as a background job that reports the grant", async () => {
		await other.acquire("gpu", "Main", "long benchmark");
		const queued = await run("Main", { op: "acquire", name: "gpu" });
		expect(queued.details?.position).toBe(1);
		expect(queued.text).toContain('"bench run"');
		expect(queued.text).toContain("long benchmark");
		const jobId = queued.details?.jobId;
		expect(manager.getJob(jobId ?? "")).toMatchObject({ type: "coord", status: "running", ownerId: "Main" });

		await other.release("gpu", "Main");
		await manager.waitForAll();
		expect(manager.getJob(jobId ?? "")).toMatchObject({ status: "completed" });
		expect(self.mutex("gpu")?.holder).toMatchObject({ pid: SELF, agent: "Main" });
	});

	it("leaves the line when the waiting job is cancelled", async () => {
		await other.acquire("gpu", "Main");
		const queued = await run("Main", { op: "acquire", name: "gpu" });
		expect(manager.cancel(queued.details?.jobId ?? "")).toBe(true);
		await manager.waitForAll();
		await delivered();
		expect(other.mutex("gpu")).toMatchObject({ holder: { pid: OTHER }, waiters: [] });
	});

	it("blocks the call until the grant when the session runs no background jobs", async () => {
		await other.acquire("gpu", "Main");
		let settled = false;
		const pending = tool("Main", false)
			.execute("call", { op: "acquire", name: "gpu" })
			.then(result => {
				settled = true;
				return result;
			});
		await delivered();
		await delivered();
		expect(settled).toBe(false);
		await other.release("gpu", "Main");
		expect((await pending).details).toMatchObject({ position: 0 });
	});

	it("lists holders and waiters from the caller's point of view", async () => {
		await run("Main", { op: "acquire", name: "deploy", reason: "ship it" });
		await other.acquire("deploy", "Main");
		await other.acquire("gpu", "Tuner", "sweep");
		const { text } = await run("Main", { op: "list" });
		expect(text).toContain("deploy: held by you");
		expect(text).toContain("ship it");
		expect(text).toContain('1. waiting: "bench run" (agent://200)');
		expect(text).toContain('gpu: held by agent `Tuner` of "bench run" (agent://200)');
		expect(text).toContain("sweep");
	});

	it("rejects a name that cannot name a mutex", async () => {
		await expect(run("Main", { op: "acquire", name: "two words" })).rejects.toThrow(/mutex name/);
		await expect(run("Main", { op: "release" })).rejects.toThrow(/mutex name/);
	});
});

describe("mutex guards", () => {
	const rules: MutexGuardRule[] = [
		{ mutex: "server-reboot", pattern: String.raw`\breboot\b`, message: "Reboots interrupt every session." },
		{ mutex: "gpu", tool: "*", pattern: "llama-bench" },
		{ mutex: "broken", pattern: "(" },
	];
	// Worker was spawned by Main; Sibling by nobody we hold through.
	const registry = {
		get: (id: string) =>
			id === "Worker" ? { parentId: "Main" } : id === "Nested" ? { parentId: "Worker" } : undefined,
	} as Parameters<typeof mutexGuardRefusal>[0]["registry"];

	function refusal(agent: string, toolName: string, args: unknown) {
		return mutexGuardRefusal({ rules, toolName, args, agent, link: self, registry });
	}

	it("lets a call no guard matches run without asking the room", async () => {
		room.version = undefined;
		expect(await refusal("Main", "bash", { command: "ls" })).toBeUndefined();
		// The bash rule reads the command of a bash call only.
		expect(await refusal("Main", "write", { path: "notes", content: "reboot" })).toBeUndefined();
	});

	it("refuses a guarded call until the caller holds the mutex, naming who does", async () => {
		const free = await refusal("Main", "bash", { command: "ssh box sudo reboot" });
		expect(free).toContain("needs mutex `server-reboot`");
		expect(free).toContain("It is free.");
		expect(free).toContain("Reboots interrupt every session.");

		await other.acquire("server-reboot", "Main", "kernel update");
		const held = await refusal("Main", "bash", { command: "reboot" });
		expect(held).toContain('Held by "bench run" (agent://200)');
		expect(held).toContain("kernel update");

		await other.release("server-reboot", "Main");
		await self.acquire("server-reboot", "Main");
		expect(await refusal("Main", "bash", { command: "reboot" })).toBeUndefined();
	});

	it("passes the holder's descendants and refuses its siblings", async () => {
		await self.acquire("gpu", "Worker");
		expect(await refusal("Worker", "eval", { code: "sh('llama-bench')" })).toBeUndefined();
		expect(await refusal("Nested", "bash", { command: "llama-bench -m x" })).toBeUndefined();
		expect(await refusal("Main", "bash", { command: "llama-bench -m x" })).toContain(
			"agent `Worker` of this session",
		);
		expect(await refusal("Sibling", "bash", { command: "llama-bench" })).toContain("needs mutex `gpu`");
	});

	it("refuses a guarded call when the room cannot be reached", async () => {
		room.version = undefined;
		const blocked = await refusal("Main", "bash", { command: "reboot" });
		expect(blocked).toContain("needs mutex `server-reboot`");
		expect(blocked).toContain("coordination room is unavailable");
	});
});

describe("mutex contention notices", () => {
	it("names the waiters a holder of this instance has not heard of yet", async () => {
		await self.acquire("gpu", "Main");
		const alone = self.state;
		await other.acquire("gpu", "Main", "sweep");
		const one = self.state;
		expect(newContention(one!, alone, SELF)).toMatchObject([
			{ name: "gpu", holder: { agent: "Main" }, waiters: [{ pid: OTHER, reason: "sweep" }] },
		]);
		// Nothing new for the holder: no second notice.
		await other.acquire("deploy", "Main");
		expect(newContention(self.state!, one, SELF)).toEqual([]);
		// The other instance's link reports nothing: the holder is not its agent.
		expect(newContention(other.state!, undefined, OTHER)).toEqual([]);
	});

	it("tells only the holders that belong to the session about a waiter", async () => {
		await self.acquire("gpu", "acp:a");
		void other.acquire("gpu", "Main");
		await delivered();
		const state = self.state!;
		expect(newContention(state, undefined, SELF, agent => agent === "acp:a")).toHaveLength(1);
		expect(newContention(state, undefined, SELF, agent => agent === "acp:b")).toEqual([]);
	});

	it("tells a new holder about the line it inherited", async () => {
		await other.acquire("gpu", "Main");
		await self.acquire("gpu", "Main");
		await other.acquire("gpu", "Tuner");
		const waiting = self.state;
		await other.release("gpu", "Main");
		expect(newContention(self.state!, waiting, SELF)).toMatchObject([
			{ name: "gpu", waiters: [{ pid: OTHER, agent: "Tuner" }] },
		]);
	});
});
