import { expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { readLines, TempDir } from "@oh-my-pi/pi-utils";

function launch(dir: TempDir, mode: "hold" | "exit") {
	const temp = dir.path();
	return Bun.spawn([process.execPath, path.join(import.meta.dir, "fixtures/cold-spill-probe.ts"), mode], {
		env: { ...process.env, TEMP: temp, TMP: temp, TMPDIR: temp },
		stdin: "pipe",
		stdout: "pipe",
		stderr: "inherit",
	});
}

async function spillName(stdout: ReadableStream<Uint8Array>): Promise<string> {
	for await (const line of readLines(stdout)) return new TextDecoder().decode(line).trimEnd();
	throw new Error("Child exited without reporting a spill");
}

it("removes a live ColdStore spill on normal process exit", async () => {
	using dir = TempDir.createSync("omp-cold-exit-");
	await using child = launch(dir, "hold");
	const spill = path.join(dir.path(), await spillName(child.stdout));
	expect(fs.statSync(spill).size).toBe(65_538);
	child.stdin.end();
	expect(await child.exited).toBe(0);
	expect(fs.existsSync(spill)).toBe(false);
});

it.skipIf(process.platform !== "win32")(
	"reclaims an interrupted spill without deleting an open spill or a journal",
	async () => {
		using dir = TempDir.createSync("omp-cold-recovery-");
		const journal = path.join(dir.path(), "session.jsonl");
		const lookalike = path.join(dir.path(), ".omp-cold-not-a-spill");
		const directory = path.join(dir.path(), `.omp-cold-${process.pid}-${Bun.randomUUIDv7()}`);
		const journalContent = '{"type":"session"}\n';
		await Bun.write(journal, journalContent);
		await Bun.write(lookalike, "unrelated file");
		fs.mkdirSync(directory);

		await using live = launch(dir, "hold");
		const liveName = await spillName(live.stdout);
		await using interrupted = launch(dir, "hold");
		const abandoned = path.join(dir.path(), await spillName(interrupted.stdout));
		interrupted.kill("SIGKILL");
		await interrupted.exited;
		expect(fs.statSync(abandoned).size).toBe(65_538);

		await using next = launch(dir, "exit");
		await spillName(next.stdout);
		expect(await next.exited).toBe(0);
		expect(fs.existsSync(abandoned)).toBe(false);
		expect(fs.statSync(path.join(dir.path(), liveName)).size).toBe(65_538);
		expect(await Bun.file(journal).text()).toBe(journalContent);
		expect(await Bun.file(lookalike).text()).toBe("unrelated file");
		expect(fs.statSync(directory).isDirectory()).toBe(true);
		live.stdin.end();
		expect(await live.exited).toBe(0);
	},
);
