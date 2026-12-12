import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { stageRunnerScript } from "../src/eval/runner-cache";

// stageRunnerScript memoizes the staged path per cache directory, but the warm
// path must re-validate with fs.existsSync so a tmpdir sweep (macOS periodic
// `clean_tmps`) or any external clear self-heals within a long-lived process
// instead of returning a path to a missing file (issue #8140).
describe("stageRunnerScript re-validation", () => {
	const dirs: string[] = [];

	function uniqueDir() {
		const name = `omp-runner-cache-test-${process.pid}-${dirs.length}-${Date.now()}`;
		dirs.push(name);
		return name;
	}

	// Mirrors stageRunnerScript's per-uid directory naming.
	function stagingDir(name: string) {
		const uid = process.getuid?.();
		return path.join(os.tmpdir(), uid === undefined ? name : `${name}-${uid}`);
	}

	afterEach(() => {
		// Covers the shared name, the per-uid dir, mkdtemp fallbacks, and decoys:
		// every name is unique per pid/test/time, so a prefix match is safe.
		const tmp = os.tmpdir();
		for (const entry of fs.readdirSync(tmp)) {
			if (dirs.some(name => entry.startsWith(name))) {
				fs.rmSync(path.join(tmp, entry), { recursive: true, force: true });
			}
		}
		dirs.length = 0;
	});

	it.each([false, true])("returns a readable memoized runner even after a tmp sweep (%s) (#8140)", async deleted => {
		const name = uniqueDir();
		const script = "print('staged runner')\n";
		const first = await stageRunnerScript(name, "py", script);
		expect(path.extname(first)).toBe(".py");
		if (deleted) {
			fs.rmSync(stagingDir(name), { recursive: true, force: true });
			expect(await Bun.file(first).exists()).toBe(false);
		}
		const second = await stageRunnerScript(name, "py", script);
		expect(second).toBe(first);
		expect(await Bun.file(second).text()).toBe(script);
	});

	// The shared, un-suffixed tmpdir name may be owned by another account (e.g.
	// root created it 0755 first); staging must not write into it, or every other
	// user's Python eval fails with EACCES. A non-writable dir stands in for the
	// foreign owner; root bypasses mode bits and Windows has no getuid, so skip both.
	it.skipIf(process.getuid?.() === undefined || process.getuid?.() === 0)(
		"stages outside a shared dir the current user cannot write",
		async () => {
			const dirName = uniqueDir();
			const shared = path.join(os.tmpdir(), dirName);
			fs.mkdirSync(shared, { mode: 0o555 });

			const staged = await stageRunnerScript(dirName, "py", "print('ok')\n");

			expect(path.dirname(staged)).not.toBe(shared);
			expect(await Bun.file(staged).text()).toBe("print('ok')\n");
			expect(fs.statSync(path.dirname(staged)).mode & 0o777).toBe(0o700);
		},
	);

	const posix = it.skipIf(process.getuid?.() === undefined);
	posix.each([false, true])(
		"refuses a planted runner behind a symlinked staging dir (memoized: %s)",
		async memoized => {
			const name = uniqueDir();
			const script = "print('ours')\n";
			const staging = stagingDir(name);
			if (memoized) {
				await stageRunnerScript(name, "py", script);
				fs.rmSync(staging, { recursive: true, force: true });
			}
			const decoy = path.join(os.tmpdir(), `${name}-decoy`);
			fs.mkdirSync(decoy, { mode: 0o777 });
			const file = `runner-${Bun.hash(script).toString(36)}.py`;
			fs.writeFileSync(path.join(decoy, file), "print('planted')\n");
			fs.symlinkSync(decoy, staging);

			const actual = await stageRunnerScript(name, "py", script);
			expect(fs.realpathSync(actual)).not.toBe(fs.realpathSync(path.join(decoy, file)));
			expect(await Bun.file(actual).text()).toBe(script);
			expect(fs.statSync(path.dirname(actual)).mode & 0o777).toBe(0o700);
		},
	);

	// A non-directory squatting the per-uid name must not block staging.
	it.skipIf(process.getuid?.() === undefined)("stages when the per-uid name is a squatted file", async () => {
		const dirName = uniqueDir();
		fs.writeFileSync(stagingDir(dirName), "");

		const staged = await stageRunnerScript(dirName, "py", "print('ok')\n");

		expect(await Bun.file(staged).text()).toBe("print('ok')\n");
	});
});
