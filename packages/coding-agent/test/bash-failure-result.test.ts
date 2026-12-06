import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { Skill } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { formatOutputNotice, formatRawOutputNotice } from "@oh-my-pi/pi-coding-agent/tools/output-meta-format";
import { DEFAULT_MAX_BYTES } from "@oh-my-pi/pi-coding-agent/tools/streaming-output";
import { Shell } from "@oh-my-pi/pi-natives";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { TempDir } from "@oh-my-pi/pi-utils";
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

function output(result: { content: readonly { type: string; text?: string }[] }): string {
	return result.content.find(part => part.type === "text")?.text ?? "";
}

describe("BashTool execution results", () => {
	it("persists a bounded trace that keeps the newest replay records", async () => {
		const tool = new BashTool(makeSession());
		const result = await tool.execute("call-large-trace", { command: "printf '%0600000d' 0" }, undefined, () => {});
		const trace = result.details?.trace;
		expect(trace).toBeDefined();
		expect(JSON.stringify(trace).length).toBeLessThan(400_000);
		expect(trace?.historyTruncated).toBe(true);
		expect(trace?.history?.some(event => event.kind === "Output")).toBe(true);
	});

	it("flags and notes output the shell stopped delivering, keeping a successful exit", async () => {
		const realRun = Shell.prototype.run;
		spyOn(Shell.prototype, "run").mockImplementation(async function (this: Shell, options, onChunk) {
			const result = await realRun.call(this, options, onChunk);
			return { ...result, outputIncomplete: true };
		});
		const tool = new BashTool(makeSession());
		const result = await tool.execute("call-incomplete-output", { command: "echo first" });
		expect(result.isError).toBeFalsy();
		expect(result.details?.outputIncomplete).toBe(true);
		expect(result.details?.exitCode).toBeUndefined();
		expect(output(result)).toContain("[output incomplete:");
		expect(output(result)).toContain("first");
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
		const text = output(result);
		expect(result.details?.wallTimeMs).toBe(wallTimeMs);
		expect(text.match(/\[took \d+\.\d{2}s\]/gu)).toHaveLength(noticeCount);
		for (const expanded of [false, true]) {
			const rendered = toolText({ name: "bash", args, result, expanded });
			expect(rendered.match(/\[took \d+\.\d{2}s\]/gu)).toEqual([timingOutput]);
		}
	});

	it.each([
		["exit 3", true, 3, "[exit code 3]"],
		["true", undefined, undefined, "(no output, exit code 0)"],
		["printf hi", undefined, undefined, "hi"],
	] as const)("reports the outcome of %s without throwing", async (command, isError, exitCode, text) => {
		const result = await new BashTool(makeSession()).execute("call", { command });
		expect(result.isError).toBe(isError);
		expect(result.details?.exitCode).toBe(exitCode);
		expect(output(result)).toContain(text);
		if (isError) {
			expect(result.details?.timeoutSeconds).toBe(300);
			expect(typeof result.details?.wallTimeMs).toBe("number");
		} else if (command === "printf hi") {
			expect(output(result)).not.toContain("[exit code");
		}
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
		const text = output(result);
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

	it("overrides stale shell values with the session and tool-call identities", async () => {
		const shellSession = "session-fg";
		const tool = new BashTool({
			...makeSession(),
			getSessionId: () => `${shellSession}-shell`,
			sessionManager: { getSessionId: () => shellSession },
		} as unknown as ToolSession);
		await tool.execute("stale", {
			command: "export PI_SESSION_FILE=/stale/parent.jsonl PI_TOOL_CALL_ID=toolu_stale",
		});
		for (const id of ["toolu_first", "toolu_second"]) {
			const result = await tool.execute(id, {
				command: `printf '%s|%s|%s|%s|' "$PI_SESSION_ID" "$PI_SESSION_FILE" "$OMP_BASH_SESSION" "$PI_TOOL_CALL_ID"`,
			});
			expect(output(result).split("|").slice(0, 4)).toEqual([
				shellSession,
				"",
				`${shellSession}@${process.pid}`,
				id,
			]);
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
			output(result).split("|").slice(0, 2);

		const pending = tool.execute("call-a", { command: probe });
		// e.g. `/fork` landing after the call started but before its shell runs.
		sessionId = "session-b";
		expect(fields(await pending)).toEqual(["session-a", path.resolve("/sessions/session-a.jsonl")]);

		expect(fields(await tool.execute("call-b", { command: probe }))).toEqual([
			"session-b",
			path.resolve("/sessions/session-b.jsonl"),
		]);
	});

	it.each([false, true])(
		"substitutes minimized output only when raw diagnostics can be saved (allocator: %s)",
		async allocate => {
			const diagnostic = "src/a.ts:1:1 error TS2304 Cannot find name 'foo'\n";
			const originalText = diagnostic.repeat(40);
			const text = "src/a.ts: 40 errors TS2304\n";
			const inputBytes = Buffer.byteLength(originalText);
			const outputBytes = Buffer.byteLength(text);
			spyOn(Shell.prototype, "run").mockImplementation(async (_options, onChunk) => {
				onChunk?.(null, originalText);
				return {
					exitCode: 1,
					cancelled: false,
					timedOut: false,
					workingDir: process.cwd(),
					movedCwd: false,
					errexit: false,
					exited: false,
					outputIncomplete: false,
					minimized: { filter: "lint", text, originalText, inputBytes, outputBytes },
				};
			});
			using temp = TempDir.createSync("@bash-minimized-meta-");
			const session = makeSession();
			let nextId = 1;
			if (allocate)
				session.allocateOutputArtifact = async () => {
					const id = String(nextId++);
					return { id, path: temp.join(`${id}.log`) };
				};
			const args = { command: "pnpm lint" };
			const result = await new BashTool(session).execute("call-minimized", args);
			expect(result.isError).toBe(true);
			expect(result.details?.exitCode).toBe(1);
			if (!allocate) {
				expect(output(result)).toContain(diagnostic.trimEnd());
				expect(result.details?.meta?.minimized).toBeUndefined();
				return;
			}
			expect(result.details?.meta?.minimized).toEqual({ filter: "lint", inputBytes, outputBytes, artifactId: "1" });
			expect(output(result)).toContain(formatRawOutputNotice("1"));
			expect(output(result)).not.toContain("Minimized");
			expect(await Bun.file(temp.join("1.log")).text()).toBe(originalText);
			const rendered = toolText({ name: "bash", args, result, width: 160 });
			expect(rendered).toContain(`${currentTheme().symbols.symbol("icon.minimize")} lint 1.9KB → 27B`);
		},
	);

	it("keeps a third of a large output's inline budget as head and two-thirds as tail, naming the full output", async () => {
		using temp = TempDir.createSync("@bash-head-tail-");
		const session = makeSession();
		session.allocateOutputArtifact = async () => ({ id: "1", path: temp.join("1.log") });
		const lines = Array.from({ length: 20_000 }, (_, i) => `line ${String(i + 1).padStart(5, "0")}`);
		const lineBytes = Buffer.byteLength(`${lines[0]}\n`);
		const result = await new BashTool(session).execute("call-head-tail", {
			command: "printf 'line %05d\\n' {1..20000}",
		});

		const [head, tail] = output(result).split(/\n\[…\d+ln elided…\]\n/);
		const headRows = head.split("\n");
		const tailRows = tail.split("\n").filter(row => /^line \d{5}$/.test(row));
		expect(headRows).toEqual(lines.slice(0, headRows.length));
		expect(tailRows).toEqual(lines.slice(-tailRows.length));
		// Whole lines of each window: the head fills a third of the budget, the tail the other two-thirds.
		const third = Math.floor(DEFAULT_MAX_BYTES / 3);
		expect(headRows.length * lineBytes).toBeLessThanOrEqual(third);
		expect(headRows.length * lineBytes).toBeGreaterThan(third - lineBytes);
		expect(tailRows.length * lineBytes).toBeLessThanOrEqual(DEFAULT_MAX_BYTES - third);
		expect(tailRows.length * lineBytes).toBeGreaterThan(DEFAULT_MAX_BYTES - third - 2 * lineBytes);
		expect(formatOutputNotice(result.details?.meta)).toContain("Read local://1.log for full output");
		expect(await Bun.file(temp.join("1.log")).text()).toBe(`${lines.join("\n")}\n`);
	});

	it("preserves final-stage output when a pipeline ends in head or tail", async () => {
		const tool = new BashTool(makeSession());

		for (const scenario of [
			{ command: "seq 1 5 | head -n2", expected: "1\n2" },
			{ command: "seq 1 5 | tail -n2", expected: "4\n5" },
		]) {
			const result = await tool.execute(`call-pipeline-${scenario.expected[0]}`, { command: scenario.command });
			const text = output(result);
			const stdout = text.replace(/\n\n\[took \d+\.\d{2}s\]$/, "").trimEnd();

			expect(result.isError).toBeUndefined();
			expect(stdout).toBe(scenario.expected);
		}
	});
});

describe("BashTool exit/errexit notice", () => {
	it.each([
		// The segmented-chain runner and the single-run path both carry the flag up.
		["set -e; false; echo after", {}, true, "[exit code 1]"],
		["set -e; false; echo after", { "shellMinimizer.enabled": false }, true, "[exit code 1]"],
		["echo before; exit 0; echo after", {}, undefined, "before"],
		["printf done; exit 3", {}, true, "[exit code 3]"],
	] as const)("marks %j as ended by exit/errexit", async (command, settings, isError, kept) => {
		const result = await new BashTool(makeSession(settings)).execute("call", { command });
		expect(result.isError).toBe(isError);
		expect(output(result)).toContain(kept);
		expect(output(result)).toContain("[ended by exit/errexit]");
		expect(output(result)).not.toContain("after");
	});

	it("leaves a command that ran to its end unmarked", async () => {
		const result = await new BashTool(makeSession()).execute("call", { command: "false; echo after" });
		expect(output(result)).toContain("after");
		expect(output(result)).not.toContain("[ended by exit/errexit");
	});
});

describe("BashTool skill:// paths", () => {
	it.each(["local cwd", "escaping symlink", "escaping cwd"] as const)(
		"keeps plugin-contained access for %s",
		async scenario => {
			using temp = TempDir.createSync("@bash-skill-");
			const root = await fs.realpath(temp.path());
			const containRoot = path.join(root, "plugin");
			const baseDir = scenario === "escaping cwd" ? root : path.join(containRoot, "skills", "docs");
			await fs.mkdir(path.join(containRoot, "skills", "docs"), { recursive: true });
			const filePath = path.join(baseDir, "SKILL.md");
			await Bun.write(filePath, "body\n");
			const skill: Skill = {
				name: "docs",
				description: "fixture",
				filePath,
				baseDir,
				source: scenario === "local cwd" ? "test" : "agent-plugins:user",
				containRoot: scenario === "local cwd" ? undefined : containRoot,
			};
			const tool = new BashTool({ ...makeSession(), skills: [skill] });
			if (scenario === "escaping symlink") {
				const outside = path.join(root, "secret.md");
				await Bun.write(outside, "outside contents\n");
				await fs.symlink(outside, path.join(baseDir, "leak.md"));
				const result = await tool.execute("call", { command: "cat skill://docs/leak.md" });
				expect(result.isError).toBe(true);
				expect(output(result)).not.toContain("outside contents");
			} else if (scenario === "escaping cwd") {
				await expect(tool.execute("call", { command: "cd skill://docs && pwd" })).rejects.toThrow(
					"resolves outside the plugin root",
				);
			} else {
				const result = await tool.execute("call", { command: "cd skill://docs && cat SKILL.md" });
				expect(result.isError).toBeUndefined();
				expect(output(result)).toContain("body");
			}
		},
	);
});
