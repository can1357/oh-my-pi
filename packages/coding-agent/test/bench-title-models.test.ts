import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { isolatedCliEnv } from "./helpers/Ucodingagen29";

const script = path.join(import.meta.dir, "../scripts/bench-title-models.ts");

let dir = "";

beforeEach(async () => {
	dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-bench-title-"));
});

afterEach(() => removeWithRetries(dir));

it("stops with the download command instead of reporting empty titles for a missing local model", async () => {
	const dbPath = path.join(dir, "history.db");
	const db = new Database(dbPath);
	db.run("CREATE TABLE history (id INTEGER PRIMARY KEY, prompt TEXT, session_id TEXT)");
	db.run("INSERT INTO history (prompt, session_id) VALUES ('Fix the login page redirect', 'session')");
	db.close();
	const report = path.join(dir, "report.json");
	const args = ["--no-ollama", "--models", "lfm2.5-230m", "--db", dbPath, "--out", report];
	const proc = Bun.spawn([process.execPath, script, ...args], {
		cwd: dir,
		env: isolatedCliEnv(path.join(dir, "home"), "PI_TINY_DEVICE", "PI_TINY_DTYPE"),
		stdin: "ignore",
		stdout: "ignore",
		stderr: "pipe",
	});
	const [exitCode, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
	expect(stderr).toContain("omp tiny-models download lfm2.5-230m");
	expect(exitCode).toBe(1);
	expect(await Bun.file(report).exists()).toBe(false);
}, 60_000);
