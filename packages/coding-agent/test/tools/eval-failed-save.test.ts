import { afterAll, afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getEditStore } from "@oh-my-pi/pi-coding-agent/edit/store";
import { disposeAllVmContexts } from "@oh-my-pi/pi-coding-agent/eval/js/context-manager";
import { EvalTool } from "@oh-my-pi/pi-coding-agent/tools/eval";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { headlessToolSession as toolSession } from "../helpers/ucodingagen7";

const tempDirs: string[] = [];

async function makeTempSession(editMode?: "hashline" | "replace") {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-eval-failed-save-"));
	tempDirs.push(dir);
	const artifactsDir = path.join(dir, "artifacts");
	const settings = Settings.isolated(editMode ? { "edit.mode": editMode } : {});
	const session = toolSession({
		cwd: dir,
		settings,
		getArtifactsDir: () => artifactsDir,
		getSessionId: () => "test-session",
		getSessionSpawns: () => null,
	});
	return { dir, localRoot: path.join(artifactsDir, "local"), session, tool: new EvalTool(session) };
}

function makeLines(count: number, lastLine: string): string {
	const lines: string[] = [];
	for (let i = 1; i < count; i++) {
		lines.push(`const v${i} = ${i};`);
	}
	lines.push(lastLine);
	return lines.join("\n");
}

function resultText(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.flatMap(block => (block.type === "text" && block.text ? [block.text] : [])).join("\n");
}

async function listLocalFiles(localRoot: string): Promise<string[]> {
	try {
		return (await fs.readdir(localRoot)).filter(name => name.startsWith("eval-failed-"));
	} catch {
		return [];
	}
}

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		await fs.rm(dir, { recursive: true, force: true });
	}
});

afterAll(async () => {
	await disposeAllVmContexts();
});

describe("failed inline eval cell auto-save", () => {
	it("saves a failed inline cell with >=40 lines, hints %load, and keeps verbatim source", async () => {
		const { localRoot, tool } = await makeTempSession("replace");
		const code = makeLines(40, 'throw new Error("boom");');
		const res = await tool.execute("call-fail-40", { language: "js", code });
		const text = resultText(res);

		expect(res.isError).toBe(true);
		const files = await listLocalFiles(localRoot);
		expect(files).toHaveLength(1);
		const savedUrl = `local://${files[0]}`;
		expect(text).toContain(`[saved to ${savedUrl} — fix with edit and re-run %load ${savedUrl}]`);
		const savedContent = await Bun.file(path.join(localRoot, files[0]!)).text();
		expect(savedContent).toBe(code);

		// Fix the saved file and re-run via %load
		await Bun.write(path.join(localRoot, files[0]!), code.replace('throw new Error("boom");', 'print("fixed-ok");'));
		const rerun = await tool.execute("call-rerun", { language: "js", code: `%load ${savedUrl}` });
		expect(rerun.isError).toBeFalsy();
		expect(resultText(rerun)).toContain("fixed-ok");
	});

	it("does not save a failed inline cell below 40 lines", async () => {
		const { localRoot, tool } = await makeTempSession("replace");
		const code = makeLines(39, 'throw new Error("short");');
		const res = await tool.execute("call-fail-39", { language: "js", code });
		const text = resultText(res);

		expect(res.isError).toBe(true);
		expect(await listLocalFiles(localRoot)).toHaveLength(0);
		expect(text).not.toContain("local://eval-failed-");
	});

	it("does not save a succeeding inline cell with >=40 lines", async () => {
		const { localRoot, tool } = await makeTempSession("replace");
		const code = makeLines(45, 'print("ok");');
		const res = await tool.execute("call-ok-45", { language: "js", code });
		const text = resultText(res);

		expect(res.isError).toBeFalsy();
		expect(await listLocalFiles(localRoot)).toHaveLength(0);
		expect(text).not.toContain("local://eval-failed-");
	});

	it("does not re-save a failed %load script with >=40 lines", async () => {
		const { dir, localRoot, tool } = await makeTempSession("replace");
		const scriptPath = path.join(dir, "existing.js");
		await Bun.write(scriptPath, makeLines(45, 'throw new Error("from-file");'));
		const res = await tool.execute("call-load-fail", { language: "js", code: `%load ${scriptPath}` });
		const text = resultText(res);

		expect(res.isError).toBe(true);
		expect(await listLocalFiles(localRoot)).toHaveLength(0);
		expect(text).not.toContain("local://eval-failed-");
	});

	it("pre-seeds EditStore and emits a hashline tag in hashline mode", async () => {
		const { localRoot, session, tool } = await makeTempSession("hashline");
		const code = makeLines(42, 'throw new Error("hashline-boom");');
		const res = await tool.execute("call-hashline-fail", { language: "js", code });
		const text = resultText(res);

		expect(res.isError).toBe(true);
		const files = await listLocalFiles(localRoot);
		expect(files).toHaveLength(1);
		const absPath = path.join(localRoot, files[0]!);
		const savedUrl = `local://${files[0]}`;
		expect(text).toMatch(
			new RegExp(
				`\\[saved to \\[${savedUrl.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}#[^\\]]+\\] — fix with edit and re-run %load ${savedUrl.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\]`,
			),
		);
		expect(getEditStore(session).headText(absPath)).toBe(code);
	});
});
