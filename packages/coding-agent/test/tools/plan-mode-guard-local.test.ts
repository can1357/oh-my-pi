import { afterEach, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InternalUrlRouter, LocalProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls";
import type { PlanModeState } from "@oh-my-pi/pi-coding-agent/plan-mode/state";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { enforcePlanModeWrite, resolvePlanPath } from "@oh-my-pi/pi-coding-agent/tools/plan-mode-guard";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

const ARTIFACTS_DIR = path.join(os.tmpdir(), "agent-artifacts");
const REPO_ROOT = path.join(os.tmpdir(), "repo");

interface SessionOverrides {
	artifactsDir?: string | null;
	sessionId?: string | null;
	cwd?: string;
	planMode?: PlanModeState;
}

function makeSession(overrides: SessionOverrides): ToolSession {
	return {
		cwd: overrides.cwd ?? REPO_ROOT,
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated(),
		getArtifactsDir: () => overrides.artifactsDir ?? null,
		getSessionId: () => overrides.sessionId ?? null,
		getPlanModeState: () => overrides.planMode,
	} as unknown as ToolSession;
}

const planMode: PlanModeState = { enabled: true, planFilePath: "local://some-plan.md" };
const LOCAL = path.join(ARTIFACTS_DIR, "local");
const READ_ONLY = /working tree is read-only/;

describe("resolvePlanPath", () => {
	const nonHexHeader = `[${path.join(ARTIFACTS_DIR, "x")}#nothex]`;
	const selectorHeader = `[${path.join(ARTIFACTS_DIR, "x")}#ABCD:1-2]`;

	it.each([
		[
			"local:// under the session artifacts local root",
			"local://handoffs/result.json",
			path.join(LOCAL, "handoffs", "result.json"),
		],
		// Plan mode does not redirect: a bare path resolves against cwd.
		["a bare path against cwd", "PLAN.md", path.join(REPO_ROOT, "PLAN.md")],
		["a nested bare path against cwd", "src/foo.ts", path.join(REPO_ROOT, "src", "foo.ts")],
		// A `[PATH#TAG]` hashline header unwraps to the inner filesystem path.
		["a tagged local:// header", "[local://some-plan.md#ABCD]", path.join(LOCAL, "some-plan.md")],
		["a tagged absolute header", `[${path.join(LOCAL, "some-plan.md")}#ABCD]`, path.join(LOCAL, "some-plan.md")],
		["an untagged header", "[local://some-plan.md]", path.join(LOCAL, "some-plan.md")],
		// A non-tag `#` or selector tail falls outside the strict header shape and resolves literally, so the eventual
		// write/edit reports a real "file not found" instead of silently rewriting the target.
		["a non-hex header literally", nonHexHeader, path.join(REPO_ROOT, nonHexHeader)],
		["a selector header literally", selectorHeader, path.join(REPO_ROOT, selectorHeader)],
	])("resolves %s", async (_name, input, expected) => {
		expect(await resolvePlanPath(makeSession({ artifactsDir: ARTIFACTS_DIR, planMode }), input)).toBe(expected);
	});

	it("falls back to os tmp root when artifacts dir is unavailable", async () => {
		const session = makeSession({ artifactsDir: null, sessionId: "session-42" });
		expect(await resolvePlanPath(session, "local://memo.txt")).toBe(
			path.join(os.tmpdir(), "omp-local", "session-42", "memo.txt"),
		);
	});
});

describe("enforcePlanModeWrite (working tree read-only, local:// sandbox writable)", () => {
	const sandboxPlan = path.join(LOCAL, "plan.md");
	const workingTreePath = path.join(REPO_ROOT, "src", "foo.ts");

	it.each<[string, { move?: string; op?: "create" | "update" | "delete" }, RegExp]>([
		["src/foo.ts", { op: "update" }, READ_ONLY],
		["PLAN.md", { op: "create" }, READ_ONLY],
		[workingTreePath, { op: "update" }, READ_ONLY],
		[`[${workingTreePath}#ABCD]`, { op: "update" }, READ_ONLY],
		// Selector tails and non-hex tags fall outside the strict header shape and are not unwrapped.
		[`[${sandboxPlan}#ABCD:1-2]`, { op: "update" }, READ_ONLY],
		[`[${sandboxPlan}#nothex]`, { op: "update" }, READ_ONLY],
		["local://some-plan.md", { op: "delete" }, /deleting files is not allowed/],
		["local://some-plan.md", { move: "local://renamed.md" }, /renaming files is not allowed/],
	])("rejects %p with %p", async (target, op, error) => {
		await expect(
			enforcePlanModeWrite(makeSession({ artifactsDir: ARTIFACTS_DIR, planMode }), target, op),
		).rejects.toThrow(error);
	});

	it("accepts local:// files and their absolute or bracketed sandbox paths, and is a no-op without plan mode", async () => {
		// A real directory, so the guard's realpath check sees a filesystem even behind temp path aliases.
		const artifactsDir = await fs.mkdtemp(path.join(os.tmpdir(), "plan-guard-test-"));
		try {
			const session = makeSession({ artifactsDir, planMode });
			const absolute = await resolvePlanPath(session, "local://my-plan.md");
			for (const [target, op] of [
				["local://auth-refactor-plan.md", "create"],
				["local://scratch/notes.md", "update"],
				[absolute, "update"],
				[`[${absolute}#ABCD]`, "update"],
				[`[${absolute}]`, "update"],
				["[local://my-plan.md#ABCD]", "update"],
			] as const) {
				await expect(enforcePlanModeWrite(session, target, { op })).resolves.toBeUndefined();
			}
		} finally {
			await removeWithRetries(artifactsDir);
		}
		const disabled = makeSession({ artifactsDir: ARTIFACTS_DIR });
		await expect(enforcePlanModeWrite(disabled, "src/foo.ts", { op: "update" })).resolves.toBeUndefined();
	});

	it.skipIf(process.platform === "win32")(
		"rejects sandbox paths that a symlinked ancestor routes into the working tree",
		async () => {
			const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "plan-guard-link-"));
			try {
				const artifactsDir = path.join(tempDir, "artifacts");
				const repo = path.join(tempDir, "repo");
				await fs.mkdir(path.join(artifactsDir, "local"), { recursive: true });
				await fs.mkdir(repo, { recursive: true });
				await fs.symlink(repo, path.join(artifactsDir, "local", "link"));
				const session = makeSession({ artifactsDir, cwd: repo, planMode });
				for (const target of [
					"local://link/newdir/f.md",
					path.join(artifactsDir, "local", "link", "newdir", "f.md"),
				]) {
					await expect(enforcePlanModeWrite(session, target, { op: "create" })).rejects.toThrow(READ_ONLY);
				}
			} finally {
				await removeWithRetries(tempDir);
			}
		},
	);
});

