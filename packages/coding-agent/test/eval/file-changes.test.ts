import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { EditToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/edit";
import { EvalTool } from "@oh-my-pi/pi-coding-agent/tools/eval";
import type { FileChange } from "@oh-my-pi/pi-coding-agent/tools/file-changes";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { evalToolSandbox, PYTHON_INTEGRATION } from "../helpers/codingagen-11";
import { commitFiles, initRepo } from "../helpers/tcodingagen38";

const sandbox = evalToolSandbox("eval-file-changes", { trackFileChanges: true });

const CELLS = {
	js: [
		'import * as fs from "node:fs";',
		'import { appendFileSync } from "node:fs";',
		'import { writeFile } from "node:fs/promises";',
		'fs.writeFileSync("a.txt", "two\\n");',
		'appendFileSync("a.txt", "three\\n");',
		'await writeFile("new.txt", "n\\n");',
		'await Bun.write("bun.txt", "b\\n");',
		'require("node:fs").renameSync("bun.txt", "moved.txt");',
		'await write("w.txt", "w\\n");',
		"await sh(\"sed -i 's/x/y/' b.txt\");",
	].join("\n"),
	py: [
		"import pathlib",
		"open('a.txt', 'w').write('two\\n')",
		"pathlib.Path('new.txt').write_text('n\\n')",
		"sh(\"sed -i 's/x/y/' b.txt\")",
		'write("w.txt", "w\\n")',
	].join("\n"),
};

/** A cell that changes files only through programs it starts: Python, Node and Bun, by every spawning API. */
const SPAWN_CELLS = {
	js: [
		'import { execFileSync } from "node:child_process";',
		"Bun.spawnSync([\"python3\", \"-c\", \"open('py.txt', 'w').write('p\\\\n')\"]);",
		"execFileSync(\"node\", [\"-e\", \"require('node:fs').writeFileSync('node.txt', 'n\\\\n')\"]);",
		"await Bun.$`bun -e ${\"await Bun.write('bun.txt', 'b\\\\n')\"}`;",
		// An explicit environment still gets the cell's log.
		"Bun.spawnSync([\"node\", \"-e\", \"require('node:fs').writeFileSync('env.txt', 'e\\\\n')\"], { env: { PATH: process.env.PATH } });",
	].join("\n"),
	py: [
		"import subprocess",
		"subprocess.run(['node', '-e', \"require('node:fs').writeFileSync('node.txt', 'n\\\\n')\"], check=True)",
		"subprocess.run(['bun', '-e', \"await Bun.write('bun.txt', 'b\\\\n')\"], check=True)",
	].join("\n"),
};

/**
 * What a cell changed outside the edit tools is listed on its result (`details.changes`), each file as
 * the edit or write the transcript draws after the call: an edit for a file that existed, a write for one
 * the cell created.
 */
describe("eval file changes", () => {
	for (const language of ["js", "py"] as const) {
		it.skipIf(language === "py" && !PYTHON_INTEGRATION)(
			`${language}: lists the files the cell's own I/O, sh() and write() changed`,
			async () => {
				const root = await fs.realpath(sandbox.dir());
				await initRepo(root);
				await commitFiles(root, { "a.txt": "one\n", "b.txt": "x\n" });
				const result = await new EvalTool(sandbox.session()).execute("call", {
					language,
					code: CELLS[language],
					timeout: 60,
				});
				// The shell spells paths through the session cwd, Python through the physical one.
				const changed = await Promise.all(
					(result.details?.changes ?? []).map(async change => [
						change.tool,
						path.relative(root, await fs.realpath(String(change.args?.path))),
					]),
				);
				expect(changed.sort()).toEqual(
					language === "py"
						? [
								["edit", "a.txt"],
								["edit", "b.txt"],
								["write", "new.txt"],
								["write", "w.txt"],
							]
						: [
								["edit", "a.txt"],
								["edit", "b.txt"],
								["write", "moved.txt"],
								["write", "new.txt"],
								["write", "w.txt"],
							],
				);
			},
		);

		it.skipIf(language === "py" && !PYTHON_INTEGRATION)(
			`${language}: snapshots the same path again in the next cell`,
			async () => {
				const root = await fs.realpath(sandbox.dir());
				await initRepo(root);
				await commitFiles(root, { "a.txt": "one\n" });
				const tool = new EvalTool(sandbox.session());

				for (const [before, after] of [
					["one", "two"],
					["two", "three"],
				] as const) {
					const value = JSON.stringify(`${after}\n`);
					const result = await tool.execute(`call-${after}`, {
						language,
						code:
							language === "py"
								? `with open("a.txt", "w") as file: file.write(${value})`
								: `require("node:fs").writeFileSync("a.txt", ${value})`,
						timeout: 60,
					});
					expect(result.isError).not.toBe(true);
					const changes = result.details?.changes ?? [];
					expect(changes.map(change => [change.tool, path.basename(String(change.args?.path))])).toEqual([
						["edit", "a.txt"],
					]);
					expect(changes[0]?.inner).toMatchObject({ diff: `-1|${before}\n+1|${after}` });
				}
			},
		);
	}

	for (const language of ["js", "py"] as const) {
		it.skipIf((language === "py" && !PYTHON_INTEGRATION) || !Bun.which("node") || !Bun.which("python3"))(
			`${language}: lists the files the Python, Node and Bun programs the cell starts changed`,
			async () => {
				const root = await fs.realpath(sandbox.dir());
				await initRepo(root);
				await commitFiles(root, { "a.txt": "one\n" });
				const result = await new EvalTool(sandbox.session()).execute("call", {
					language,
					code: SPAWN_CELLS[language],
					timeout: 60,
				});
				expect(result.isError).not.toBe(true);
				const changed = (result.details?.changes ?? []).map(change => path.basename(String(change.args?.path)));
				expect(changed.sort()).toEqual(
					language === "py" ? ["bun.txt", "node.txt"] : ["bun.txt", "env.txt", "node.txt", "py.txt"],
				);
			},
		);
	}

	it("journals eligible repo text and skips loose datasets, credentials, artifacts and oversized rewrites", async () => {
		const root = await fs.realpath(sandbox.dir());
		const cwd = path.join(root, "repo");
		const artifacts = path.join(cwd, "private-artifacts");
		await using scratch = await TempDir.create("@omp-eval-scratch-");
		const temporary = scratch.join("note.txt");
		const csv = path.join(cwd, "small.csv");
		const large = path.join(cwd, "large.csv");
		const env = path.join(cwd, ".env.production");
		const cases = path.join(root, "dataset", "cases");
		const newFiles = Array.from({ length: 6 }, (_, index) => path.join(cwd, `source-${index}.ts`));
		const state = path.join(artifacts, "transcript.txt");
		await fs.mkdir(cwd);
		await initRepo(cwd);
		await Bun.write(csv, "old\n");
		await Bun.write(large, Buffer.alloc(10 * 1024 * 1024, 97));
		const records: FileChange[] = [];
		const session = sandbox.session(
			{},
			{
				cwd,
				getArtifactsDir: () => artifacts,
				recordFileChange: ({ path, before, after }) => {
					records.push({ path, before, after });
				},
			},
		);
		const result = await new EvalTool(session).execute("loose-files", {
			language: "js",
			code: [
				`await Bun.write(${JSON.stringify(csv)}, "new\\n");`,
				`for (let i = 0; i < 32; i++) await Bun.write(${JSON.stringify(cases)} + "/" + i + "/intent.json", "{}");`,
				`await write(${JSON.stringify(path.join(cases, "summary.csv"))}, "32");`,
				`for (const file of ${JSON.stringify(newFiles)}) await write(file, "export {};\\n");`,
				`await write(${JSON.stringify(env)}, "test-secret");`,
				`await write(${JSON.stringify(temporary)}, "scratch");`,
				`await Bun.write(${JSON.stringify(state)}, "test-private");`,
				`await write(${JSON.stringify(large)}, "short now");`,
			].join("\n"),
		});
		expect(result.isError).not.toBe(true);
		const eligible = [csv, ...newFiles].sort();
		expect(records.map(record => record.path).sort()).toEqual(eligible);
		expect(records.find(record => record.path === csv)).toEqual({ path: csv, before: "old\n", after: "new\n" });
		expect(result.details?.changes?.map(change => change.args?.path).sort()).toEqual(eligible);
		// Exclusion affects attribution, not the underlying writes.
		expect(await Bun.file(path.join(cases, "31", "intent.json")).text()).toBe("{}");
		expect(await Bun.file(path.join(cases, "summary.csv")).text()).toBe("32");
		expect(await Promise.all([env, temporary, state, large].map(file => Bun.file(file).text()))).toEqual([
			"test-secret",
			"scratch",
			"test-private",
			"short now",
		]);
	});

	it("js: lists a file the cell changed through both sh() and its own I/O once, with the net diff", async () => {
		const root = await fs.realpath(sandbox.dir());
		await initRepo(root);
		await commitFiles(root, { "a.txt": "one\ntwo\n" });
		// The shell spells the path through the session cwd, the cell's own I/O through the physical one.
		const result = await new EvalTool(sandbox.session()).execute("call", {
			language: "js",
			code: [
				'import * as fs from "node:fs";',
				"await sh(\"sed -i 's/one/1/' a.txt\");",
				'fs.writeFileSync("a.txt", fs.readFileSync("a.txt", "utf8") + "three\\n");',
			].join("\n"),
			timeout: 60,
		});
		expect(result.isError).not.toBe(true);
		const changes = result.details?.changes ?? [];
		expect(changes.map(change => [change.tool, path.basename(String(change.args?.path))])).toEqual([
			["edit", "a.txt"],
		]);
		expect((changes[0]?.inner as EditToolDetails).diff).toBe("-1|one\n+1|1\n 2|two\n+3|three");
	});

	it("js: lists on each of two overlapping cells only what the programs it started changed", async () => {
		const root = await fs.realpath(sandbox.dir());
		await initRepo(root);
		await commitFiles(root, { "a.txt": "one\n" });
		const session = sandbox.session();
		// Both cells run in the session's one realm; neither starts its program until the other is running.
		const run = (file: string) =>
			new EvalTool(session).execute(`call-${file}`, {
				language: "js",
				code: [
					"globalThis.bothRunning ??= Promise.withResolvers();",
					"globalThis.cellsRunning = (globalThis.cellsRunning ?? 0) + 1;",
					"if (globalThis.cellsRunning === 2) globalThis.bothRunning.resolve();",
					"await globalThis.bothRunning.promise;",
					`await Bun.$\`bun -e "await Bun.write('${file}', 'x')"\`;`,
				].join("\n"),
				timeout: 60,
			});
		const results = await Promise.all([run("cell1.txt"), run("cell2.txt")]);
		expect(results.map(result => result.isError)).not.toContain(true);
		expect(
			results.map(result =>
				(result.details?.changes ?? []).map(change => [change.tool, path.basename(String(change.args?.path))]),
			),
		).toEqual([[["write", "cell1.txt"]], [["write", "cell2.txt"]]]);
	});

	it("js: cuts the card of a large file the cell wrote, not the file", async () => {
		const root = await fs.realpath(sandbox.dir());
		await initRepo(root);
		await commitFiles(root, { "a.txt": "one\n" });
		const content = "line\n".repeat(30_000);
		const result = await new EvalTool(sandbox.session()).execute("call", {
			language: "js",
			code: ['import * as fs from "node:fs";', 'fs.writeFileSync("big.txt", "line\\n".repeat(30_000));'].join("\n"),
			timeout: 60,
		});
		expect(result.isError).not.toBe(true);
		const changes = result.details?.changes ?? [];
		expect(changes.map(change => [change.tool, path.basename(String(change.args?.path))])).toEqual([
			["write", "big.txt"],
		]);
		const shown = String(changes[0]?.args?.content);
		expect(shown.length).toBeLessThan(80_000);
		expect(shown).toContain("… (truncated,");
		// The card shows the file's head.
		expect(content.startsWith(shown.slice(0, shown.indexOf("\n… (truncated,")))).toBe(true);
		expect(await Bun.file(path.join(root, "big.txt")).text()).toBe(content);
	});
});
