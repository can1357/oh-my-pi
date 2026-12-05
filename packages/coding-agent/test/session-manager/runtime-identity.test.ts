import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as runtimeIdentity from "@oh-my-pi/pi-coding-agent/session/runtime-identity";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

const BUILD_A: runtimeIdentity.RuntimeIdentity = { version: "1.0.0", commit: "a".repeat(40), branch: "will/a" };
const BUILD_B: runtimeIdentity.RuntimeIdentity = { ...BUILD_A, diff: "beef" };

function runAs(build: runtimeIdentity.RuntimeIdentity): void {
	spyOn(runtimeIdentity, "currentRuntimeIdentity").mockReturnValue(build);
}

function writers(session: SessionManager): Array<string | undefined> {
	return session.getEntries().map(entry => entry.runtime && (entry.runtime.diff ?? entry.runtime.branch));
}

function appendTurn(session: SessionManager): string {
	return session.appendMessage({ role: "user", content: "turn", timestamp: 1 });
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("session runtime identity", () => {
	it("writes source build identity without an uncommitted-diff stamp", async () => {
		using tempDir = TempDir.createSync("@pi-runtime-identity-source-");
		const session = SessionManager.create(tempDir.path(), tempDir.path());
		appendTurn(session);
		await session.ensureOnDisk();
		const reloaded = await SessionManager.open(session.getSessionFile()!, tempDir.path());
		const runtime = reloaded.getEntries()[0].runtime!;
		expect(runtime.commit).toBeString();
		expect(runtime.diff).toBeUndefined();
		await reloaded.close();
		await session.close();
	});

	it("credits each entry to the build that wrote it across a resume by a different build", async () => {
		using tempDir = TempDir.createSync("@pi-runtime-identity-");
		runAs(BUILD_A);
		const original = SessionManager.create(tempDir.path(), tempDir.path());
		appendTurn(original);
		await original.ensureOnDisk();
		const file = original.getSessionFile()!;
		runAs(BUILD_B);
		const resumed = await SessionManager.open(file, tempDir.path());
		appendTurn(resumed);
		await resumed.flush();

		const reloaded = await SessionManager.open(file, tempDir.path());
		expect(writers(reloaded)).toEqual(["will/a", "beef"]);
		expect(runtimeIdentity.runtimeIdentityHistory(reloaded.getEntries())).toEqual([BUILD_A, BUILD_B]);
	});

	it("keeps the original writers on entries a branched session copies or a collab guest ingests", () => {
		runAs(BUILD_A);
		const session = SessionManager.inMemory();
		appendTurn(session);
		const keptLeafId = appendTurn(session);
		runAs(BUILD_B);
		const guest = SessionManager.inMemory();
		guest.ingestReplicatedEntry(structuredClone(session.getEntries()[0]));
		appendTurn(guest);
		session.createBranchedSession(keptLeafId, "rewind");
		appendTurn(session);
		expect(writers(session)).toEqual(["will/a", "will/a", "beef"]);
		expect(writers(guest)).toEqual(["will/a", "beef"]);
	});

	it("history lists a pre-diff run under the diff it read, once, and malformed stamps as unstamped", () => {
		const pending: runtimeIdentity.RuntimeIdentity = { ...BUILD_A, diff: "unknown" };
		const session = SessionManager.inMemory();
		for (const build of [pending, BUILD_B, pending, BUILD_A]) {
			runAs(build);
			appendTurn(session);
		}
		// The second `unknown` run cannot be told apart from BUILD_B; BUILD_A (clean) is a new build.
		expect(runtimeIdentity.runtimeIdentityHistory(session.getEntries())).toEqual([BUILD_B, BUILD_A]);
		const entry = session.getEntries().at(-1)!;
		const malformed = { ...entry, runtime: { version: "1.0.0", commit: 42 } } as unknown as SessionEntry;
		expect(runtimeIdentity.runtimeIdentityHistory([malformed, entry])).toEqual([null, BUILD_A]);
	});
});
