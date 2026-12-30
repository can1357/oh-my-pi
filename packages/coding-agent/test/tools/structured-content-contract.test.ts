import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { GlobTool } from "@oh-my-pi/pi-coding-agent/tools/glob";
import { GrepTool } from "@oh-my-pi/pi-coding-agent/tools/grep";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { writeArchive } from "@oh-my-pi/pi-utils/ar";
import type { AgentToolContext, AgentToolResult } from "@oh-my-pi/pi-agent-core";

const PROGRAMMATIC = { programmatic: true } as AgentToolContext;

let artifactCounter = 0;

function createSession(cwd: string, overrides: Partial<ToolSession> = {}): ToolSession {
	const sessionDir = path.join(cwd, "session");
	return {
		cwd,
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		getArtifactsDir: () => sessionDir,
		allocateOutputArtifact: async () => {
			fs.mkdirSync(path.join(sessionDir, "local"), { recursive: true });
			const id = String(++artifactCounter);
			return { id, path: path.join(sessionDir, "local", `${id}.log`) };
		},
		settings: Settings.isolated(),
		...overrides,
	} as unknown as ToolSession;
}

function tempDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "structured-contract-"));
	return dir;
}

const structured = (result: AgentToolResult<unknown>) =>
	(result.details as { structuredContent?: unknown } | undefined)?.structuredContent;

