#!/usr/bin/env bun
/**
 * `bun run lint:py` and `bun run fix:py`: ruff over `python/` and `sdk/python/`
 * with the ruff that python/robomp's `dev` extra pins, run as `python3 -m ruff`.
 *
 * The pin is read from python/robomp/pyproject.toml (`"ruff==<version>"`). A
 * `python3` whose ruff is another version, or that has none, is refused before
 * ruff runs, so the lane's result does not depend on the ruff a machine has
 * installed; the refusal names `python3 -m pip install ruff==<version>`, which
 * installs the pinned one for the same `python3` the lane runs.
 *
 * Usage: bun scripts/ruff.ts check|fix
 */
import * as path from "node:path";
import { $ } from "bun";

const repoRoot = path.join(import.meta.dir, "..");
const PYPROJECT = "python/robomp/pyproject.toml";
const TARGETS = ["python", "sdk/python"];

const mode = process.argv[2];
if (mode !== "check" && mode !== "fix") {
	console.error("usage: bun scripts/ruff.ts check|fix");
	process.exit(2);
}
const lane = mode === "check" ? "lint:py" : "fix:py";

const pyproject = await Bun.file(path.join(repoRoot, PYPROJECT)).text();
const pin = pyproject.match(/"ruff==([^"]+)"/)?.[1];
if (!pin) {
	console.error(`${lane}: ${PYPROJECT} pins no ruff ("ruff==<version>" in the dev extra)`);
	process.exit(1);
}

const probe = await $`python3 -m ruff --version`.cwd(repoRoot).quiet().nothrow();
const found = probe.exitCode === 0 ? probe.text().trim() : null;
if (found !== `ruff ${pin}`) {
	// Bun Shell exits 1 for a command it cannot find, as python3 does for a missing
	// module, so look python3 up on PATH. Bun.which, not $which: on macOS $which
	// also finds Xcode's python3 off PATH, which Bun Shell cannot run.
	const why = found
		? `python3 -m ruff runs ${found}`
		: Bun.which("python3")
			? "python3 has no ruff module"
			: "python3 is not on PATH";
	console.error(
		`${lane} needs ruff ${pin} (the dev extra of ${PYPROJECT}), but ${why}. ` +
			`Install it with \`python3 -m pip install ruff==${pin}\`.`,
	);
	process.exit(1);
}

const steps =
	mode === "check"
		? [
				["check", ...TARGETS],
				["format", "--check", ...TARGETS],
			]
		: [
				["check", "--fix", ...TARGETS],
				["format", ...TARGETS],
			];
// Bun.spawnSync with inherit, not Bun Shell: Bun Shell pipes the child's output,
// so ruff would lose the terminal and its colours.
for (const args of steps) {
	const run = Bun.spawnSync(["python3", "-m", "ruff", ...args], {
		cwd: repoRoot,
		stdout: "inherit",
		stderr: "inherit",
	});
	if (run.exitCode !== 0) process.exit(run.exitCode || 1);
}
