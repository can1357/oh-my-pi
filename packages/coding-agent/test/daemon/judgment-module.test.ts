/** `judgment.pruneCache` reaching the maintenance worker: which global configs decide whether a shared cache is pruned. */
import { Database } from "bun:sqlite";
import { afterEach, expect, it } from "bun:test";
import * as path from "node:path";
import { setAgentDir } from "@oh-my-pi/pi-utils";
import { Settings } from "../../src/config/settings";
import type { ModuleClient, ModuleContext } from "../../src/daemon/module";
import { judgmentModule, pingJudgmentDaemon } from "../../src/daemon/modules/judgment";
import { JudgmentCache } from "../../src/judgment/cache";
import { cfgJudgmentPruneCache } from "../../src/judgment/settings";
import { IsolatedDaemon, waitFor } from "../fixtures/daemon-harness";
import { useSettingsSandbox } from "../helpers/tcodingagen35-settings";

const box = useSettingsSandbox();
afterEach(() => judgmentModule.dispose?.());

/** A cache holding one billed request whose state has no answers, with its final VACUUM still owed. */
function seedCache(): string {
	const file = box.path("cache.db");
	JudgmentCache.open(file).close();
	using db = new Database(file);
	db.run(`CREATE TABLE judgment_vacuum_pending (id INTEGER PRIMARY KEY);
INSERT INTO judgment_state VALUES(1,randomblob(32),x'00',1);
INSERT INTO judgment_usage VALUES(1,1,'[]','p','m',1,1,1,1)`);
	return file;
}

/** Billed requests left once maintenance, whose last write drops the VACUUM marker, has finished. */
async function billedAfterMaintenance(file: string): Promise<number> {
	using db = new Database(file, { readonly: true });
	await waitFor(
		() => !db.query("SELECT 1 FROM sqlite_schema WHERE name='judgment_vacuum_pending'").get(),
		"judgment cache maintenance",
	);
	return db.query<{ n: number }, []>("SELECT count(*) AS n FROM judgment_usage").get()!.n;
}

it.each([
	["prunes when no config sets it", undefined, 0],
	["prunes when it is on", "judgment:\n  pruneCache: true\n", 0],
	["keeps everything when one agent directory sharing the cache turned it off", "judgment:\n  pruneCache: false\n", 1],
	["keeps everything when a config cannot be read", "judgment: [unclosed\n", 1],
])("%s", async (_, config, billed) => {
	if (config !== undefined) await Bun.write(box.configPath, config);
	const file = seedCache();
	await judgmentModule.call!(
		{} as ModuleContext,
		"ping",
		{ path: file, configDirs: [box.agentDir, box.path("other-agent")] },
		{} as ModuleClient,
		undefined,
	);
	expect(await billedAfterMaintenance(file)).toBe(billed);
});

it("carries the saved setting from a client through a real daemon to its worker", async () => {
	const settings = await Settings.loadIsolated({ agentDir: box.agentDir, cwd: box.cwd });
	cfgJudgmentPruneCache.set(settings, false);
	await settings.flush();
	setAgentDir(box.agentDir);
	const file = seedCache();
	await using _daemon = await IsolatedDaemon.running();
	await pingJudgmentDaemon(path.resolve(file));
	expect(await billedAfterMaintenance(file)).toBe(1);
}, 60_000);