describe("built-in structuredContent contract", () => {
	it("omits structuredContent from direct model calls", async () => {
		const dir = tempDir();
		fs.writeFileSync(path.join(dir, "a.txt"), "alpha\n");
		const read = new ReadTool(createSession(dir));
		const readResult = await read.execute("direct-read", { path: "a.txt" });
		expect(structured(readResult)).toBeUndefined();
		const bash = new BashTool(createSession(dir));
		const bashResult = await bash.execute("direct-bash", { command: "printf hi" });
		expect(structured(bashResult)).toBeUndefined();
	}, 30_000);
	it("bash: exit 0, non-zero, timeout, and background start", async () => {
		const dir = tempDir();
		const tool = new BashTool(createSession(dir));
		const ok = await tool.execute("b1", { command: "printf hi" }, undefined, undefined, PROGRAMMATIC);
		const okValue = structured(ok) as {
			output: string;
			exit_code: number | null;
			timed_out: boolean;
			truncated: boolean;
		};
		expect(okValue).toEqual({ output: "hi", exit_code: 0, timed_out: false, truncated: false });

		const failing = await tool.execute("b2", { command: "exit 3" }, undefined, undefined, PROGRAMMATIC);
		const failValue = structured(failing) as { output: string; exit_code: number | null; timed_out: boolean };
		expect(failValue.exit_code).toBe(3);
		expect(failValue.timed_out).toBe(false);

		const timedOut = await tool.execute("b3", { command: "sleep 5", timeout: 1 }, undefined, undefined, PROGRAMMATIC);
		const timeoutValue = structured(timedOut) as { output: string; exit_code: number | null; timed_out: boolean };
		expect(timeoutValue.timed_out).toBe(true);
		// A killed command has no exit status of its own: never an invented 0.
		expect(timeoutValue.exit_code).toBeNull();
	}, 30_000);

	it("bash: a real background-start result reports no exit status", async () => {
		const dir = tempDir();
		const asyncJobManager = new AsyncJobManager({ onJobComplete: async () => {} });
		try {
			const tool = new BashTool(createSession(dir, { getSessionId: () => "test-session", asyncJobManager }));
			const result = await tool.execute(
				"b-bg",
				{
					command: "printf 'start\\n'; sleep 0.15; printf 'done\\n'",
					timeout: 1.05,
				},
				undefined,
				undefined,
				PROGRAMMATIC,
			);
			expect(result.details?.async?.state).toBe("running");
			const value = structured(result) as {
				output: string;
				exit_code: number | null;
				timed_out: boolean;
				truncated: boolean;
			};
			expect(value.exit_code).toBeNull();
			expect(value.timed_out).toBe(false);
			expect(value.truncated).toBe(false);
			expect(value.output).toContain("[backgrounded as ");
			const jobId = result.details?.async?.jobId;
			if (jobId) await asyncJobManager.getJob(jobId)?.promise;
		} finally {
			await asyncJobManager.dispose();
		}
	}, 30_000);

	it("glob: files, count, truncation, timeout", async () => {
		const dir = tempDir();
		fs.writeFileSync(path.join(dir, "a.ts"), "");
		fs.writeFileSync(path.join(dir, "b.ts"), "");
		const tool = new GlobTool(createSession(dir));
		const result = await tool.execute("g1", { path: "*.ts" }, undefined, undefined, PROGRAMMATIC);
		const value = structured(result) as { files: string[]; count: number; truncated: boolean; timedOut?: boolean };
		expect(value.files.sort()).toEqual(["a.ts", "b.ts"]);
		expect(value.count).toBe(2);
		expect(value.truncated).toBe(false);
		expect(value.timedOut).toBeUndefined();

		const empty = await tool.execute("g2", { path: "*.zzz" }, undefined, undefined, PROGRAMMATIC);
		const emptyValue = structured(empty) as { files: string[]; count: number; truncated: boolean };
		expect(emptyValue).toEqual({ files: [], count: 0, truncated: false });

		// A scan that hits its deadline reports the incomplete set and `timedOut: true`.
		const slow = new GlobTool(createSession(dir), {
			operations: {
				exists: () => true,
				glob: async () => {
					// A custom backend that never answers: the tool's deadline fires and reports the
					// scan as incomplete rather than waiting.
					const never = Promise.withResolvers<string[]>();
					await never.promise;
					return [];
				},
			},
			timeoutMs: 20,
		});
		const timedOut = await slow.execute("g3", { path: "*.ts" }, undefined, undefined, PROGRAMMATIC);
		const timedOutValue = structured(timedOut) as {
			files: string[];
			count: number;
			truncated: boolean;
			timedOut?: boolean;
		};
		expect(timedOutValue.timedOut).toBe(true);
		// A timed-out scan is an incomplete set: both flags report it.
		expect(timedOutValue.truncated).toBe(true);
		expect(timedOutValue.count).toBe(0);
	}, 30_000);

	it("grep: matches, count, files, truncation", async () => {
		const dir = tempDir();
		fs.writeFileSync(path.join(dir, "hay.txt"), "needle\nneedle\nother\n");
		fs.writeFileSync(path.join(dir, "other.txt"), "nothing here\n");
		const tool = new GrepTool(createSession(dir));
		const result = await tool.execute("gr1", { pattern: "needle", path: dir }, undefined, undefined, PROGRAMMATIC);
		const value = structured(result) as {
			matches: Array<{ path: string; line: number; text: string }>;
			count: number;
			files: string[];
			truncated: boolean;
		};
		expect(value.count).toBe(2);
		expect(value.files).toEqual(["hay.txt"]);
		expect(value.matches).toEqual([
			{ path: "hay.txt", line: 1, text: "needle" },
			{ path: "hay.txt", line: 2, text: "needle" },
		]);
		expect(value.truncated).toBe(false);

		const none = await tool.execute("gr2", { pattern: "absent", path: dir }, undefined, undefined, PROGRAMMATIC);
		const noneValue = structured(none) as { matches: unknown[]; count: number; files: string[]; truncated: boolean };
		expect(noneValue).toEqual({ matches: [], count: 0, files: [], truncated: false });

		// A match line wider than the column cap sets `linesTruncated`, which the programmatic
		// contract reports as `truncated: true`.
		fs.writeFileSync(path.join(dir, "wide.txt"), `${"y".repeat(5000)} needle ${"z".repeat(5000)}\n`);
		const wide = await tool.execute(
			"gr3",
			{ pattern: "needle", path: path.join(dir, "wide.txt") },
			undefined,
			undefined,
			PROGRAMMATIC,
		);
		const wideValue = structured(wide) as { count: number; truncated: boolean };
		expect(wideValue.count).toBe(1);
		expect(wideValue.truncated).toBe(true);
	}, 30_000);
});

