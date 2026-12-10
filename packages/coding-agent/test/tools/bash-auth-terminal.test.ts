import { describe, expect, it } from "bun:test";
import { AuthTerminal, persistableAuthArgv } from "../../src/tools/bash-auth-terminal";

describe("persistableAuthArgv", () => {
	it("takes a plain privileged command line", () => {
		expect(persistableAuthArgv("doas pacman -S --noconfirm grub-hook")).toEqual([
			"doas",
			"pacman",
			"-S",
			"--noconfirm",
			"grub-hook",
		]);
		expect(persistableAuthArgv("/usr/bin/sudo -u root systemctl restart nginx")).toEqual([
			"/usr/bin/sudo",
			"-u",
			"root",
			"systemctl",
			"restart",
			"nginx",
		]);
	});

	it("keeps the per-call terminal for a line a POSIX shell would read differently", () => {
		// Not a privileged command at all.
		expect(persistableAuthArgv("pacman -S grub-hook")).toBeUndefined();
		// A second command, pipeline, redirection or operator.
		expect(persistableAuthArgv("doas pacman -S x; echo done")).toBeUndefined();
		expect(persistableAuthArgv("doas pacman -S x | tee log")).toBeUndefined();
		expect(persistableAuthArgv("doas pacman -S x > /tmp/log")).toBeUndefined();
		// Expansions, quotes, globs and assignments need the tool's own shell.
		expect(persistableAuthArgv("doas pacman -S $pkg")).toBeUndefined();
		expect(persistableAuthArgv("doas pacman -S 'grub hook'")).toBeUndefined();
		expect(persistableAuthArgv("doas pacman -S grub-*")).toBeUndefined();
		expect(persistableAuthArgv("PKG=x doas pacman -S $PKG")).toBeUndefined();
		// Its own options already say no prompt is possible.
		expect(persistableAuthArgv("doas -n true")).toBeUndefined();
	});
});

/** Run one argv on the terminal and collect everything it printed. */
async function run(
	terminal: AuthTerminal,
	argv: readonly string[],
): Promise<{ output: string; exitCode: number | undefined }> {
	const chunks: string[] = [];
	const started = terminal.begin({ argv, cwd: "/tmp" });
	const result = await started.start(chunk => chunks.push(chunk));
	return { output: chunks.join(""), exitCode: result.exitCode };
}

describe("AuthTerminal", () => {
	it("runs every command as a child of the one shell, on the one tty", async () => {
		const terminal = new AuthTerminal(() => ({
			cwd: "/tmp",
			env: { PATH: "/usr/bin:/bin", TERM: "dumb" },
			cols: 80,
			rows: 24,
		}));
		try {
			const probe = ["/bin/sh", "-c", "ps -o ppid= -p $$; tty"];
			const first = await run(terminal, probe);
			const second = await run(terminal, probe);
			const [firstParent, firstTty] = first.output
				.trim()
				.split("\n")
				.map(line => line.trim());
			const [secondParent, secondTty] = second.output
				.trim()
				.split("\n")
				.map(line => line.trim());
			// The parent pid, session and tty are what `doas` names its password cache after.
			expect(firstParent).toMatch(/^\d+$/u);
			expect(secondParent).toBe(firstParent);
			expect(firstTty).toMatch(/^\/dev\/pts\/\d+$/u);
			expect(secondTty).toBe(firstTty);
		} finally {
			terminal.dispose();
		}
	}, 20_000);

	it("holds a second command until the first finishes", async () => {
		const terminal = new AuthTerminal(() => ({
			cwd: "/tmp",
			env: { PATH: "/usr/bin:/bin", TERM: "dumb" },
			cols: 80,
			rows: 24,
		}));
		try {
			const first = terminal.begin({ argv: ["/bin/sh", "-c", "sleep 0.2; echo first"], cwd: "/tmp" });
			const firstChunks: string[] = [];
			const firstDone = first.start(chunk => firstChunks.push(chunk));
			const second = terminal.begin({ argv: ["/bin/sh", "-c", "echo second"], cwd: "/tmp" });
			const secondChunks: string[] = [];
			const secondDone = second.start(chunk => secondChunks.push(chunk));
			const [firstResult, secondResult] = await Promise.all([firstDone, secondDone]);
			expect(firstResult.exitCode).toBe(0);
			expect(secondResult.exitCode).toBe(0);
			// Overlapping calls queue on the one shell: neither run sees the other's output.
			expect(firstChunks.join("")).toContain("first");
			expect(firstChunks.join("")).not.toContain("second");
			expect(secondChunks.join("")).toContain("second");
		} finally {
			terminal.dispose();
		}
	}, 20_000);

	it("keeps each command's output and exit status its own", async () => {
		const terminal = new AuthTerminal(() => ({
			cwd: "/tmp",
			env: { PATH: "/usr/bin:/bin", TERM: "dumb" },
			cols: 80,
			rows: 24,
		}));
		try {
			const first = await run(terminal, ["/bin/sh", "-c", "echo first"]);
			expect(first.output).toContain("first");
			expect(first.exitCode).toBe(0);

			const second = await run(terminal, ["/bin/sh", "-c", "echo second; exit 7"]);
			expect(second.output).toContain("second");
			expect(second.output).not.toContain("first");
			expect(second.exitCode).toBe(7);
		} finally {
			terminal.dispose();
		}
	}, 20_000);
});
