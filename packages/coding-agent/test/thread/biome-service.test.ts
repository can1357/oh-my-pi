import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { BiomeClient } from "../../src/lsp/clients/biome-client";
import type { Diagnostic } from "../../src/lsp/types";
import { biomeThreadService } from "../../src/thread/services/biome";
import type { BiomeWorkerProbe } from "../fixtures/biome-worker";
import { writeFakeExecutable } from "../helpers/fake-executable";
import { type ServiceWorker, startServiceWorker } from "../helpers/service-worker";

const FIXTURE = new URL("../fixtures/biome-worker.ts", import.meta.url);

/** Fake Biome tail: a report with one finding named after the linted file. */
const REPORT = `
const target = process.argv.at(-1);
console.log(JSON.stringify({ diagnostics: [{ message: require("node:path").basename(target), severity: "error",
	category: "lint/test", location: { path: target, start: { line: 1, column: 1 }, end: { line: 1, column: 2 } } }] }));
process.exit(1);
`;

/** The finding messages, or the failure, of one lint. */
function outcome(lint: Promise<Diagnostic[]>): Promise<string[] | string> {
	return lint.then(
		diagnostics => diagnostics.map(diagnostic => diagnostic.message),
		error => String(error),
	);
}

async function waitForFile(file: string): Promise<void> {
	// A real child process publishes readiness through the filesystem.
	const deadline = Date.now() + 5_000;
	while (!(await Bun.file(file).exists())) {
		if (Date.now() > deadline) throw new Error(`Fixture did not create ${file}`);
		await Bun.sleep(10);
	}
}

describe("biome thread service", () => {
	const dirs: string[] = [];
	const clients: BiomeClient[] = [];
	let fixture: ServiceWorker<BiomeWorkerProbe> | undefined;

	afterEach(async () => {
		await fixture?.stop();
		fixture = undefined;
		await Promise.all(clients.splice(0).map(client => client.dispose()));
		await Promise.all(dirs.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
	});

	/** A directory holding a one-line TypeScript file for each of `files`. */
	async function project(...files: string[]): Promise<string> {
		const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "omp-biome-service-test-")));
		dirs.push(root);
		await Promise.all(files.map(file => Bun.write(path.join(root, file), "export const value = 1;\n")));
		return root;
	}

	function lintOnMain(command: string, root: string, file: string): Promise<string[] | string> {
		const client = new BiomeClient({ command }, root);
		clients.push(client);
		return outcome(client.lint(path.join(root, file)));
	}

	it("runs a worker's lint and a main-thread lint as one native scan at a time", async () => {
		const root = await project("worker.ts", "main.ts");
		const lock = path.join(root, "lock");
		const overlap = path.join(root, "overlap");
		const command = writeFakeExecutable(
			root,
			"biome",
			`
const fs = require("node:fs");
try { fs.closeSync(fs.openSync(${JSON.stringify(lock)}, "wx")); }
catch { fs.writeFileSync(${JSON.stringify(overlap)}, "overlap"); process.exit(3); }
// This separate native process needs real time; the test's fake clock cannot drive it.
await Bun.sleep(300);
fs.unlinkSync(${JSON.stringify(lock)});
${REPORT}`,
		);
		fixture = await startServiceWorker<BiomeWorkerProbe>(FIXTURE, [biomeThreadService]);

		const outcomes = await Promise.all([
			outcome(fixture.probe.lint(command, root, path.join(root, "worker.ts"))),
			lintOnMain(command, root, "main.ts"),
		]);

		expect({ outcomes, overlap: await Bun.file(overlap).exists() }).toEqual({
			outcomes: [["worker.ts"], ["main.ts"]],
			overlap: false,
		});
	}, 15_000);

	it("ends a stopped worker's native scan before the next main-thread scan starts", async () => {
		const root = await project("hung.ts", "next.ts");
		const pidFile = path.join(root, "hung.pid");
		const overlap = path.join(root, "overlap");
		const command = writeFakeExecutable(
			root,
			"biome",
			`
const fs = require("node:fs");
if (process.argv.at(-1).endsWith("hung.ts")) {
	fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
	setInterval(() => {}, 60_000);
} else {
	try {
		process.kill(Number(fs.readFileSync(${JSON.stringify(pidFile)}, "utf8")), 0);
		fs.writeFileSync(${JSON.stringify(overlap)}, "the stopped worker's scan is still running");
	} catch {}
	${REPORT}
}`,
		);
		fixture = await startServiceWorker<BiomeWorkerProbe>(FIXTURE, [biomeThreadService]);
		const hung = outcome(fixture.probe.lint(command, root, path.join(root, "hung.ts")));
		await waitForFile(pidFile);
		const pid = Number(await Bun.file(pidFile).text());
		try {
			await fixture.stop();
			fixture = undefined;

			const next = await lintOnMain(command, root, "next.ts");

			expect({ next, overlap: await Bun.file(overlap).exists() }).toEqual({ next: ["next.ts"], overlap: false });
		} finally {
			try {
				process.kill(pid, "SIGKILL");
			} catch {}
			await hung;
		}
	}, 15_000);
});
