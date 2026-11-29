import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { Skill } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { formatRawOutputNotice } from "@oh-my-pi/pi-coding-agent/tools/output-meta-format";
import { Shell } from "@oh-my-pi/pi-natives";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { toolText } from "./helpers/tool-text";

afterEach(() => {
	mock.restore();
});

function makeSession(settings: Record<string, unknown> = {}): ToolSession {
	return {
		cwd: "/tmp",
		hasUI: false,
		skills: [],
		getSessionFile: () => null,
		settings: Settings.isolated({
			"async.enabled": false,
			"bash.autoBackground.enabled": false,
			"bash.autoBackground.thresholdMs": 60_000,
			"bashInterceptor.enabled": false,
			"astGrep.enabled": false,
			"astEdit.enabled": false,
			"grep.enabled": false,
			"glob.enabled": false,
			...settings,
		}),
		getClientBridge: () => undefined,
	} as unknown as ToolSession;
}

describe("BashTool execution results", () => {
	it("persists the entire bounded trace when its JSON exceeds 200 KB", async () => {
		const tool = new BashTool(makeSession());
		const result = await tool.execute("call-large-trace", { command: "printf '%0210000d' 0" }, undefined, () => {});
		const trace = result.details?.trace;
		expect(trace).toBeDefined();
		expect(JSON.stringify(trace).length).toBeGreaterThan(200_000);
		expect(trace?.history?.some(event => event.kind === "Output")).toBe(true);
	});

	it.each([
		{ wallTimeMs: 0, noticeCount: 1 },
		{ wallTimeMs: 1000, noticeCount: 2 },
	])("preserves timing-like stdout in shell views at $wallTimeMs ms", async ({ wallTimeMs, noticeCount }) => {
		let now = 0;
		spyOn(performance, "now").mockImplementation(() => now);
		const realRun = Shell.prototype.run;
		spyOn(Shell.prototype, "run").mockImplementation(async function (this: Shell, options, onChunk) {
			const result = await realRun.call(this, options, onChunk);
			now = wallTimeMs;
			return result;
		});
		const tool = new BashTool(makeSession());
		const args = {
			command: `printf '[took %.2fs]\\n' ${wallTimeMs / 1000}`,
		};
		const result = await tool.execute("call-timing-output", args);
		const timingOutput = `[took ${(wallTimeMs / 1000).toFixed(2)}s]`;
		const text = result.content.find(c => c.type === "text")?.text ?? "";
		expect(result.details?.wallTimeMs).toBe(wallTimeMs);
		expect(text.match(/\[took \d+\.\d{2}s\]/gu)).toHaveLength(noticeCount);
		for (const expanded of [false, true]) {
			const rendered = toolText({ name: "bash", args, result, expanded });
			expect(rendered.match(/\[took \d+\.\d{2}s\]/gu)).toEqual([timingOutput]);
		}
	});

	it("resolves with an error result carrying execution details instead of throwing", async () => {
		const tool = new BashTool(makeSession());
		const result = await tool.execute("call-fail", { command: "exit 3" });

		// A completed command that failed is a non-throwing error result so the
		// renderer keeps the wall time / timeout / exit-code footer.
		expect(result.isError).toBe(true);
		expect(result.details?.exitCode).toBe(3);
		expect(result.details?.timeoutSeconds).toBe(300);
		expect(typeof result.details?.wallTimeMs).toBe("number");

		// The LLM-facing text still states the exit code verbatim.
		const text = result.content.find(c => c.type === "text")?.text ?? "";
		expect(text).toContain("[exit code 3]");
	});

	it("says a command that printed nothing exited cleanly, so an empty result reads as success", async () => {
		const tool = new BashTool(makeSession());

		const result = await tool.execute("call-silent", { command: "true" });

		expect(result.isError).toBeUndefined();
		expect(result.content.find(c => c.type === "text")?.text).toStartWith("(no output, exit code 0)");
	});

	// The abort-notice tests below stub `Shell.run` so they hold on PR CI too,
	// which restores main-built native addons (or fetches the npm release) that
	// predate `ShellRunResult.exited`; the real-shell propagation suite later
	// in this file covers the native flag where the addon is built from source.
	it("marks a call that errexit cut short, so the model sees how it ended", async () => {
		spyOn(Shell.prototype, "run").mockImplementation(function (this: Shell, _options, _onChunk) {
			return Promise.resolve({
				exitCode: 1,
				cancelled: false,
				timedOut: false,
				workingDir: process.cwd(),
				movedCwd: false,
				errexit: true,
				exited: true,
			});
		});
		const tool = new BashTool(makeSession());
		const result = await tool.execute("call-errexit-abort", { command: "set -e; false; echo after" });

		// The abort still reads as a plain failed exit; the notice is the only
		// thing that tells the model the call ended through errexit (#18879).
		expect(result.isError).toBe(true);
		const text = result.content.find(c => c.type === "text")?.text ?? "";
		expect(text).toContain("[ended by exit/errexit]");
		expect(text).toContain("[exit code 1]");
		expect(text).not.toContain("never ran");
	});

	it("marks a call an explicit exit cut short, even when it succeeds", async () => {
		spyOn(Shell.prototype, "run").mockImplementation(function (this: Shell, _options, onChunk) {
			onChunk?.(null, "before\n");
			return Promise.resolve({
				exitCode: 0,
				cancelled: false,
				timedOut: false,
				workingDir: process.cwd(),
				movedCwd: false,
				errexit: false,
				exited: true,
			});
		});
		const tool = new BashTool(makeSession());
		const result = await tool.execute("call-exit-early", { command: "echo before; exit 0; echo after" });

		expect(result.isError).toBeUndefined();
		const text = result.content.find(c => c.type === "text")?.text ?? "";
		expect(text).toContain("before");
		expect(text).toContain("[ended by exit/errexit]");
		expect(text).not.toContain("never ran");
	});

	it("leaves a plain failing command unmarked, so only aborts carry the notice", async () => {
		const tool = new BashTool(makeSession());
		const result = await tool.execute("call-plain-fail", { command: "false; echo after" });

		expect(result.isError).toBeUndefined();
		const text = result.content.find(c => c.type === "text")?.text ?? "";
		expect(text).toContain("after");
		expect(text).not.toContain("[ended by exit/errexit");
	});

	it("returns a warning-state timeout result with one timeout notice", async () => {
		// Keep the real native subprocess timeout path, but compress its backend
		// deadline; BashTool must still report the user-facing one-second timeout.
		const realRun = Shell.prototype.run;
		spyOn(Shell.prototype, "run").mockImplementation(function (this: Shell, options, onChunk) {
			return realRun.call(this, { ...options, timeoutMs: 20 }, onChunk);
		});
		const tool = new BashTool(makeSession());
		const result = await tool.execute("call-timeout", {
			command: "sleep 3",
			timeout: 1,
		});

		expect(result.isError).toBe(true);
		expect(result.details?.timedOut).toBe(true);
		const text = result.content.find(c => c.type === "text")?.text ?? "";
		expect(text.match(/\[timed out after 1s\]/gu)).toHaveLength(1);
	});

	it("preserves the executor cancellation notice without classifying it as a timeout", async () => {
		const dispatched = Promise.withResolvers<void>();
		const realRun = Shell.prototype.run;
		spyOn(Shell.prototype, "run").mockImplementation(function (this: Shell, options, onChunk) {
			dispatched.resolve();
			return realRun.call(this, options, onChunk);
		});
		const tool = new BashTool(makeSession());
		const controller = new AbortController();
		const execution = tool.execute("call-cancel", { command: "sleep 3" }, controller.signal);
		await dispatched.promise;
		controller.abort();

		const error = await execution.catch(error => error);
		expect(error).toBeInstanceOf(Error);
		const message = (error as Error).message;
		expect(message.match(/\[cancelled\]/gu)).toHaveLength(1);
		expect(message).not.toContain("[aborted]");
	});

	it("returns a success result with no exit-code detail for a zero exit", async () => {
		const tool = new BashTool(makeSession());
		const result = await tool.execute("call-ok", { command: "printf hi" });

		expect(result.isError).toBeUndefined();
		expect(result.details?.exitCode).toBeUndefined();
		const text = result.content.find(c => c.type === "text")?.text ?? "";
		expect(text).toContain("hi");
		expect(text).not.toContain("[exit code");
	});

	it("exposes the session identity to the command over a stale value in its shell", async () => {
		const tool = new BashTool({
			...makeSession(),
			getSessionId: () => "session-fg-shell",
			sessionManager: { getSessionId: () => "session-fg" },
		} as unknown as ToolSession);
		// The session's persistent shell carries a value an earlier command (or a parent omp) left behind.
		await tool.execute("call-stale", {
			command: "export PI_SESSION_FILE=/stale/parent.jsonl",
		});
		const result = await tool.execute("call-env", {
			command: `printf '%s|%s|%s|' "$PI_SESSION_ID" "$PI_SESSION_FILE" "$OMP_BASH_SESSION"`,
		});
		const [id, file, tag] = (result.content.find(c => c.type === "text")?.text ?? "").split("|");
		expect(id).toBe("session-fg");
		// The leftover-process membership tag (exec/session-processes.ts), scoped to this process.
		expect(tag).toBe(`session-fg@${process.pid}`);
		// Empty, not the stale path: the session is not persisted.
		expect(file).toBe("");
	});

	it("gives each command the id of the tool call running it", async () => {
		const tool = new BashTool(makeSession());
		// An earlier command in the session's persistent shell (or a parent omp) left a value behind.
		await tool.execute("call-stale", {
			command: "export PI_TOOL_CALL_ID=toolu_stale",
		});
		for (const id of ["toolu_first", "toolu_second"]) {
			const result = await tool.execute(id, {
				command: `printf '%s|' "$PI_TOOL_CALL_ID"`,
			});
			expect((result.content.find(c => c.type === "text")?.text ?? "").split("|")[0]).toBe(id);
		}
	});

	it("gives a call the identity of the session it started in, even if the session changes before it runs", async () => {
		let sessionId = "session-a";
		const tool = new BashTool({
			...makeSession(),
			getSessionId: () => sessionId,
			getSessionFile: () => path.resolve(`/sessions/${sessionId}.jsonl`),
		} as unknown as ToolSession);
		const probe = `printf '%s|%s|' "$PI_SESSION_ID" "$PI_SESSION_FILE"`;
		const fields = (result: { content: readonly { type: string; text?: string }[] }) =>
			(result.content.find(c => c.type === "text")?.text ?? "").split("|").slice(0, 2);

		const pending = tool.execute("call-a", { command: probe });
		// e.g. `/fork` landing after the call started but before its shell runs.
		sessionId = "session-b";
		expect(fields(await pending)).toEqual(["session-a", path.resolve("/sessions/session-a.jsonl")]);

		expect(fields(await tool.execute("call-b", { command: probe }))).toEqual([
			"session-b",
			path.resolve("/sessions/session-b.jsonl"),
		]);
	});

	it("keeps the raw diagnostics when a minimized failure cannot be persisted as an artifact", async () => {
		// The native minimizer streams the raw bytes live, then reports a lossy
		// summary. This session has no artifact allocator (the `ToolSession`
		// contract makes it optional), so the original capture has nowhere to go:
		// substituting the summary would silently drop every actionable line.
		const rawOutput =
			"test/event-cache.e2e-spec.ts:281:5 error TS2304 Cannot find name 'foo'\n" +
			"test/event-cache.e2e-spec.ts:300:9 error TS2345 Argument of type 'string' is not assignable\n";
		spyOn(Shell.prototype, "run").mockImplementation(function (this: Shell, options, onChunk) {
			onChunk?.(null, rawOutput);
			return Promise.resolve({
				exitCode: 1,
				cancelled: false,
				timedOut: false,
				workingDir: process.cwd(),
				movedCwd: false,
				errexit: false,
				exited: false,
				minimized: {
					filter: "lint",
					text: "test/event-cache.e2e-spec.ts:281-405 multiple ... errors\n",
					originalText: rawOutput,
					inputBytes: Buffer.byteLength(rawOutput, "utf-8"),
					outputBytes: 54,
				},
			});
		});

		const tool = new BashTool(makeSession());
		const result = await tool.execute("call-minimized-unpersisted", {
			command: "pnpm lint",
		});

		expect(result.isError).toBe(true);
		expect(result.details?.exitCode).toBe(1);
		const text = result.content.find(c => c.type === "text")?.text ?? "";
		expect(text).toContain("TS2304 Cannot find name 'foo'");
		expect(result.details?.meta?.minimized).toBeUndefined();
	});

	it("records the minimizer's filter and byte counts with the saved raw output", async () => {
		const rawOutput = `${"src/a.ts:1:1 error TS2304 Cannot find name 'foo'\n".repeat(40)}`;
		const minimizedText = "src/a.ts: 40 errors TS2304\n";
		spyOn(Shell.prototype, "run").mockImplementation(function (this: Shell, _options, onChunk) {
			onChunk?.(null, rawOutput);
			return Promise.resolve({
				exitCode: 1,
				cancelled: false,
				timedOut: false,
				workingDir: process.cwd(),
				movedCwd: false,
				errexit: false,
				exited: false,
				minimized: {
					filter: "lint",
					text: minimizedText,
					originalText: rawOutput,
					inputBytes: Buffer.byteLength(rawOutput, "utf-8"),
					outputBytes: Buffer.byteLength(minimizedText, "utf-8"),
				},
			});
		});
		const artifactsDir = await fs.mkdtemp(path.join(os.tmpdir(), "bash-minimized-meta-"));
		// Sequential ids like the session's spill manager. Output that fits inline claims
		// no spill, so the raw original gets the first id.
		let nextId = 1;
		const session = {
			...makeSession(),
			allocateOutputArtifact: async () => {
				const id = String(nextId++);
				return { id, path: path.join(artifactsDir, `${id}.log`) };
			},
		} as unknown as ToolSession;

		try {
			const args = { command: "pnpm lint" };
			const result = await new BashTool(session).execute("call-minimized-meta", args);

			expect(result.details?.meta?.minimized).toEqual({
				filter: "lint",
				inputBytes: Buffer.byteLength(rawOutput, "utf-8"),
				outputBytes: Buffer.byteLength(minimizedText, "utf-8"),
				artifactId: "1",
			});
			const text = result.content.find(c => c.type === "text")?.text ?? "";
			expect(text).toContain(formatRawOutputNotice("1"));
			expect(text).not.toContain("Minimized");
			expect(await Bun.file(path.join(artifactsDir, "1.log")).text()).toBe(rawOutput);

			const rendered = toolText({ name: "bash", args, result, width: 160 });
			expect(rendered).toContain(`${currentTheme().symbols.symbol("icon.minimize")} lint 1.9KB → 27B`);
		} finally {
			await fs.rm(artifactsDir, { recursive: true, force: true });
		}
	});

	it("preserves final-stage output when a pipeline ends in head or tail", async () => {
		const tool = new BashTool(makeSession());

		for (const scenario of [
			{ command: "seq 1 5 | head -n2", expected: "1\n2" },
			{ command: "seq 1 5 | tail -n2", expected: "4\n5" },
		]) {
			const result = await tool.execute(`call-pipeline-${scenario.expected[0]}`, { command: scenario.command });
			const text = result.content.find(c => c.type === "text")?.text ?? "";
			const stdout = text.replace(/\n\n\[took \d+\.\d{2}s\]$/, "").trimEnd();

			expect(result.isError).toBeUndefined();
			expect(stdout).toBe(scenario.expected);
		}
	});
});