describe("local:// write and read agree for sessions without artifact wiring", () => {
	beforeAll(async () => {
		await Settings.init({ inMemory: true });
	});

	afterEach(() => {
		LocalProtocolHandler.resetOverrideForTests();
		InternalUrlRouter.resetForTests();
	});

	it("reads back a local:// file written through the same legacy-shaped session", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "plan-guard-legacy-"));
		try {
			const hostArtifacts = path.join(tempDir, "host-artifacts");
			LocalProtocolHandler.setOverride({ getArtifactsDir: () => hostArtifacts, getSessionId: () => "host" });
			// Shape of the legacy pi-coding-agent shim session: no local:// pinning, no artifacts dir.
			const session: ToolSession = {
				cwd: tempDir,
				hasUI: false,
				getSessionFile: () => null,
				getSessionSpawns: () => null,
				settings: Settings.isolated(),
				enableLsp: false,
			};

			await new WriteTool(session).execute("write-notes", { path: "local://notes.md", content: "shared notes\n" });
			const read = await new ReadTool(session).execute("read-notes", { path: "local://notes.md" });
			expect(await Bun.file(path.join(hostArtifacts, "local", "notes.md")).text()).toBe("shared notes\n");
			expect(read.content.map(block => (block.type === "text" ? block.text : "")).join("\n")).toContain(
				"shared notes",
			);
		} finally {
			await removeWithRetries(tempDir);
		}
	});
});
