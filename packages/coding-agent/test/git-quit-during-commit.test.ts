import { expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";

it.skipIf(process.platform === "win32")(
	"omp git finishes a running commit when the user quits",
	async () => {
		using temp = TempDir.createSync("omp-git-quit-");
		const home = temp.join("home");
		const repo = temp.join("repo");
		const hookStarted = temp.join("hook-started");
		fs.mkdirSync(home);
		fs.mkdirSync(repo);
		const env = { PATH: process.env.PATH, HOME: home, TERM: "xterm-256color" };
		const git = (...args: string[]): string => {
			const result = Bun.spawnSync(["git", ...args], { cwd: repo, env });
			expect(result.exitCode, result.stderr.toString()).toBe(0);
			return result.stdout.toString().trim();
		};
		git("init", "-q");
		git("config", "user.name", "Test");
		git("config", "user.email", "test@example.invalid");
		git("commit", "-q", "--allow-empty", "-m", "first");
		fs.writeFileSync(path.join(repo, "changed.txt"), "x\n");
		git("add", "changed.txt");
		fs.writeFileSync(path.join(repo, ".git/hooks/pre-commit"), `#!/bin/sh\ntouch '${hookStarted}'\nsleep 2\n`, {
			mode: 0o755,
		});

		let output = "";
		const decoder = new TextDecoder();
		await using terminal = new Bun.Terminal({
			cols: 120,
			rows: 30,
			data(_tty, data) {
				output += decoder.decode(data, { stream: true });
			},
		});
		const proc = Bun.spawn([process.execPath, path.join(import.meta.dir, "../src/cli.ts"), "git"], {
			cwd: repo,
			env,
			terminal,
		});
		const until = async (what: string, done: () => boolean): Promise<void> => {
			const deadline = performance.now() + 20_000;
			while (!done()) {
				if (proc.exitCode !== null || performance.now() > deadline) throw new Error(`no ${what}: ${output}`);
				await Bun.sleep(20);
			}
		};
		try {
			await until("file list", () => output.includes("changed.txt"));
			terminal.write("c");
			// Real time: the terminal parser reads keys that arrive together as one sequence.
			await Bun.sleep(300);
			terminal.write("probe");
			await Bun.sleep(300);
			terminal.write("\x1b");
			await Bun.sleep(300);
			terminal.write("\r");
			await until("running hook", () => fs.existsSync(hookStarted));
			terminal.write("\x03");
			expect(await Promise.race([proc.exited, Bun.sleep(15_000).then(() => "still running")])).toBe(0);
			expect(git("log", "--format=%s")).toBe("probe\nfirst");
			expect(git("status", "--porcelain")).toBe("");
		} finally {
			proc.kill("SIGKILL");
			await proc.exited;
		}
	},
	60_000,
);
