import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import {
	hasResolvableTranscript,
	registerArtifactsDir,
	resetRegisteredArtifactDirsForTests,
} from "@oh-my-pi/pi-coding-agent/internal-urls/registry-helpers";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { MemorySessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";

function reset() {
	AgentRegistry.resetGlobalForTests();
	resetRegisteredArtifactDirsForTests();
}

beforeEach(reset);
afterEach(() => {
	vi.restoreAllMocks();
	reset();
});

const live = { messages: [] } as unknown as AgentSession;

describe("hasResolvableTranscript", () => {
	it.each([
		["Live", "idle", live, null, true, "sub"],
		["Fresh", "running", null, null, true, "sub"],
		["Aborted", "aborted", null, null, false, "sub"],
		["Stale", "aborted", null, "/nonexistent/definitely/gone.jsonl", false, "sub"],
		["Advisor", "running", live, null, false, "advisor"],
	] as const)("reports transcript availability for %s", async (id, status, session, sessionFile, expected, kind) => {
		AgentRegistry.global().register({ id, displayName: id, kind, status, session, sessionFile });
		expect(await hasResolvableTranscript(id.toLowerCase())).toBe(expected);
	});

	it("reports a retained session as resolvable only while its file exists", async () => {
		await using dir = TempDir.createSync("registry-helpers-");
		const sessionFile = dir.join("parked.jsonl");
		AgentRegistry.global().register({
			id: "Parked",
			displayName: "task",
			kind: "sub",
			session: null,
			sessionFile,
			status: "parked",
		});
		expect(await hasResolvableTranscript("Parked")).toBe(false);
		await Bun.write(sessionFile, "{}\n");
		expect(await hasResolvableTranscript("Parked")).toBe(true);
	});

	it("offers a history link for a known custom-storage transcript without listing the tree", async () => {
		using dir = TempDir.createSync("registry-helpers-");
		const registry = AgentRegistry.global();
		const storage = new MemorySessionStorage();
		const root = dir.join("main.jsonl");
		const sessionFile = dir.join("main", "Known.jsonl");
		storage.writeTextSync(root, "{}\n");
		storage.writeTextSync(sessionFile, "{}\n");
		storage.writeTextSync(dir.join("main", "Unregistered.jsonl"), "{}\n");
		registry.register({
			id: "Known",
			displayName: "known worker",
			kind: "sub",
			status: "parked",
			session: null,
			sessionFile,
			sessionStorage: storage,
		});
		const list = spyOn(storage, "listFilesSync");
		const context = { sessionFile: root, sessionStorage: storage, agentRegistry: registry };

		expect(await hasResolvableTranscript("Known", context)).toBe(true);
		const listsForKnown = list.mock.calls.length;
		expect(await hasResolvableTranscript("Unregistered", context)).toBe(true);
		expect(list.mock.calls.length).toBeGreaterThan(listsForKnown);
		expect(listsForKnown).toBe(0);
	});

	it("finds unregistered agents only in registered artifacts dirs", async () => {
		await using dir = TempDir.createSync("registry-helpers-");
		await Bun.write(dir.join("DiskOnly.jsonl"), "{}\n");
		expect(await hasResolvableTranscript("DiskOnly")).toBe(false);
		registerArtifactsDir(dir.path());
		expect(await hasResolvableTranscript("diskonly")).toBe(true);
	});
});
