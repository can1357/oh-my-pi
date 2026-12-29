import { afterEach, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import { setImmediate } from "node:timers/promises";
import type { ToolResultMessage } from "@oh-my-pi/pi-ai";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import { COLLECT_DEADLINE_MS, collected } from "../helpers/gc";
import { makeAssistantMessage } from "./helpers";

const managers: SessionManager[] = [];

afterEach(async () => {
	for (const manager of managers.splice(0)) await manager.close();
});

function toolResult(id: string, output: string): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: id,
		toolName: "bash",
		content: [{ type: "text", text: output }],
		details: { trace: { history: Array.from({ length: 400 }, (_, seq) => ({ seq, kind: "RunStart" })) } },
		isError: false,
		timestamp: 2,
	};
}

/** A file-backed session whose first tool result falls behind a compaction's kept point; returns that result's entry id. */
function compactedSession(dir: TempDir) {
	const manager = SessionManager.create(dir.path(), dir.path());
	managers.push(manager);
	manager.appendMessage({ role: "user", content: "run it", timestamp: 1 });
	manager.appendMessage(makeAssistantMessage());
	const old = toolResult("old", "x".repeat(20_000));
	const oldId = manager.appendMessage(old);
	const contentRef = new WeakRef(old.content);
	const detailsRef = new WeakRef(detailsOf(manager, oldId));
	convertToLlm([old]);
	const keptId = manager.appendMessage({ role: "user", content: "next", timestamp: 3 });
	manager.appendMessage(makeAssistantMessage());
	manager.appendCompaction("summary", undefined, keptId, 1000);
	return { manager, oldId, contentRef, detailsRef };
}

function detailsOf(manager: SessionManager, id: string): Record<string, unknown> {
	const entry = manager.getEntry(id);
	const details = entry?.type === "message" && entry.message.role === "toolResult" ? entry.message.details : undefined;
	if (!isRecord(details)) throw new Error(`${id} has no tool result details`);
	return details;
}

function messageJson(manager: SessionManager, id: string): string {
	const entry = manager.getEntry(id);
	if (entry?.type !== "message") throw new Error(`${id} is not a message`);
	return JSON.stringify(entry.message);
}

it(
	"releases a compacted-away tool result from memory while it reads and persists unchanged",
	async () => {
		using dir = TempDir.createSync("omp-cold-history-");
		const original = JSON.stringify(toolResult("old", "x".repeat(20_000)));
		const { manager, oldId, contentRef, detailsRef } = compactedSession(dir);

		expect(await collected(contentRef, COLLECT_DEADLINE_MS)).toBe(true);
		expect(await collected(detailsRef, COLLECT_DEADLINE_MS)).toBe(true);
		await manager.rewriteEntries();
		expect(messageJson(manager, oldId)).toBe(original);

		const reopened = await SessionManager.open(manager.getSessionFile()!, dir.path());
		managers.push(reopened);
		expect(messageJson(reopened, oldId)).toBe(original);
	},
	2 * COLLECT_DEADLINE_MS + 5_000,
);

/** A reopened session with 20 bulky results before the compaction's kept point; its move to disk starts at once, one message a step. */
async function reopenedInSteps(dir: TempDir) {
	const manager = SessionManager.create(dir.path(), dir.path());
	managers.push(manager);
	const oldIds = Array.from({ length: 20 }, (_, i) =>
		manager.appendMessage(toolResult(`old-${i}`, `${i} `.repeat(8_000))),
	);
	manager.appendMessage(makeAssistantMessage());
	const keptId = manager.appendMessage({ role: "user", content: "kept ".repeat(4_000), timestamp: 3 });
	manager.appendCompaction("summary", undefined, keptId, 1000);
	await manager.flush();
	const original = oldIds.map(id => messageJson(manager, id));

	let clock = 0;
	vi.spyOn(performance, "now").mockImplementation(() => (clock += 100));
	const later = globalThis.setTimeout;
	vi.spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms?: number) =>
		later(run, ms === 3_000 ? 0 : ms)) as typeof setTimeout);
	const reopened = await SessionManager.open(manager.getSessionFile()!, dir.path());
	managers.push(reopened);
	const messages = [...oldIds, keptId].map(id => {
		const entry = reopened.getEntry(id);
		if (entry?.type !== "message") throw new Error(`${id} is not a message`);
		return entry.message;
	});
	const onDisk = () => messages.map(message => Object.getOwnPropertyDescriptor(message, "content")?.get !== undefined);
	return { reopened, oldIds, original, onDisk };
}

it("moves a reopened session's old history to disk in steps that leave the event loop free", async () => {
	using dir = TempDir.createSync("omp-cold-steps-");
	try {
		const { reopened, oldIds, original, onDisk } = await reopenedInSteps(dir);
		const moved = () => onDisk().filter(Boolean).length;
		const seen = new Set<number>();
		for (let turn = 0; turn < 500 && moved() < 20; turn++) {
			seen.add(moved());
			await Bun.sleep(1);
		}
		// Other work ran between the steps, and everything but the kept prompt ended up on disk.
		expect(seen.size).toBeGreaterThan(3);
		expect(onDisk()).toEqual([...oldIds.map(() => true), false]);
		expect(oldIds.map(id => messageJson(reopened, id))).toEqual(original);
	} finally {
		vi.restoreAllMocks();
	}
});

