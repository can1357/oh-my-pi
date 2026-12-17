import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { BlobStore, blobPackPath, parseBlobPackRef } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import type { FileEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { parseSessionEntries } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { __saveDirsForTests, getBlobsDir, isRecord, setAgentDir, tryAcquireFileLock } from "@oh-my-pi/pi-utils";
import type { ShellTrace } from "@oh-my-pi/pi-wire";
import { liveAfterGc } from "../helpers/gc";
import { makeAssistantMessage } from "./helpers";

const trace: ShellTrace = { v: 1, seq: 1, t_ns: 0, script: `echo ${"x".repeat(4096)}`, units: [] };

function traceOf(entries: readonly FileEntry[]): unknown {
	const result = entries.find(entry => entry.type === "message" && entry.message.role === "toolResult");
	const details =
		result?.type === "message" && result.message.role === "toolResult" ? result.message.details : undefined;
	return isRecord(details) ? details.trace : undefined;
}

describe("bash shell trace persistence", () => {
	let tempDir: string;
	let sessionDir: string;
	let restoreDirs: (() => void) | undefined;

	beforeEach(() => {
		restoreDirs = __saveDirsForTests();
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-shell-trace-"));
		sessionDir = path.join(tempDir, "sessions");
		setAgentDir(path.join(tempDir, "agent"));
	});

	afterEach(() => {
		vi.restoreAllMocks();
		restoreDirs?.();
		fs.rmSync(tempDir, { recursive: true, force: true });
	});

	/** A closed session holding one bash result with {@link trace}; `compacted` puts it behind a compaction's kept point. */
	async function writeSession(compacted = false): Promise<string> {
		const session = SessionManager.create(tempDir, sessionDir);
		session.appendMessage({ role: "user", content: "run it", timestamp: 1 });
		session.appendMessage(makeAssistantMessage());
		session.appendMessage({
			role: "toolResult",
			toolCallId: "call-1",
			toolName: "bash",
			content: [{ type: "text", text: "ok" }],
			details: { trace, exitCode: 0 },
			isError: false,
			timestamp: 2,
		});
		if (compacted) {
			const keptId = session.appendMessage({ role: "user", content: "next", timestamp: 3 });
			session.appendMessage(makeAssistantMessage());
			session.appendCompaction("summary", undefined, keptId, 1000);
		}
		await session.flush();
		await session.close();
		return session.getSessionFile()!;
	}

	it("keeps the trace out of the line, reads it on first replay, and a branch still resolves it", async () => {
		const sessionFile = await writeSession();
		const text = fs.readFileSync(sessionFile, "utf8");
		expect(text).not.toContain("x".repeat(4096));
		expect(text).toContain("blobpack:");

		const reads = vi.spyOn(BlobStore.prototype, "getPackedSync");
		const resumed = await SessionManager.open(sessionFile, sessionDir, undefined, { suppressBreadcrumb: true });
		expect(reads).not.toHaveBeenCalled();
		expect(traceOf(resumed.getEntries())).toEqual(trace);
		expect(reads).toHaveBeenCalledTimes(1);

		const branched = await SessionManager.forkFrom(sessionFile, tempDir, sessionDir);
		await branched.flush();
		expect(fs.readFileSync(branched.getSessionFile()!, "utf8")).not.toContain("x".repeat(4096));
		await branched.close();
		const reopened = await SessionManager.open(branched.getSessionFile()!, sessionDir, undefined, {
			suppressBreadcrumb: true,
		});
		expect(traceOf(reopened.getEntries())).toEqual(trace);
		await reopened.close();
		await resumed.close();
	});

	it("resolves the trace for readers that parse the session file themselves", async () => {
		const sessionFile = await writeSession();
		expect(traceOf(parseSessionEntries(fs.readFileSync(sessionFile, "utf8")))).toEqual(trace);
	});

	it("reads a trace whose first read failed on a later access, without throwing", async () => {
		const sessionFile = await writeSession();
		const resumed = await SessionManager.open(sessionFile, sessionDir, undefined, { suppressBreadcrumb: true });
		vi.spyOn(BlobStore.prototype, "getPackedSync").mockImplementationOnce(() => {
			throw new Error("EMFILE: too many open files");
		});
		expect(traceOf(resumed.getEntries())).toBeUndefined();
		expect(traceOf(resumed.getEntries())).toEqual(trace);
		await resumed.close();
	});

	it("opens and rewrites a session with a compacted-away trace without reading or repacking it", async () => {
		const sessionFile = await writeSession(true);
		const refs = () => fs.readFileSync(sessionFile, "utf8").match(/blobpack:[^"]+/g);
		const before = refs();
		expect(before).toHaveLength(1);
		const reads = vi.spyOn(BlobStore.prototype, "getPackedSync");
		const resumed = await SessionManager.open(sessionFile, sessionDir, undefined, { suppressBreadcrumb: true });
		expect(reads).not.toHaveBeenCalled();
		await resumed.rewriteEntries();
		expect(reads).not.toHaveBeenCalled();
		expect(refs()).toEqual(before);
		expect(traceOf(resumed.getEntries())).toEqual(trace);
		await resumed.close();
	});

	it("lets go of a loaded trace once nothing holds it, and reads it again on the next access", async () => {
		const sessionFile = await writeSession();
		const resumed = await SessionManager.open(sessionFile, sessionDir, undefined, { suppressBreadcrumb: true });
		const loaded = new WeakRef(traceOf(resumed.getEntries()) as object);
		expect(await liveAfterGc([loaded])).toBe(0);
		expect(traceOf(resumed.getEntries())).toEqual(trace);
		await resumed.close();
	});

	it("reads a trace whose pack was briefly moved aside under its lock once the pack is back", async () => {
		const sessionFile = await writeSession();
		const ref = fs.readFileSync(sessionFile, "utf8").match(/blobpack:[^"]+/)![0];
		const pack = blobPackPath(getBlobsDir(), parseBlobPackRef(ref)!.pack);
		const resumed = await SessionManager.open(sessionFile, sessionDir, undefined, { suppressBreadcrumb: true });
		// As `omp gc` stages an unreferenced pack: under the pack's lock, moved away, then put back.
		const lock = tryAcquireFileLock(pack)!;
		fs.renameSync(pack, `${pack}.staged`);
		expect(traceOf(resumed.getEntries())).toBeUndefined();
		fs.renameSync(`${pack}.staged`, pack);
		lock.release();
		expect(traceOf(resumed.getEntries())).toEqual(trace);
		await resumed.close();
	});
});
