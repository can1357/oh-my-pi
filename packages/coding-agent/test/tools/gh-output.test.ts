import { afterAll, afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { GithubTool } from "@oh-my-pi/pi-coding-agent/tools/gh";
import { ArtifactManager } from "@oh-my-pi/pi-coding-agent/session/artifacts";
import { saveOutputArtifact, writeOutputArtifact } from "@oh-my-pi/pi-coding-agent/tools/streaming-output";
import { saveArtifactText } from "@oh-my-pi/pi-coding-agent/tools/gh-common";
import { readUrlEntryResult, type ReadUrlEntry } from "@oh-my-pi/pi-coding-agent/tools/fetch";
import type { ForgeCliResult } from "@oh-my-pi/pi-coding-agent/utils/forge-cli";
import { github } from "@oh-my-pi/pi-coding-agent/utils/github";
import { type BashToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/bash";
import { createRoot, isUiNode } from "@oh-my-pi/pi-tui";
import { corpusEnvironment, describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
import { printRows } from "../../src/ui/print-rows";
import { ToolBlock } from "../../src/ui/transcript/tool-block";
import { type ToolTextInput, toolCall } from "../helpers/tool-text";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { mockSchedulerWaitWithClock } from "../helpers/mock-scheduler-clock";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

const tempDirs: string[] = [];

/** A tool call's transcript card: its terminal rows (escapes kept) and its native tree as JSON. */
function card(input: ToolTextInput): { rows: string[]; native: string } {
	const call = toolCall({ expanded: true, ...input });
	const rows = printRows(() => ToolBlock({ call }), input.width ?? 120);
	const native = createRoot(dispose => {
		const node = ToolBlock({ call });
		if (!isUiNode(node)) throw new Error("expected one tool node");
		const tree = JSON.stringify(describeTree(node, corpusEnvironment("dark"), input.width ?? 120));
		dispose();
		return tree;
	});
	return { rows, native };
}

afterEach(async () => {
	vi.restoreAllMocks();
	await Promise.all(tempDirs.splice(0).map(dir => removeWithRetries(dir)));
});

async function createSession(): Promise<ToolSession> {
	const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "gh-output-"));
	tempDirs.push(cwd);
	return {
		cwd,
		hasUI: false,
		settings: Settings.isolated({ "github.enabled": true }),
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		getArtifactsDir: () => cwd,
		allocateOutputArtifact: async () => ({ id: "captured", path: path.join(cwd, "captured.github.log") }),
	};
}

it.each(["tool", "github", "path"])("finishes whole-file %s output in the continuation", async kind => {
	const session = await createSession();
	const source = path.join(session.cwd, "source");
	const next = path.join(session.cwd, "next");
	const artifacts = new ArtifactManager(path.join(source, "local"), source);
	const redirected = {
		...session,
		getArtifactManager: () => artifacts,
		allocateOutputArtifact: async () => {
			const allocation = await artifacts.allocatePath();
			await fs.cp(source, next, { recursive: true });
			artifacts.adoptContinuation(path.join(next, "local"), next, Promise.resolve());
			return allocation;
		},
	};
	const save = kind === "tool" ? saveOutputArtifact : saveArtifactText;
	const receipt = kind === "path" ? await writeOutputArtifact(redirected, "completed output") : undefined;
	const id = kind === "path" ? receipt?.id : await save(redirected, "completed output");
	if (!id) throw new Error("Missing spill ID");
	const file = await artifacts.getPath(id);
	if (!file) throw new Error("Missing continuation spill");
	if (kind === "path") expect(receipt?.path).toBe(file);
	expect(await Bun.file(file).text()).toBe("completed output");
});

it.each(["allocation", "finalization"] as const)(
	"blocks a project freeze while a spill write is in flight (%s) and returns complete bytes at the returned path",
	async stage => {
		const session = await createSession();
		const oldRoot = path.join(session.cwd, "old");
		const artifacts = new ArtifactManager(path.join(oldRoot, "local"), oldRoot);
		const gate = Promise.withResolvers<void>();
		const inFlight = Promise.withResolvers<void>();
		const pause = async () => {
			inFlight.resolve();
			await gate.promise;
		};
		const gated = {
			...session,
			getArtifactManager: () => artifacts,
			allocateOutputArtifact: async () => {
				if (stage === "allocation") await pause();
				const allocation = await artifacts.allocatePath();
				return {
					...allocation,
					finishSpill: async () => {
						if (stage === "finalization") await pause();
						return allocation.finishSpill();
					},
				};
			},
		};
		const pending = writeOutputArtifact(gated, "complete spill bytes");
		await inFlight.promise;
		try {
			expect(() => artifacts.projectMoveWriter.freeze()).toThrow("filesystem operation is in progress");
		} finally {
			artifacts.projectMoveWriter.thaw();
			gate.resolve();
		}
		const result = await pending;
		if (!result?.id || !result.path) throw new Error("Missing spill result");
		expect(await Bun.file(result.path).text()).toBe("complete spill bytes");
		expect(await artifacts.getPath(result.id)).toBe(result.path);
		artifacts.projectMoveWriter.freeze();
		try {
			const newRoot = path.join(session.cwd, "new");
			await fs.rename(oldRoot, newRoot);
			artifacts.adoptProjectPaths([{ from: oldRoot, to: newRoot }]);
		} finally {
			artifacts.projectMoveWriter.thaw();
		}
		const moved = await artifacts.getPath(result.id);
		if (!moved) throw new Error("Missing moved spill");
		expect(moved).not.toBe(result.path);
		expect(await Bun.file(moved).text()).toBe("complete spill bytes");
	},
);

it("a failed spill receipt releases the project move writer", async () => {
	const session = await createSession();
	const artifacts = new ArtifactManager(path.join(session.cwd, "local"), session.cwd);
	const failed = {
		...session,
		getArtifactManager: () => artifacts,
		allocateOutputArtifact: async () => ({
			...(await artifacts.allocatePath()),
			finishSpill: async () => {
				throw new Error("receipt lost");
			},
		}),
	};
	await expect(writeOutputArtifact(failed, "complete")).rejects.toThrow("receipt lost");
	expect(await saveOutputArtifact(failed, "complete")).toBeUndefined();
	artifacts.projectMoveWriter.freeze();
	try {
		expect(await saveOutputArtifact(failed, "blocked")).toBeUndefined();
	} finally {
		artifacts.projectMoveWriter.thaw();
	}
	const saved = await artifacts.save("usable again");
	expect(await Bun.file((await artifacts.getPath(saved))!).text()).toBe("usable again");
});

it("id-only wrappers keep their inline result when spill publication fails", async () => {
	const session = await createSession();
	const artifacts = new ArtifactManager(path.join(session.cwd, "local"), session.cwd);
	const failed = {
		...session,
		getArtifactManager: () => artifacts,
		allocateOutputArtifact: async () => ({
			...(await artifacts.allocatePath()),
			finishSpill: async () => {
				throw new Error("receipt lost");
			},
		}),
	};
	expect(await saveArtifactText(failed, "complete")).toBeUndefined();
	const output = Array.from({ length: 400 }, (_, i) => "line " + i + " " + "x".repeat(20)).join("\n");
	const entry: ReadUrlEntry = {
		details: {
			kind: "url",
			url: "https://example.com/page",
			finalUrl: "https://example.com/page",
			contentType: "text/plain",
			method: "native",
			truncated: false,
			notes: [],
		},
		output,
		content: output,
	};
	const result = await readUrlEntryResult(failed, entry);
	expect(result.details?.truncated).toBe(true);
	const first = result.content[0];
	expect(first?.type).toBe("text");
	if (first?.type === "text") {
		expect(first.text).toContain("line 0");
		expect(first.text).not.toContain("line 399");
	}
});

it("returns the allocator path for a partial allocation without finishSpill and releases the writer", async () => {
	const session = await createSession();
	const artifacts = new ArtifactManager(path.join(session.cwd, "local"), session.cwd);
	await fs.mkdir(artifacts.dir, { recursive: true });
	const target = path.join(artifacts.dir, "manual.log");
	const partial = {
		...session,
		getArtifactManager: () => artifacts,
		allocateOutputArtifact: async () => ({ id: "manual", path: target }),
	};
	const result = await writeOutputArtifact(partial, "partial spill bytes");
	expect(result).toEqual({ id: "manual", path: target });
	expect(await Bun.file(target).text()).toBe("partial spill bytes");
	artifacts.projectMoveWriter.freeze();
	artifacts.projectMoveWriter.thaw();
});

it("returns no artifact for an empty allocation or a frozen writer and releases the writer", async () => {
	const session = await createSession();
	const artifacts = new ArtifactManager(path.join(session.cwd, "local"), session.cwd);
	const released = {
		...session,
		getArtifactManager: () => artifacts,
		allocateOutputArtifact: async () => ({}),
	};
	expect(await writeOutputArtifact(released, "complete spill bytes")).toBeUndefined();
	artifacts.projectMoveWriter.freeze();
	artifacts.projectMoveWriter.thaw();
	const frozen = {
		...session,
		getArtifactManager: () => artifacts,
		allocateOutputArtifact: async () => artifacts.allocatePath(),
	};
	artifacts.projectMoveWriter.freeze();
	try {
		expect(await writeOutputArtifact(frozen, "complete spill bytes")).toBeUndefined();
		expect(await saveOutputArtifact(frozen, "complete spill bytes")).toBeUndefined();
	} finally {
		artifacts.projectMoveWriter.thaw();
	}
});

const capturedLog: ForgeCliResult = { exitCode: 0, stdout: "first log line\nCAPTURED_LOG", stderr: "" };
const escapedLog: ForgeCliResult = {
	exitCode: 0,
	stdout:
		"\u001b[31mfirst log line\u001b[0m\r\n\t\u001b]8;;https://example.com\u0007CAPTURED_LOG\u001b]8;;\u0007\n\u001b[0m",
	stderr: "",
};
const normalizedEscapedLog = "first log line\n    CAPTURED_LOG";
const unsupportedEscapeFlag: ForgeCliResult = {
	exitCode: 1,
	stdout: "",
	stderr: "unknown flag: --allow-escape-sequences\n\nUsage: gh api <endpoint> [flags]",
};
const unavailableLog: ForgeCliResult = {
	exitCode: 7,
	stdout: "NOT_A_CAPTURED_LOG",
	stderr: `gh: HTTP 403: log access denied ${"界".repeat(10_000)} OMITTED_ERROR_SUFFIX`,
};
interface WatchCase {
	name: string;
	logs: ForgeCliResult[];
	label: string;
	reason?: string;
	normalizedLogs?: string[];
	oldGh?: boolean;
}
const FULL = "Full failed-job logs";
const DIAGNOSTICS = "Failed-job log diagnostics";
const PARTIAL = "Partial failed-job logs";
const watchCases: WatchCase[] = [
	{
		name: "captures ESC-containing logs as sanitized full logs and selects the tail after stripping escapes",
		logs: [escapedLog],
		normalizedLogs: [normalizedEscapedLog],
		label: FULL,
	},
	{
		name: "captures sanitized logs on older gh after one unsupported-flag retry",
		logs: [escapedLog],
		normalizedLogs: [normalizedEscapedLog],
		oldGh: true,
		label: FULL,
	},
	{
		name: "preserves the actual fetch failure after the unsupported-flag retry",
		logs: [unavailableLog],
		oldGh: true,
		label: DIAGNOSTICS,
		reason: "exit code 7",
	},
	{
		name: "stops after two attempts when the compatibility fetch also reports an unknown flag",
		logs: [unsupportedEscapeFlag],
		oldGh: true,
		label: DIAGNOSTICS,
		reason: "unknown flag: --allow-escape-sequences",
	},
	{
		name: "does not retry an unrelated unknown-flag failure",
		logs: [{ exitCode: 1, stdout: "", stderr: "unknown flag: --hostname" }],
		label: DIAGNOSTICS,
		reason: "unknown flag: --hostname",
	},
	{
		name: "labels all-unavailable logs as diagnostics and keeps a bounded fetch failure",
		logs: [unavailableLog],
		label: DIAGNOSTICS,
		reason: "exit code 7",
	},
	{
		name: "labels captured logs as full only when every failed job has log content",
		logs: [capturedLog, { ...capturedLog, stdout: "other first line\nSECOND_CAPTURED_LOG" }],
		label: FULL,
	},
	{
		name: "labels all-available logs as partial when one capture is truncated",
		logs: [capturedLog, { ...capturedLog, stdoutTruncated: true }],
		label: PARTIAL,
	},
	{
		name: "labels partial logs and names the failed job whose log fetch failed",
		logs: [capturedLog, unavailableLog],
		label: PARTIAL,
		reason: "exit code 7",
	},
	{
		name: "does not claim full logs for empty output or output of only terminal escapes and whitespace",
		logs: [
			{ exitCode: 0, stdout: "\n\t\n", stderr: "" },
			{ exitCode: 0, stdout: "\u001b[31m\n\t\u001b[0m", stderr: "" },
		],
		normalizedLogs: ["\n\t\n", ""],
		label: DIAGNOSTICS,
		reason: "empty",
	},
	{
		name: "keeps the failed fetch exit status even when stderr is empty",
		logs: [{ exitCode: 5, stdout: "", stderr: "" }],
		label: DIAGNOSTICS,
		reason: "exit code 5",
	},
];

// The mode only changes how the run is found, so commit mode replays one case.
for (const [mode, cases] of [
	["run", watchCases],
	["commit", watchCases.slice(0, 1)],
] as const) {
	describe(`run_watch ${mode} log artifacts`, () => {
		for (const fixture of cases) {
			it(fixture.name, async () => {
				mockSchedulerWaitWithClock();
				const session = await createSession();
				const run = {
					id: 77,
					name: "CI",
					status: "completed",
					conclusion: "failure",
					head_branch: "main",
					head_sha: "0123456789abcdef",
					html_url: "https://github.com/owner/repo/actions/runs/77",
				};
				const jobs = fixture.logs.map((_log, index) => ({
					id: 201 + index,
					name: `failed-job-${201 + index}`,
					status: "completed",
					conclusion: "failure",
				}));
				const runSpy = vi.spyOn(github, "run").mockImplementation(async (_cwd, args) => {
					const endpoint = args.find(arg => arg.startsWith("/repos/"));
					const jobMatch = endpoint?.match(/\/actions\/jobs\/(\d+)\/logs$/);
					if (jobMatch) {
						const log = fixture.logs[Number(jobMatch[1]) - 201];
						if (fixture.oldGh && args.includes("--allow-escape-sequences")) return unsupportedEscapeFlag;
						if (!fixture.oldGh && log.stdout.includes("\u001b") && !args.includes("--allow-escape-sequences")) {
							return {
								exitCode: 1,
								stdout: "",
								stderr:
									"the response contains terminal escape sequences; pass --allow-escape-sequences to output it anyway",
							};
						}
						return log;
					}
					const routes: Record<string, unknown> = {
						"/repos/owner/repo/branches/main": { commit: { sha: run.head_sha } },
						"/repos/owner/repo/actions/runs": { workflow_runs: [run] },
						"/repos/owner/repo/actions/runs/77": run,
						"/repos/owner/repo/actions/runs/77/jobs": { total_count: jobs.length, jobs },
					};
					if (!endpoint || !(endpoint in routes)) throw new Error(`Unexpected gh command: ${args.join(" ")}`);
					return { exitCode: 0, stdout: JSON.stringify(routes[endpoint]), stderr: "" };
				});

				const result = await new GithubTool(session).execute("watch-output", {
					op: "run_watch",
					repo: "owner/repo",
					...(mode === "run" ? { run: "77" } : { branch: "main" }),
					tail: 1,
				});
				const text = result.content.find(block => block.type === "text")?.text ?? "";
				const artifact = await Bun.file(path.join(session.cwd, "captured.github.log")).text();
				expect(text).toContain(`${fixture.label}: local://captured.log`);
				if (fixture.label !== FULL) expect(text).not.toContain(`${FULL}:`);
				expect(result.details?.watch?.mode).toBe(mode);
				expect(result.details?.watch?.state).toBe("completed");
				for (const [index, log] of fixture.logs.entries()) {
					const failedLog = result.details?.watch?.failedLogs?.[index];
					const normalizedLog = fixture.normalizedLogs?.[index] ?? log.stdout;
					const available = log.exitCode === 0 && normalizedLog.trim().length > 0;
					expect(failedLog?.available).toBe(available);
					expect(text).toContain(jobs[index].name);
					expect(artifact).toContain(jobs[index].name);
					if (available) {
						expect(artifact).toContain(normalizedLog);
						expect(failedLog?.tail).toBe(normalizedLog.split("\n").at(-1));
						expect(text).toContain(normalizedLog.split("\n").at(-1)!);
						if (log.stdoutTruncated) {
							expect(artifact).toContain("Partial log (capture truncated):");
							expect(text).toContain("log capture truncated");
						} else {
							expect(artifact).toContain("Full log:");
						}
						expect(text).not.toContain(normalizedLog.split("\n")[0]);
					} else {
						expect(text).toContain(fixture.reason!);
						expect(artifact).toContain(fixture.reason!);
						expect(JSON.stringify(failedLog)).toContain(fixture.reason!);
						if (log === unavailableLog) {
							expect(text).toContain("HTTP 403: log access denied");
							expect(Buffer.byteLength(JSON.stringify(failedLog))).toBeLessThan(1024);
						}
					}
				}
				if (fixture.label === DIAGNOSTICS) expect(artifact).not.toContain("Full log:");
				for (const output of [text, artifact, JSON.stringify(result.details)]) {
					expect(output).not.toContain("NOT_A_CAPTURED_LOG");
					expect(output).not.toContain("OMITTED_ERROR_SUFFIX");
					expect(output).not.toContain("\u001b");
					expect(output).not.toContain("\\u001b");
					expect(output).not.toContain("\u0007");
				}
				if (fixture.logs[0] === unavailableLog) {
					const rendered = card({ name: "github", args: { op: "run_watch" }, result });
					expect(Bun.stripANSI(rendered.rows.join("\n"))).toContain("exit code 7");
					expect(rendered.native).toContain("exit code 7");
				}
				for (const job of jobs) {
					const calls = runSpy.mock.calls.filter(([, args]) =>
						args.includes(`/repos/owner/repo/actions/jobs/${job.id}/logs`),
					);
					expect(calls).toHaveLength(fixture.oldGh ? 2 : 1);
					expect(calls[0][1]).toContain("--allow-escape-sequences");
					if (fixture.oldGh) expect(calls[1][1]).not.toContain("--allow-escape-sequences");
				}
				for (const [, args] of runSpy.mock.calls) {
					if (!args.some(arg => /\/actions\/jobs\/\d+\/logs$/.test(arg))) {
						expect(args).not.toContain("--allow-escape-sequences");
					}
				}
			});
		}
	});
}

it("keeps multiline gh stderr on one terminal diagnostic row", async () => {
	const session = await createSession();
	vi.spyOn(github, "json")
		.mockResolvedValueOnce({ id: 77, status: "completed", conclusion: "failure" })
		.mockResolvedValueOnce({
			total_count: 1,
			jobs: [{ id: 201, name: "failed-job-201", status: "completed", conclusion: "failure" }],
		});
	vi.spyOn(github, "run").mockResolvedValue({
		exitCode: 7,
		stdout: "",
		stderr: "first line\nsecond line\r\nthird\tline\u001b[31m\u0007\u001b[0m",
	});
	const result = await new GithubTool(session).execute("watch-multiline", {
		op: "run_watch",
		repo: "owner/repo",
		run: "77",
	});
	const { rows, native } = card({
		name: "github",
		args: { op: "run_watch", repo: "owner/repo", run: "77" },
		result,
		width: 200,
	});
	expect(rows.every(row => !/[\r\n\u0007]/.test(row))).toBe(true);
	const diagnosticRow = rows.map(row => Bun.stripANSI(row)).find(row => row.includes("log tail unavailable"));
	expect(diagnosticRow).toContain("first line second line third");
	expect(diagnosticRow).toContain("exit code 7");
	expect(native).toContain("first line second line third");
});

describe("pr_create concise output", () => {
	for (const summaryAvailable of [true, false]) {
		it(`preserves the creation body without echoing it when the summary lookup ${summaryAvailable ? "succeeds" : "fails"}`, async () => {
			const session = await createSession();
			const body = "SENTINEL".repeat(6656);
			const input = {
				op: "pr_create" as const,
				repo: "owner/repo",
				title: "Add gizmo",
				body,
				base: "main",
				head: "feature/gizmo",
				draft: true,
			};
			let submittedBody: string | undefined;
			let requestedFields: string[] = [];
			const runSpy = vi.spyOn(github, "run").mockImplementation(async (_cwd, args) => {
				if (args[0] === "pr" && args[1] === "create") {
					const bodyFlagIndex = args.indexOf("--body-file");
					expect(bodyFlagIndex).toBeGreaterThanOrEqual(0);
					submittedBody = await Bun.file(args[bodyFlagIndex + 1]).text();
					return { exitCode: 0, stdout: "https://github.com/owner/repo/pull/77", stderr: "" };
				}
				if (args[0] !== "pr" || args[1] !== "view") {
					throw new Error(`Unexpected gh command: ${args.join(" ")}`);
				}
				requestedFields = args[args.indexOf("--json") + 1].split(",");
				if (!summaryAvailable) return { exitCode: 1, stdout: "", stderr: "summary lookup unavailable" };
				return {
					exitCode: 0,
					stderr: "",
					stdout: JSON.stringify({
						number: 77,
						url: "https://github.com/owner/repo/pull/77",
						title: input.title,
						state: "OPEN",
						isDraft: true,
						headRefName: input.head,
						baseRefName: input.base,
						body,
					}),
				};
			});
			const tool = new GithubTool(session);
			const result = await tool.execute("create-output", input);
			expect(submittedBody).toBe(body);
			expect(input.body).toBe(body);
			expect(runSpy).toHaveBeenCalledTimes(2);
			const text = result.content.find(block => block.type === "text")?.text ?? "";
			expect(result.isError).not.toBe(true);
			for (const line of [
				"# Created Pull Request #77: Add gizmo",
				"URL: https://github.com/owner/repo/pull/77",
				"Head: feature/gizmo",
				"Base: main",
				"Draft: true",
			])
				expect(text).toContain(line);
			if (summaryAvailable) expect(text).toContain("State: OPEN");
			expect(text).not.toContain("## Body");
			expect(JSON.stringify(result)).not.toContain("SENTINEL");
			expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(2048);
			for (const field of ["body", "files", "comments", "reviews", "reviewComments"]) {
				expect(requestedFields).not.toContain(field);
			}
			const rebuilt: typeof result = JSON.parse(JSON.stringify(result));
			// The nested card rebuilds from the projected dispatch, without the
			// original body-bearing command line.
			const bashResult: { content: Array<{ type: "text"; text?: string }>; details: BashToolDetails } = {
				content: rebuilt.content as Array<{ type: "text"; text?: string }>,
				details: {
					toolCommands: [{ tool: "github", mode: "execute", exitCode: 0, args: input, inner: rebuilt.details }],
				},
			};
			const rendered = card({ name: "bash", args: { command: "github pr_create" }, result: bashResult });
			for (const output of [Bun.stripANSI(rendered.rows.join("\n")), rendered.native]) {
				expect(output).toContain("owner/repo");
				expect(output).toContain("Created Pull Request #77: Add gizmo");
				expect(output).not.toContain("SENTINEL");
			}
			expect(Bun.stripANSI(rendered.rows.join("\n"))).toContain("https://github.com/owner/repo/pull/77");
		});
	}
});
