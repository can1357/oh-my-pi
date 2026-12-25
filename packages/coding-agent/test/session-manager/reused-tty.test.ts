import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";

const TURN = path.join(import.meta.dir, "../fixtures/continue-turn.ts");

/**
 * One TTY device handed to successive terminals: every `terminal(script)` runs
 * its own shell as session leader on the same device, as when the OS reuses it.
 * In a script, `turn` launches omp (see the fixture).
 */
async function onOneDevice(
	run: (terminal: (script: string, env?: Record<string, string>) => Promise<void>, dir: string) => Promise<void>,
): Promise<void> {
	using temp = TempDir.createSync("omp-reused-tty-");
	const dir = temp.path();
	fs.mkdirSync(path.join(dir, "project"));
	let output = "";
	const decoder = new TextDecoder();
	await using device = new Bun.Terminal({
		data(_tty, data) {
			output += decoder.decode(data, { stream: true });
		},
	});
	await run(async (script, env) => {
		const proc = Bun.spawn(["sh", "-c", `turn() { "$BUN" "$TURN" "$@" || exit 1; }\n${script}`], {
			env: {
				PATH: process.env.PATH,
				HOME: dir,
				TERM: "xterm-256color",
				BUN: process.execPath,
				TURN,
				TURN_DIR: dir,
				...env,
			},
			terminal: device,
			detached: true,
		});
		if ((await proc.exited) !== 0) throw new Error(`terminal script failed: ${output}`);
	}, dir);
}

const continued = (dir: string, name: string) => Bun.file(path.join(dir, name)).text();

// Linux only: the fixture was reported to fail on macOS (#24289).
describe.skipIf(process.platform !== "linux")("--continue on a reused TTY device (#24289)", () => {
	it("keeps a terminal's own session but not one a closed terminal left on the device", async () => {
		await onOneDevice(async (terminal, dir) => {
			// BRAVO is newer and comes from outside any terminal.
			await terminal(`turn save ALPHA
turn save BRAVO </dev/null
turn continue "$TURN_DIR/same"
turn save CHARLIE </dev/null`);
			await terminal(`turn continue "$TURN_DIR/reused"`);
			expect(await continued(dir, "same")).toBe("ALPHA");
			expect(await continued(dir, "reused")).toBe("CHARLIE");
		});
	}, 60_000);

	it("returns a Rex pane to its own session after the server restarts", async () => {
		await onOneDevice(async (terminal, dir) => {
			const a = { REX_BLOCK: "block:a" };
			const b = { REX_BLOCK: "block:b" };
			await terminal("turn save ALPHA", a);
			await terminal("turn save BRAVO", b);
			await terminal(`turn continue "$TURN_DIR/a"`, a);
			await terminal(`turn continue "$TURN_DIR/b"`, b);
			expect(await continued(dir, "a")).toBe("ALPHA");
			expect(await continued(dir, "b")).toBe("BRAVO");
		});
	}, 60_000);

	it("does not share a Rex pane's record among the panes of a multiplexer inside it", async () => {
		await onOneDevice(async (terminal, dir) => {
			const inner = { REX_BLOCK: "block:a", TMUX: "/tmp/tmux-0/default,1,0" };
			await terminal("turn save ALPHA\nturn save BRAVO </dev/null", inner);
			await terminal(`turn continue "$TURN_DIR/inner"`, inner);
			expect(await continued(dir, "inner")).toBe("BRAVO");
		});
	}, 60_000);
});
