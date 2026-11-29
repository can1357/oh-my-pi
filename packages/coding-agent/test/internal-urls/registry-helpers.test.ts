import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	hasResolvableTranscript,
	registerArtifactsDir,
	resetRegisteredArtifactDirsForTests,
} from "@oh-my-pi/pi-coding-agent/internal-urls/registry-helpers";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { TempDir } from "@oh-my-pi/pi-utils";

function reset() {
	AgentRegistry.resetGlobalForTests();
	resetRegisteredArtifactDirsForTests();
}

beforeEach(reset);
afterEach(reset);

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
		await using dir = TempDir.createSync("@registry-helpers-");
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

	it("finds unregistered agents only in registered artifacts dirs", async () => {
		await using dir = TempDir.createSync("@registry-helpers-");
		await Bun.write(dir.join("DiskOnly.jsonl"), "{}\n");
		expect(await hasResolvableTranscript("DiskOnly")).toBe(false);
		registerArtifactsDir(dir.path());
		expect(await hasResolvableTranscript("diskonly")).toBe(true);
	});
});