describe("read structuredContent boundary coverage", () => {
	it("projects an archive member read and a directory listing", async () => {
		const dir = tempDir();
		const archivePath = path.join(dir, "fixture.zip");
		await writeArchive(archivePath, "zip", [["pkg/README.md", "# Archive README\nLine 2\n"]]);
		const tool = new ReadTool(createSession(dir));
		const member = await tool.execute(
			"ar1",
			{ path: `${archivePath}:pkg/README.md` },
			undefined,
			undefined,
			PROGRAMMATIC,
		);
		const memberValue = structured(member) as { text: string; truncated: boolean };
		expect(memberValue.text).toContain("# Archive README");
		expect(memberValue.truncated).toBe(false);

		const listing = await tool.execute("ar2", { path: archivePath }, undefined, undefined, PROGRAMMATIC);
		const listingValue = structured(listing) as { text: string; truncated: boolean };
		expect(listingValue.text).toContain("pkg");
	}, 30_000);

	it("projects an in-memory editor buffer read", async () => {
		const dir = tempDir();
		// The path must exist for the read to reach the text pipeline, where the editor's buffer
		// overrides disk.
		const target = path.join(dir, "virtual.txt");
		fs.writeFileSync(target, "stale disk copy\n");
		const bridge = {
			capabilities: { readTextFile: true },
			readTextFile: async () => "from editor memory\nsecond line\n",
		};
		const tool = new ReadTool(
			createSession(dir, {
				getClientBridge: () => bridge as never,
			}),
		);
		const result = await tool.execute("mem1", { path: target }, undefined, undefined, PROGRAMMATIC);
		const value = structured(result) as { text: string; truncated: boolean };
		expect(value.text).toContain("from editor memory");
		expect(value.truncated).toBe(false);
	}, 30_000);
});

describe("spilled built-in structuredContent persistence", () => {
	it("strips structuredContent from the persisted copy when the result spilled, keeping it in memory", async () => {
		const dir = tempDir();
		const manager = SessionManager.create(dir, dir);
		await manager.ensureOnDisk();
		try {
			const inMemoryDetails = {
				structuredContent: { output: "x".repeat(1000), exit_code: 0, timed_out: false },
				meta: { truncation: { artifactId: "42" } },
			};
			const result = {
				content: [{ type: "text" as const, text: "x".repeat(1000) }],
				details: inMemoryDetails,
			};
			manager.appendMessage({
				role: "toolResult",
				toolCallId: "bash-spilled",
				toolName: "bash",
				content: result.content,
				details: result.details,
				isError: false,
				timestamp: Date.now(),
			});
			// A non-spilled built-in result keeps its structured content on disk.
			const unspilledDetails = {
				structuredContent: { files: ["a.ts"], count: 1, truncated: false },
			};
			manager.appendMessage({
				role: "toolResult",
				toolCallId: "glob-unspilled",
				toolName: "glob",
				content: [{ type: "text" as const, text: "a.ts" }],
				details: unspilledDetails,
				isError: false,
				timestamp: Date.now(),
			});
			await manager.flush();
			const lines = (await Bun.file(manager.getSessionFile()!).text()).trim().split("\n");
			const find = (id: string) =>
				lines.map(line => JSON.parse(line)).find(entry => entry.message?.toolCallId === id)?.message;
			expect(find("bash-spilled").details).not.toHaveProperty("structuredContent");
			expect(find("glob-unspilled").details.structuredContent).toEqual(unspilledDetails.structuredContent);
			// The live object is untouched.
			expect(inMemoryDetails.structuredContent.output).toHaveLength(1000);
		} finally {
			await manager.close();
		}
	}, 30_000);
});