it("still moves old history to disk when the session is relocated right after opening", async () => {
	using dir = TempDir.createSync("omp-cold-moved-");
	using target = TempDir.createSync("omp-cold-target-");
	try {
		const { reopened, oldIds, original, onDisk } = await reopenedInSteps(dir);
		await reopened.moveTo(target.path(), target.path());
		for (let turn = 0; turn < 500 && onDisk().filter(Boolean).length < 20; turn++) await Bun.sleep(1);
		expect(onDisk()).toEqual([...oldIds.map(() => true), false]);
		expect(oldIds.map(id => messageJson(reopened, id))).toEqual(original);
	} finally {
		vi.restoreAllMocks();
	}
});

it.each([
	["closed", (session: SessionManager) => session.close()],
	["replaced by a new one", (session: SessionManager) => session.newSession()],
])("stops moving old history once the session is %s", async (_name, leave) => {
	using dir = TempDir.createSync("omp-cold-left-");
	try {
		const { reopened, onDisk } = await reopenedInSteps(dir);
		while (!onDisk().includes(true)) await setImmediate();
		await leave(reopened);
		const atLeave = onDisk().filter(Boolean).length;
		await Bun.sleep(100);
		expect(atLeave).toBeLessThan(20);
		expect(onDisk().filter(Boolean).length).toBe(atLeave);
	} finally {
		vi.restoreAllMocks();
	}
});

it("goes on moving old history after a failed switch restores the session", async () => {
	using dir = TempDir.createSync("omp-cold-restored-");
	try {
		const { reopened, oldIds, onDisk } = await reopenedInSteps(dir);
		reopened.restoreState(reopened.captureState());
		for (let turn = 0; turn < 500 && onDisk().filter(Boolean).length < 20; turn++) await Bun.sleep(1);
		expect(onDisk()).toEqual([...oldIds.map(() => true), false]);
	} finally {
		vi.restoreAllMocks();
	}
});

it("services an append between cold reads without publishing the replacement early", async () => {
	using dir = TempDir.createSync("omp-cold-rewrite-");
	const manager = SessionManager.create(dir.path(), dir.path());
	managers.push(manager);
	const older = "first history ".repeat(512);
	const later = "later history ".repeat(512);
	const olderId = manager.appendMessage({ role: "user", content: older, timestamp: 1 });
	const laterId = manager.appendMessage({ role: "user", content: later, timestamp: 2 });
	manager.appendMessage(makeAssistantMessage());
	const keptId = manager.appendMessage({ role: "user", content: "original kept prompt", timestamp: 3 });
	manager.appendCompaction("summary", undefined, keptId, 1000);
	await manager.flush();

	const file = manager.getSessionFile()!;
	const original = await Bun.file(file).text();
	const first = manager.getEntry(olderId);
	const second = manager.getEntry(laterId);
	const kept = manager.getEntry(keptId);
	if (
		first?.type !== "message" ||
		second?.type !== "message" ||
		kept?.type !== "message" ||
		kept.message.role !== "user"
	) {
		throw new Error("Missing journal messages");
	}
	const readFirst = Object.getOwnPropertyDescriptor(first.message, "content")?.get;
	const readSecond = Object.getOwnPropertyDescriptor(second.message, "content")?.get;
	if (!readFirst || !readSecond) throw new Error("Expected both old messages to be stowed");
	kept.message.content = "edited kept prompt";

	let skew = 0;
	let input: Promise<{ snapshot: string; id: string }> | undefined;
	let inputServiced = false;
	let servicedBeforeSecondRead: boolean | undefined;
	const realNow = performance.now.bind(performance);
	const clock = vi.spyOn(performance, "now").mockImplementation(() => realNow() + skew);
	try {
		Object.defineProperty(first.message, "content", {
			get() {
				if (!input) {
					// Force one slice boundary regardless of disk speed, then run input on the next turn.
					skew += 1000;
					input = setImmediate().then(() => {
						const id = manager.appendMessage({ role: "user", content: "during rewrite", timestamp: 4 });
						inputServiced = true;
						return { snapshot: fs.readFileSync(file, "utf8"), id };
					});
				}
				return readFirst.call(this);
			},
		});
		Object.defineProperty(second.message, "content", {
			get() {
				servicedBeforeSecondRead ??= inputServiced;
				return readSecond.call(this);
			},
		});
		await manager.rewriteEntries();
	} finally {
		clock.mockRestore();
	}
	if (!input) throw new Error("The rewrite did not read the cold field");
	const { snapshot, id } = await input;
	expect(servicedBeforeSecondRead).toBe(true);
	expect(snapshot.startsWith(original)).toBe(true);
	expect(snapshot).toContain("during rewrite");

	const reopened = await SessionManager.open(file, dir.path());
	managers.push(reopened);
	expect(reopened.getEntries().map(entry => entry.id)).toEqual(manager.getEntries().map(entry => entry.id));
	expect(messageJson(reopened, olderId)).toContain(older);
	expect(messageJson(reopened, laterId)).toContain(later);
	expect(messageJson(reopened, keptId)).toContain("edited kept prompt");
	expect(messageJson(reopened, id)).toContain("during rewrite");
});

it("persists an in-place edit of a compacted-away tool result", async () => {
	using dir = TempDir.createSync("omp-cold-history-");
	const { manager, oldId } = compactedSession(dir);

	detailsOf(manager, oldId).note = "edited";
	await manager.rewriteEntries();

	const reopened = await SessionManager.open(manager.getSessionFile()!, dir.path());
	managers.push(reopened);
	expect(detailsOf(reopened, oldId)).toMatchObject({ note: "edited" });
});
