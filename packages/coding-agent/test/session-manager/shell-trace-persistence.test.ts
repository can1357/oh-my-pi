import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { BlobStore, blobPackPath, parseBlobPackRef } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import type { FileEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { parseSessionEntries } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { getAgentDir, isRecord, setAgentDir } from "@oh-my-pi/pi-utils";
import type { ShellTrace } from "@oh-my-pi/pi-wire";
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
	const originalAgentDir = getAgentDir();
	const originalAgentEnv = process.env.PI_CODING_AGENT_DIR;

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-shell-trace-"));
		sessionDir = path.join(tempDir, "sessions");
		setAgentDir(path.join(tempDir, "agent"));
	});

	afterEach(() => {
		vi.restoreAllMocks();
		setAgentDir(originalAgentDir);
		if (originalAgentEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = originalAgentEnv;
		fs.rmSync(tempDir, { recursive: true, force: true });
	});

	/** A closed session holding one bash result with {@link trace}. */
	async function writeSession(): Promise<string> {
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
});

describe("blob packs", () => {
	it("packs a record again when the pack holding its earlier copy was removed", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-blob-pack-"));
		try {
			const store = new BlobStore(dir);
			const first = store.putPackedSync(Buffer.from("same record"))!;
			fs.rmSync(blobPackPath(dir, parseBlobPackRef(first)!.pack));
			const second = store.putPackedSync(Buffer.from("same record"))!;
			expect(second).not.toBe(first);
			expect(store.getPackedSync(second)?.toString()).toBe("same record");
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("does not recreate a removed pack when the next record is new", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-blob-pack-"));
		try {
			const store = new BlobStore(dir);
			const removed = blobPackPath(dir, parseBlobPackRef(store.putPackedSync(Buffer.from("first record")))!.pack);
			fs.rmSync(removed);
			const next = store.putPackedSync(Buffer.from("second record"))!;
			expect(fs.existsSync(removed)).toBe(false);
			expect(store.getPackedSync(next)?.toString()).toBe("second record");
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("rejects refs a writer never produces: past the rotation size or longer than the largest frame", () => {
		const hash = "0".repeat(64);
		expect(parseBlobPackRef(`blobpack:0123456789abcdef:8:64:${hash}`)).not.toBeNull();
		expect(parseBlobPackRef(`blobpack:0123456789abcdef:${64 * 1024 * 1024}:64:${hash}`)).toBeNull();
		expect(parseBlobPackRef(`blobpack:0123456789abcdef:8:${4 * 1024 * 1024 + 1}:${hash}`)).toBeNull();
	});

	it("refuses to restore a frame over different bytes of a local pack", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-blob-pack-"));
		try {
			const store = new BlobStore(dir);
			const ref = store.putPackedSync(Buffer.from("local record"))!;
			const other = Buffer.alloc(parseBlobPackRef(ref)!.length, 0xab);
			expect(store.canRestorePackFrameSync(ref, other)).toBe(false);
			expect(() => store.restorePackFrameSync(ref, other)).toThrow(/overwrite/);
			expect(store.getPackedSync(ref)?.toString()).toBe("local record");
			expect(store.canRestorePackFrameSync(ref, store.getPackFrameSync(ref)!)).toBe(true);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});