// Needs this PR's rust; PR CI restores main-built addons (or fetches the npm
// release), neither of which exposes `ShellRunResult.exited` yet, so the
// real-shell propagation cases run only where the addon is built from this
// source: locally and on main.
describe.skipIf(process.env.GITHUB_EVENT_NAME === "pull_request")("bash abort notices through the real shell", () => {
	it("propagates an errexit abort through the segmented-chain runner", async () => {
		const tool = new BashTool(makeSession());
		const result = await tool.execute("call-errexit-abort-real", { command: "set -e; false; echo after" });

		expect(result.isError).toBe(true);
		const text = result.content.find(c => c.type === "text")?.text ?? "";
		expect(text).not.toContain("after");
		expect(text).toContain("[ended by exit/errexit]");
		expect(text).toContain("[exit code 1]");
	});

	it("propagates an errexit abort through the single-run path", async () => {
		const tool = new BashTool(makeSession({ "shellMinimizer.enabled": false }));
		const result = await tool.execute("call-errexit-abort-unsegmented", { command: "set -e; false; echo after" });

		expect(result.isError).toBe(true);
		const text = result.content.find(c => c.type === "text")?.text ?? "";
		expect(text).not.toContain("after");
		expect(text).toContain("[ended by exit/errexit]");
		expect(text).toContain("[exit code 1]");
	});

	it("propagates an explicit exit at a zero status", async () => {
		const tool = new BashTool(makeSession());
		const result = await tool.execute("call-exit-early-real", { command: "echo before; exit 0; echo after" });

		expect(result.isError).toBeUndefined();
		const text = result.content.find(c => c.type === "text")?.text ?? "";
		expect(text).toContain("before");
		expect(text).not.toContain("after");
		expect(text).toContain("[ended by exit/errexit]");
	});

	it("marks a trailing exit without claiming commands were skipped", async () => {
		const tool = new BashTool(makeSession());
		const result = await tool.execute("call-trailing-exit", { command: "printf done; exit 3" });

		// The VM sets the flag for a trailing `exit` too, so the notice
		// names the termination path rather than claiming a skip.
		expect(result.isError).toBe(true);
		const text = result.content.find(c => c.type === "text")?.text ?? "";
		expect(text).toContain("done");
		expect(text).toContain("[ended by exit/errexit]");
		expect(text).toContain("[exit code 3]");
		expect(text).not.toContain("never ran");
	});
});

