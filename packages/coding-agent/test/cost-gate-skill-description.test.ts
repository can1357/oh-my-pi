import { expect, it } from "bun:test";
import * as path from "node:path";
import { $ } from "bun";
import { createProductionChildEnv } from "../../../scripts/test-env";

const fixture = path.join(import.meta.dir, "fixtures/cost-gate-skill-description.ts");

async function run(mode: "supplied" | "root" | "metered" | "queued"): Promise<{ calls: number; spent: number }> {
	// The fixture must run outside the test runtime, which the CI runner marks on every child via PI_TEST_RUNTIME:
	// it runs as production, in a home of its own.
	using production = createProductionChildEnv();
	const result = await $`${process.execPath} ${fixture} ${mode}`.env(production.env).quiet().nothrow();
	if (result.exitCode !== 0) throw new Error(result.stderr.toString());
	return JSON.parse(result.stdout.toString());
}

it.each([
	["supplied", 0, 1],
	["root", 0, 1],
	["metered", 1, 1.25],
	["queued", 1, 1],
] as const)(
	"applies the session-tree budget to startup skill compression: %s",
	async (mode, calls, spent) => {
		expect(await run(mode)).toEqual({ calls, spent });
	},
	15_000,
);
