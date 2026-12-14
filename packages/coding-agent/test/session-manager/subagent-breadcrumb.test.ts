import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { readTerminalBreadcrumbEntry } from "@oh-my-pi/pi-coding-agent/session/session-paths";
import { getTerminalId } from "@oh-my-pi/pi-coding-agent/utils/ttyid";
import { getConfigRootDir, getTerminalSessionsDir, setAgentDir } from "@oh-my-pi/pi-utils";

import { makeAssistantMessage } from "./helpers";

/** Synchronously seed the per-terminal breadcrumb (write is otherwise fire-and-forget). */
function writeBreadcrumb(cwd: string, sessionFile: string): void {
	const terminalId = getTerminalId();
	if (!terminalId) throw new Error("Expected a terminal id for breadcrumb test");
	fs.mkdirSync(getTerminalSessionsDir(), { recursive: true });
	fs.writeFileSync(path.join(getTerminalSessionsDir(), terminalId), `${cwd}\n${sessionFile}\n`);
}

async function writeSession(session: SessionManager, content: string): Promise<void> {
	session.appendMessage({ role: "user", content, timestamp: 1 });
	session.appendMessage(makeAssistantMessage());
	await session.close();
}

describe("SessionManager subagent breadcrumb isolation", () => {
	let testAgentDir: string;
	let cwd: string;
	let mainFile: string;
	let subFile: string;
	const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
	const originalTmuxPane = process.env.TMUX_PANE;

	beforeEach(async () => {
		// Deterministic, non-TTY terminal id so breadcrumb read/write is stable.
		process.env.TMUX_PANE = "%subagent-breadcrumb-test";
		testAgentDir = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-subagent-crumb-"));
		setAgentDir(testAgentDir);
		cwd = path.join(testAgentDir, "project");
		fs.mkdirSync(cwd, { recursive: true });

		const main = SessionManager.create(cwd);
		mainFile = main.getSessionFile()!;
		await writeSession(main, "main work");
		writeBreadcrumb(cwd, mainFile);
		// Subagent sessions live in `<parent>/<id>.jsonl`, open in the parent's TTY, and rely on suppression.
		const artifactsDir = mainFile.slice(0, -".jsonl".length);
		fs.mkdirSync(artifactsDir, { recursive: true });
		subFile = path.join(artifactsDir, "Worker.jsonl");
		const sub = await SessionManager.open(subFile, undefined, undefined, {
			initialCwd: path.dirname(mainFile),
			suppressBreadcrumb: true,
			parentSession: mainFile,
		});
		await writeSession(sub, "subagent work");
	});

	afterEach(async () => {
		if (originalTmuxPane === undefined) delete process.env.TMUX_PANE;
		else process.env.TMUX_PANE = originalTmuxPane;
		setAgentDir(originalAgentDir || path.join(getConfigRootDir(), "agent"));
		if (!originalAgentDir) delete process.env.PI_CODING_AGENT_DIR;
		await fsp.rm(testAgentDir, { recursive: true, force: true });
	});

	it("keeps --continue on the parent, recovering a stale breadcrumb inside a subagent artifacts dir", async () => {
		expect((await readTerminalBreadcrumbEntry())?.sessionFile).toBe(mainFile);
		for (const crumb of [mainFile, subFile]) {
			writeBreadcrumb(cwd, crumb);
			const resumed = await SessionManager.continueRecent(cwd);
			const dump = JSON.stringify(resumed.getEntries());
			await resumed.close();
			expect(resumed.getSessionFile()).toBe(path.resolve(mainFile));
			expect(dump).toContain("main work");
			expect(dump).not.toContain("subagent work");
		}
	});

	it("records the parent only when opening a fresh child, omitting it when there is none", async () => {
		expect(JSON.parse((await Bun.file(subFile).text()).split("\n")[1]).parentSession).toBe(mainFile);
		const resumed = await SessionManager.open(subFile, undefined, undefined, { parentSession: `${mainFile}.x` });
		const orphanFile = path.join(testAgentDir, "orphan.jsonl");
		const orphan = await SessionManager.open(orphanFile, undefined, undefined, { initialCwd: cwd });
		await Promise.all([resumed.close(), orphan.close()]);
		expect(resumed.getHeader()?.parentSession).toBe(mainFile);
		expect(orphan.getHeader()?.parentSession).toBeUndefined();
	});
});
