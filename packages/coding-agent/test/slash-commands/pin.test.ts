import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { computeDefaultSessionDir } from "@oh-my-pi/pi-coding-agent/session/session-paths";
import { loadPinnedSessionIds } from "@oh-my-pi/pi-coding-agent/session/session-pins";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { getConfigRootDir, setAgentDir } from "@oh-my-pi/pi-utils";
import { tuiSlash } from "../helpers/codingagen-29";

let tempDir: string;
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;

beforeEach(async () => {
	tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-pin-command-"));
	setAgentDir(path.join(tempDir, "agent"));
});

afterEach(async () => {
	setAgentDir(originalAgentDir || path.join(getConfigRootDir(), "agent"));
	await fs.rm(tempDir, { recursive: true, force: true });
});

const harness = (activeSessionId: string, sessionDir = tempDir) => {
	const sessionManager = {
		getCwd: () => tempDir,
		getSessionDir: () => sessionDir,
		getSessionId: () => activeSessionId,
		getLookupStorage: () => new FileSessionStorage(),
	};
	return tuiSlash({ session: { sessionManager }, sessionManager, applySessionPin: vi.fn() });
};
const pinned = async (id: string) => (await loadPinnedSessionIds(path.join(tempDir, "agent"))).has(id);

describe("/pin and /unpin slash commands", () => {
	it("toggles the active session's pin with bare /pin, and /unpin reports when nothing is pinned", async () => {
		const h = harness("active-session-123");
		expect(await h.run("/pin")).toBe(true);
		expect(h.showStatus).toHaveBeenLastCalledWith("Session pinned to the top of the resume list.");
		expect(await pinned("active-session-123")).toBe(true);

		expect(await h.run("/pin")).toBe(true);
		expect(h.showStatus).toHaveBeenLastCalledWith("Session unpinned.");
		expect(await pinned("active-session-123")).toBe(false);

		await h.run("/pin");
		expect(await h.run("/unpin")).toBe(true);
		expect(h.showStatus).toHaveBeenLastCalledWith("Session unpinned.");
		expect(await pinned("active-session-123")).toBe(false);
		await h.run("/unpin");
		expect(h.showStatus).toHaveBeenLastCalledWith("Session is not pinned.");
	});

	it("pins a specific session by id prefix", async () => {
		const targetId = "target-session-456";
		const sessionDir = computeDefaultSessionDir(tempDir, new FileSessionStorage());
		await Bun.write(
			path.join(sessionDir, `2026-01-01T00-00-00-000Z_${targetId}.jsonl`),
			`${JSON.stringify({ type: "session", id: targetId, timestamp: "2026-01-01T00:00:00.000Z", cwd: tempDir })}\n`,
		);
		const h = harness("active-session-123", sessionDir);
		expect(await h.run(`/pin ${targetId.slice(0, 10)}`)).toBe(true);
		expect(h.showStatus).toHaveBeenCalledWith("Session pinned to the top of the resume list.");
		expect(await pinned(targetId)).toBe(true);
	});

	it.each([
		["", "/pin", "No active session to pin."],
		["active-session-123", "/pin nonexistent-session-xyz", 'Session "nonexistent-session-xyz" not found.'],
	])("reports a missing target for session %j and %j", async (active, input, message) => {
		const h = harness(active);
		expect(await h.run(input)).toBe(true);
		expect(h.showWarning).toHaveBeenCalledWith(message);
	});
});
