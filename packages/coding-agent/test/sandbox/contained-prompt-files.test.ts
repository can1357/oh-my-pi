/**
 * CLI prompt files under the OS sandbox: contained code can rewrite them inside the workspace, so
 * omp reads them (and the append file's `@` imports) only as a contained process could (the sandbox
 * host decides each open).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { PromptFiles } from "@oh-my-pi/pi-coding-agent/system-prompt";
import { SandboxRuntime } from "@oh-my-pi/pi-coding-agent/sandbox/runtime";
import { cfgSandboxDenyRead, cfgSandboxFallback } from "@oh-my-pi/pi-coding-agent/sandbox/settings";
import { sandboxHostPoolSize } from "@oh-my-pi/pi-coding-agent/sandbox/shell-client";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	beginContainedSandboxTest,
	type ContainedSandboxTest,
	endContainedSandboxTest,
	SANDBOX_BACKEND_PRESENT,
	SANDBOX_UNAVAILABLE,
} from "../helpers/sandbox-test-state";
import { LeanSessionKit } from "../helpers/sdk-lean-session";

const SECRET = "TOP-SECRET-TOKEN";

let fixture: ContainedSandboxTest;
let kit: LeanSessionKit;
let secret: string;
let appendFile: string;
let sessionManager: SessionManager;

beforeEach(async () => {
	// The kit first: its dir is made under the real tmpdir, which the fixture then spies away.
	kit = new LeanSessionKit("omp-contained-prompt-files-", { keys: ["openai"] });
	fixture = await beginContainedSandboxTest("contained-prompt-files");
	secret = path.join(fixture.outside, "secret.txt");
	appendFile = path.join(fixture.workspace, "append.md");
	fs.writeFileSync(secret, SECRET);
	fs.writeFileSync(path.join(fixture.workspace, "ok.md"), "READABLE-IMPORT");
	fs.writeFileSync(appendFile, "APPEND v1\n");
	cfgSandboxDenyRead.set(fixture.settings, [fixture.outside]);
});

afterEach(async () => {
	try {
		await kit[Symbol.asyncDispose]();
	} finally {
		await endContainedSandboxTest(fixture);
	}
});

function sessionOptions(promptFiles: PromptFiles) {
	sessionManager = SessionManager.inMemory(fixture.workspace);
	return {
		cwd: fixture.workspace,
		agentDir: kit.dir.join("agent"),
		settings: fixture.settings,
		sessionManager,
		promptFiles,
	};
}

/** A session over `promptFiles` whose first head is committed, so the next fold rebuilds from disk. */
async function startWith(promptFiles: PromptFiles): Promise<AgentSession> {
	const session = await kit.start(sessionOptions(promptFiles));
	await session.foldHead();
	return session;
}

const startWithAppendFile = () => startWith({ appendSystemPromptFile: appendFile });

describe.skipIf(!SANDBOX_BACKEND_PRESENT || process.platform === "win32")("prompt files in the sandbox", () => {
	it("leaves a denied @import of the append file literal while a readable one expands", async () => {
		const session = await startWithAppendFile();
		fs.writeFileSync(appendFile, `APPEND v2\n@ok.md\n@${secret}\n`);
		expect(await session.foldHead()).toBe("folded");
		const text = session.systemPrompt.join("\n");
		expect(text).toContain("READABLE-IMPORT");
		expect(text).toContain(`@${secret}`);
		expect(text).not.toContain(SECRET);
	});

	it.each(["systemPromptFile", "systemPromptTemplateFile", "appendSystemPromptFile"] as const)(
		"keeps the last %s text when the file becomes a link to a denied file",
		async kind => {
			const file = path.join(fixture.workspace, `${kind}.md`);
			fs.writeFileSync(file, `${kind} v1\n`);
			const session = await startWith({ [kind]: file });
			fs.rmSync(file);
			fs.symlinkSync(secret, file);
			expect(await session.foldHead()).toBe("unchanged");
			const text = session.systemPrompt.join("\n");
			expect(text).toContain(`${kind} v1`);
			expect(text).not.toContain(SECRET);
		},
	);

	it("fails the first build with an error naming the file and the sandbox when it refuses the file", async () => {
		fs.rmSync(appendFile);
		fs.symlinkSync(secret, appendFile);
		const error = await kit.start(sessionOptions({ appendSystemPromptFile: appendFile })).catch(e => e);
		expect(error).toBeInstanceOf(Error);
		expect(error.message).toContain(appendFile);
		expect(error.message).toContain("sandbox");
		expect(error.message).not.toContain(SECRET);
		// The failed start leaves no pooled files host of its session behind.
		expect(sandboxHostPoolSize(`files:${sessionManager.getSessionId()}`)).toBe(0);
	});

	it("leaves no files host pooled when a rebuild in flight outlives dispose", async () => {
		const session = await startWithAppendFile();
		fs.writeFileSync(appendFile, "APPEND v2\n");
		const gate = Promise.withResolvers<void>();
		const entered = Promise.withResolvers<void>();
		const settings = SandboxRuntime.settings.bind(SandboxRuntime);
		// Holds the rebuild's contained read before it acquires the host, until dispose has released it.
		vi.spyOn(SandboxRuntime, "settings").mockImplementation(async () => {
			if (new Error().stack?.includes("withContainedFileAccess")) {
				entered.resolve();
				await gate.promise;
			}
			return settings();
		});
		const fold = session.foldHead();
		await entered.promise;
		try {
			await session.dispose();
		} finally {
			gate.resolve();
		}
		await fold;
		expect(sandboxHostPoolSize(`files:${sessionManager.getSessionId()}`)).toBe(0);
	}, 10_000);

	it("keeps the last text, without hanging, when the append file becomes a FIFO", async () => {
		const session = await startWithAppendFile();
		fs.rmSync(appendFile);
		expect(Bun.spawnSync(["mkfifo", appendFile]).exitCode).toBe(0);
		expect(await session.foldHead()).toBe("unchanged");
		expect(session.systemPrompt.join("\n")).toContain("APPEND v1");
	}, 20_000);
});

describe("prompt files under `fallback: block` without a backend", () => {
	it("are read in-process: no contained process can run, so the session still starts", async () => {
		SandboxRuntime.resetForTest(SANDBOX_UNAVAILABLE);
		cfgSandboxFallback.set(fixture.settings, "block");
		const session = await startWithAppendFile();
		expect(session.systemPrompt.join("\n")).toContain("APPEND v1");
	});
});
