import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { getTinyLocalModelSpec } from "../src/tiny/models";
import { isolatedCliEnv } from "./helpers/Ucodingagen29";

const script = path.join(import.meta.dir, "../scripts/bench-title-models.ts");

let dir = "";

beforeEach(async () => {
	dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-bench-title-"));
});

afterEach(() => removeWithRetries(dir));

/** Run the benchmark of `models` over one recorded prompt, with an isolated home. */
async function runBench(models: string) {
	const dbPath = path.join(dir, "history.db");
	const db = new Database(dbPath);
	db.run("CREATE TABLE history (id INTEGER PRIMARY KEY, prompt TEXT, session_id TEXT)");
	db.run("INSERT INTO history (prompt, session_id) VALUES ('Fix the login page redirect', 'session')");
	db.close();
	const report = path.join(dir, "report.json");
	const args = ["--no-ollama", "--models", models, "--db", dbPath, "--out", report];
	const proc = Bun.spawn([process.execPath, script, ...args], {
		cwd: dir,
		env: isolatedCliEnv(path.join(dir, "home"), "PI_TINY_DEVICE", "PI_TINY_DTYPE"),
		stdin: "ignore",
		stdout: "ignore",
		stderr: "pipe",
	});
	const [exitCode, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
	return { exitCode, stderr, reported: await Bun.file(report).exists() };
}

it("stops with the download command instead of reporting empty titles for a missing local model", async () => {
	const { exitCode, stderr, reported } = await runBench("lfm2.5-230m");
	expect(stderr).toContain("omp tiny-models download lfm2.5-230m");
	expect(exitCode).toBe(1);
	expect(reported).toBe(false);
}, 60_000);

it("looks for the files the configured precision needs", async () => {
	const agentDir = path.join(dir, "home/.omp/agent");
	await Bun.write(path.join(agentDir, "config.yml"), "providers:\n  tinyModelDtype: fp16\n");
	const files = ["config.json", "generation_config.json", "tokenizer.json", "tokenizer_config.json"];
	for (const [model, precision] of [
		["lfm2.5-230m", "fp16"],
		["lfm2.5-350m", "q4"],
	]) {
		const repo = path.join(agentDir, "cache/tiny-models", getTinyLocalModelSpec(model!)!.repo);
		for (const file of [...files, `onnx/model_${precision}.onnx`]) await Bun.write(path.join(repo, file), "{}");
	}
	// Only the model at the default precision is missing, so no worker starts either way.
	const { exitCode, stderr } = await runBench("lfm2.5-230m,lfm2.5-350m");
	expect(exitCode).toBe(1);
	expect(stderr).toContain("omp tiny-models download lfm2.5-350m");
	expect(stderr).not.toContain("omp tiny-models download lfm2.5-230m");
}, 60_000);