describe("BashTool skill:// working directory", () => {
	async function skillFixture(): Promise<{
		dir: string;
		skillDir: string;
		skill: Skill;
	}> {
		const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "bash-skill-cwd-")));
		const skillDir = path.join(dir, "skill");
		await fs.mkdir(skillDir, { recursive: true });
		await fs.writeFile(path.join(skillDir, "SKILL.md"), "body\n");
		return {
			dir,
			skillDir,
			skill: {
				name: "docs",
				description: "d",
				filePath: path.join(skillDir, "SKILL.md"),
				baseDir: skillDir,
				source: "test",
			},
		};
	}

	it("runs a leading cd into a bare skill URI", async () => {
		const { dir, skill } = await skillFixture();
		try {
			const tool = new BashTool({ ...makeSession(), skills: [skill] });
			const result = await tool.execute("call-skill-cd", {
				command: "cd skill://docs && cat SKILL.md",
			});
			const text = result.content.find(c => c.type === "text")?.text ?? "";

			expect(result.isError).toBeUndefined();
			expect(text).toContain("body");
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
});

describe("BashTool skill:// containment failures", () => {
	async function containedFixture(): Promise<{
		dir: string;
		outsideFile: string;
		skill: Skill;
	}> {
		const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "bash-skill-contained-")));
		const pluginRoot = path.join(dir, "plugin");
		const skillDir = path.join(pluginRoot, "skills", "docs");
		await fs.mkdir(skillDir, { recursive: true });
		await fs.writeFile(path.join(skillDir, "SKILL.md"), "body\n");
		const outsideFile = path.join(dir, "secret.md");
		await fs.writeFile(outsideFile, "outside contents\n");
		return {
			dir,
			outsideFile,
			skill: {
				name: "docs",
				description: "d",
				filePath: outsideFile,
				baseDir: skillDir,
				source: "agent-plugins:user",
				containRoot: pluginRoot,
			},
		};
	}

	it("refuses a read through a symlink past the plugin boundary", async () => {
		const { dir, outsideFile, skill } = await containedFixture();
		await fs.symlink(outsideFile, path.join(skill.baseDir, "leak.md"));
		try {
			const tool = new BashTool({ ...makeSession(), skills: [skill] });
			const result = await tool.execute("call-skill-leak", {
				command: "cat skill://docs/leak.md",
			});
			const text = result.content.find(c => c.type === "text")?.text ?? "";

			expect(result.isError).toBe(true);
			expect(text).not.toContain("outside contents");
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("rejects a working directory past the plugin boundary instead of running in it", async () => {
		const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "bash-skill-contained-")));
		const pluginRoot = path.join(dir, "plugin");
		await fs.mkdir(pluginRoot, { recursive: true });
		const skill: Skill = {
			name: "docs",
			description: "d",
			filePath: path.join(dir, "SKILL.md"),
			baseDir: dir,
			source: "agent-plugins:user",
			containRoot: pluginRoot,
		};
		try {
			const tool = new BashTool({ ...makeSession(), skills: [skill] });

			await expect(
				tool.execute("call-skill-leak-cwd", {
					command: "cd skill://docs && pwd",
				}),
			).rejects.toThrow("resolves outside the plugin root");
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
});
