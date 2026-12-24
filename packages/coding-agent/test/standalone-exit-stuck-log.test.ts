import { expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";

it.skipIf(process.platform === "win32")(
	"omp git returns to the shell although its log write is stuck",
	async () => {
		using temp = TempDir.createSync("omp-stuck-log-");
		const home = temp.join("home");
		const repo = temp.join("repo");
		const logs = path.join(home, ".omp/logs");
		fs.mkdirSync(logs, { recursive: true });
		fs.mkdirSync(repo);
		expect(Bun.spawnSync(["git", "init", "-q", repo]).exitCode).toBe(0);
		fs.writeFileSync(path.join(repo, "changed.txt"), "x\n");

		const painted = Promise.withResolvers<void>();
		let output = "";
		const decoder = new TextDecoder();
		await using terminal = new Bun.Terminal({
			cols: 120,
			rows: 30,
			data(_tty, data) {
				output += decoder.decode(data, { stream: true });
				if (output.includes("changed.txt")) painted.resolve();
			},
		});
		// The log is a pipe, on which a write waits as on a stuck disk once it is full. Descriptor 9 keeps it open for
		// reading, without which opening it would wait already.
		const proc = Bun.spawn(
			[
				"sh",
				"-c",
				`log="$HOME/.omp/logs/omp.$(date +%Y-%m-%d).$$.log"; mkfifo "$log" && exec 9<>"$log" "$@"`,
				"sh",
				process.execPath,
				"--preload",
				path.join(import.meta.dir, "fixtures/warn-on-signal.ts"),
				path.join(import.meta.dir, "../src/cli.ts"),
				"git",
			],
			{ cwd: repo, env: { PATH: process.env.PATH, HOME: home, TERM: "xterm-256color" }, terminal },
		);
		const ended = (ms: number) => Promise.race([proc.exited, Bun.sleep(ms).then(() => "still running")]);
		let pipe: number | undefined;
		try {
			await Promise.race([
				painted.promise,
				ended(20_000).then(state => {
					throw new Error(`omp git did not paint (${state}): ${output}`);
				}),
			]);
			const [log] = fs.readdirSync(logs);
			pipe = fs.openSync(path.join(logs, log!), fs.constants.O_RDWR | fs.constants.O_NONBLOCK);
			try {
				for (;;) fs.writeSync(pipe, Buffer.alloc(4096));
			} catch {
				// Full.
			}
			proc.kill("SIGUSR2");
			// Real time: the warning has to reach its write before the UI stops.
			await Bun.sleep(300);
			terminal.write("q");
			expect(await ended(10_000)).toBe(0);
		} finally {
			proc.kill("SIGKILL");
			await proc.exited;
			if (pipe !== undefined) fs.closeSync(pipe);
		}
	},
	40_000,
);
