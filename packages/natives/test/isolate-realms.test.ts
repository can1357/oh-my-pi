import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { spawnText } from "./helpers/tnatives1";

const FIXTURES = path.join(import.meta.dir, "fixtures", "isolate-realms");
const TIMEOUT_MS = 30_000;

/**
 * One `bun test --isolate` process over `file`, `filler.ts` and `check.ts`, which uses the addon itself, forces
 * collection and reads a heap snapshot for the class only `file` loads (`fixtureAlive`) and for one it keeps itself
 * (`checkSeen`, so the read cannot pass by reading nothing). Under `--isolate` every test file gets a new realm and a
 * new env on the same thread, and Bun keeps the earlier env alive, so a reference the addon keeps through that env
 * keeps `file`'s whole realm.
 */
async function realmsAfterLaterFiles(file: string): Promise<{ checkSeen: boolean; fixtureAlive: boolean }> {
	const { stdout, stderr, exitCode } = await spawnText(
		[process.execPath, "test", "--isolate", `./${file}`, "./filler.ts", "./check.ts"],
		{ cwd: FIXTURES, killAfterMs: TIMEOUT_MS - 5_000 },
	);
	const checkSeen = /^check realm seen: (true|false)$/m.exec(stdout)?.[1];
	const fixtureAlive = /^fixture realm alive: (true|false)$/m.exec(stdout)?.[1];
	if (exitCode !== 0 || checkSeen === undefined || fixtureAlive === undefined) {
		throw new Error(`bun test exited with ${exitCode}\nstdout:\n${stdout}\nstderr:\n${stderr}`);
	}
	return { checkSeen: checkSeen === "true", fixtureAlive: fixtureAlive === "true" };
}

// Needs this PR's rust; PR CI loads main's newest or the published natives build. Measured on Linux only: on
// other platforms Bun's conservative stack scan may keep a dropped object alive.
const unmeasured = process.env.GITHUB_EVENT_NAME === "pull_request" || process.platform !== "linux";

describe.skipIf(unmeasured)("a test file's realm under bun test --isolate", () => {
	test(
		"is collected once a later file sends over IPC, though it queued a flush",
		async () => {
			expect(await realmsAfterLaterFiles("send-line.ts")).toEqual({ checkSeen: true, fixtureAlive: false });
		},
		TIMEOUT_MS,
	);

	test(
		"is collected once a later file counts a message, though its module state keeps a MessageCounter",
		async () => {
			expect(await realmsAfterLaterFiles("count-message.ts")).toEqual({ checkSeen: true, fixtureAlive: false });
		},
		TIMEOUT_MS,
	);
});
