import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as blobStore from "@oh-my-pi/pi-coding-agent/session/blob-store";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { getAgentDir, getBlobsDir, setAgentDir } from "@oh-my-pi/pi-utils";
import * as snapcompact from "@oh-my-pi/snapcompact";

import { makeAssistantMessage } from "./helpers";

const frameData = (index: number) => Buffer.alloc(300_000, index + 1).toString("base64");

function makeArchive(legacy: boolean, count: number): snapcompact.Archive {
	return {
		frames: Array.from({ length: count }, (_unused, index) => ({
			data: frameData(index),
			mimeType: "image/png",
			cols: 196,
			rows: 71,
			chars: 13_916,
			...(legacy ? {} : { font: "8x13" as const, variant: "bw" as const }),
		})),
		totalChars: 13_916,
		truncatedChars: legacy ? 1_500_000 : 0,
		textHead: "head",
		textTail: "tail",
	};
}

function imageDataIn(value: unknown, found: string[] = []): string[] {
	if (Array.isArray(value)) for (const item of value) imageDataIn(item, found);
	else if (value && typeof value === "object") {
		if ("type" in value && value.type === "image" && "data" in value && typeof value.data === "string") {
			found.push(value.data);
		} else for (const key in value) imageDataIn((value as Record<string, unknown>)[key], found);
	}
	return found;
}

describe("lazy snapcompact frame resolution", () => {
	let tempDir: string;
	const originalAgentDir = getAgentDir();
	const originalAgentEnv = process.env.PI_CODING_AGENT_DIR;

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-lazy-frames-"));
		setAgentDir(path.join(tempDir, "agent"));
	});

	afterEach(() => {
		vi.restoreAllMocks();
		setAgentDir(originalAgentDir);
		if (originalAgentEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = originalAgentEnv;
		fs.rmSync(tempDir, { recursive: true, force: true });
	});

	/** Persists a session with one archived compaction, optionally mutates the file, then resumes it. */
	async function resume(archive: snapcompact.Archive, beforeOpen?: (sessionFile: string) => void) {
		const sessionDir = path.join(tempDir, "sessions");
		const session = SessionManager.create(tempDir, sessionDir);
		const anchor = session.appendMessage({ role: "user", content: "hello", timestamp: 1 });
		session.appendMessage(makeAssistantMessage());
		const compactionId = session.appendCompaction("summary", undefined, anchor, 1000, {
			preserveData: { [snapcompact.PRESERVE_KEY]: archive },
		});
		await session.flush();
		await session.close();
		const sessionFile = session.getSessionFile()!;
		beforeOpen?.(sessionFile);
		const asyncRead = vi.spyOn(blobStore.BlobStore.prototype, "get");
		const syncRead = vi.spyOn(blobStore.BlobStore.prototype, "getSync");
		const resumed = await SessionManager.open(sessionFile, sessionDir, undefined, { suppressBreadcrumb: true });
		const entry = resumed.getEntry(compactionId);
		const frames =
			entry?.type === "compaction" ? snapcompact.getPreservedArchive(entry.preserveData)?.frames : undefined;
		const images = imageDataIn(resumed.buildSessionContext().messages);
		await resumed.close();
		return { frames: frames ?? [], images, asyncRead, syncRead };
	}

	it("leaves frame blobs unread on resume and reads only the newest frames within budget", async () => {
		const { frames, images, asyncRead, syncRead } = await resume(makeArchive(false, 10));
		expect(asyncRead).not.toHaveBeenCalled();
		expect(frames.every(frame => frame.data.startsWith("blob:sha256:"))).toBe(true);
		expect(new Set(images)).toEqual(new Set([3, 4, 5, 6, 7, 8, 9].map(frameData)));
		expect(syncRead).toHaveBeenCalledTimes(7);
	});

	it("prices blob-backed legacy frames by payload bytes for the crash guard", async () => {
		const { frames, images, syncRead } = await resume(makeArchive(true, 10));
		expect(frames[0]?.data).toStartWith("blob:sha256:");
		expect(images).toEqual([]);
		expect(syncRead).not.toHaveBeenCalled();
	});

	it("drops a missing frame blob instead of sending its reference", async () => {
		const { frames, images } = await resume(makeArchive(false, 1), file => {
			const hash = fs.readFileSync(file, "utf8").match(/blob:sha256:([0-9a-f]{64})/)![1];
			fs.rmSync(path.join(getBlobsDir(), hash), { force: true });
		});
		expect(frames[0]?.data).toStartWith("blob:sha256:");
		expect(images).toEqual([]);
	});
});
