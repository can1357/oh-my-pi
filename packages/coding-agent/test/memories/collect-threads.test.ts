import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { collectThreads } from "@oh-my-pi/pi-coding-agent/memories";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";

describe("collectThreads", () => {
	let tempDir: string;
	const collect = (activeThreadId?: string) =>
		collectThreads(
			{
				sessionManager: {
					getSessionDir: () => tempDir,
					getCwd: () => tempDir,
					getSessionId: () => "current",
					getStorage: () => new FileSessionStorage(),
				},
			} as unknown as AgentSession,
			activeThreadId,
		);
	const header = (id: string, cwd: string) => `${JSON.stringify({ type: "session", id, cwd })}\n`;
	const summary = async (activeThreadId?: string) =>
		(await collect(activeThreadId)).map(t => [t.id, t.cwd, t.sourceKind]).sort();

	beforeEach(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-collect-threads-test-"));
	});

	afterEach(async () => {
		await fs.rm(tempDir, { recursive: true, force: true });
	});

	it("parses session headers, skips the active thread and non-jsonl files, and degrades malformed entries", async () => {
		await Bun.write(
			path.join(tempDir, "sess-1.jsonl"),
			`${header("custom-id-1", "/projects/my-app")}{"type":"user"}\n`,
		);
		await Bun.write(path.join(tempDir, "active.jsonl"), header("active-thread", "/work"));
		await Bun.write(path.join(tempDir, "notes.txt"), "not a session");
		await Bun.write(path.join(tempDir, "broken.jsonl"), "{invalid json\n");
		// A malformed file degrades to its filename as id and an empty cwd.
		const broken = ["broken", "", "cli"];
		expect(await summary("active-thread")).toEqual([broken, ["custom-id-1", "/projects/my-app", "cli"]]);
	});

	it("falls back to a full read when the header crosses the head-cap boundary", async () => {
		const longTitle = `${JSON.stringify({ type: "title", title: "a".repeat(65530) })}\n`;
		await Bun.write(
			path.join(tempDir, "padded.jsonl"),
			`${longTitle}${header("boundary-id", "/boundary/dir")}tail\n`,
		);
		expect(await summary()).toEqual([["boundary-id", "/boundary/dir", "cli"]]);
	});

	it("extracts the header of a large session without reading its whole body", async () => {
		const filePath = path.join(tempDir, "big-session.jsonl");
		const body = `${JSON.stringify({ type: "assistant", message: "x".repeat(1000) })}\n`.repeat(250);
		await Bun.write(filePath, header("big-id", "/big/project") + body);
		const originalFile = Bun.file.bind(Bun);
		const fileSpy = spyOn(Bun, "file").mockImplementation(((arg: string, options?: BlobPropertyBag) => {
			const file = originalFile(arg, options);
			if (arg === filePath) {
				file.text = async () => {
					throw new Error("full session body read");
				};
			}
			return file;
		}) as typeof Bun.file);
		try {
			expect(await summary()).toEqual([["big-id", "/big/project", "cli"]]);
		} finally {
			fileSpy.mockRestore();
		}
	});
});
