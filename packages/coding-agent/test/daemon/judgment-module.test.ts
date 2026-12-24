/** Which config decides whether the daemon prunes a judgment cache, through real daemons and their real worker. */
import { Database } from "bun:sqlite";
import { beforeEach, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { setAgentDir } from "@oh-my-pi/pi-utils";
import { closeDaemonClient } from "../../src/daemon/client";
import { pingJudgmentDaemon } from "../../src/daemon/modules/judgment";
import { DAEMON_IDLE_EXIT_GRACE_ENV, DAEMON_WORKER_ARG } from "../../src/daemon/protocol";
import { JudgmentCache } from "../../src/judgment/cache";
import { IsolatedDaemon, waitFor } from "../fixtures/daemon-harness";
import { restoreEnvValue } from "../helpers/settings-test-state";
import { useSettingsSandbox } from "../helpers/tcodingagen35-settings";

const ON = "judgment:\n  pruneCache: true\n";
const OFF = "judgment:\n  pruneCache: false\n";
const packageRoot = path.join(import.meta.dir, "..", "..");

const box = useSettingsSandbox();
/** The authoritative config directory, `~/.omp/agent` under the test's own home. */
const rootConfig = (name: string) => box.path("home", ".omp", "agent", name);

beforeEach(async () => {
	// The daemon child resolves its home from the environment, this process through the mock.
	restoreEnvValue("HOME", box.path("home"));
	restoreEnvValue("PI_CONFIG_DIR", undefined);
	vi.spyOn(os, "homedir").mockReturnValue(box.path("home"));
	await fs.mkdir(box.path("home", ".omp", "agent"), { recursive: true });
});

/** A cache holding one billed request whose state has no answers, with its final VACUUM still owed. */
function seedCache(file: string): string {
	JudgmentCache.open(file).close();
	using db = new Database(file);
	db.run(`CREATE TABLE judgment_vacuum_pending (id INTEGER PRIMARY KEY);
INSERT INTO judgment_state VALUES(1,randomblob(32),x'00',1);
INSERT INTO judgment_usage VALUES(1,1,'[]','p','m',1,1,1,1)`);
	return file;
}

const billedRequests = (db: Database) =>
	db.query<{ n: number }, []>("SELECT count(*) AS n FROM judgment_usage").get()!.n;

/** Billed requests left once maintenance, whose last write drops the VACUUM marker, has finished. */
async function billedAfterMaintenance(file: string): Promise<number> {
	using db = new Database(file, { readonly: true });
	await waitFor(
		() => !db.query("SELECT 1 FROM sqlite_schema WHERE name='judgment_vacuum_pending'").get(),
		"judgment cache maintenance",
	);
	return billedRequests(db);
}

it("follows the root config at each run, and prunes only when it is absent or readable and on", async () => {
	await using _daemon = await IsolatedDaemon.running();
	const billedWith = async (name: string, prepare: () => Promise<unknown>) => {
		await fs.rm(rootConfig("config.yml"), { recursive: true, force: true });
		await fs.rm(rootConfig("config.yaml"), { force: true });
		await prepare();
		const file = seedCache(box.path(`${name}.db`));
		await pingJudgmentDaemon(file);
		return billedAfterMaintenance(file);
	};
	const billed = {
		absent: await billedWith("absent", async () => {}),
		on: await billedWith("on", () => Bun.write(rootConfig("config.yml"), ON)),
		off: await billedWith("off", () => Bun.write(rootConfig("config.yml"), OFF)),
		offInYaml: await billedWith("yaml", () => Bun.write(rootConfig("config.yaml"), OFF)),
		malformed: await billedWith("malformed", () => Bun.write(rootConfig("config.yml"), "judgment: [unclosed\n")),
		notBoolean: await billedWith("text", () =>
			Bun.write(rootConfig("config.yml"), 'judgment:\n  pruneCache: "no"\n'),
		),
		directory: await billedWith("directory", async () => {
			await fs.mkdir(rootConfig("config.yml"));
			await Bun.write(rootConfig("config.yaml"), ON);
		}),
	};
	expect(billed).toEqual({ absent: 0, on: 0, off: 1, offInYaml: 1, malformed: 1, notBoolean: 1, directory: 1 });
}, 60_000);

it("applies the root config to every client, whatever their own agent directory or overlay says", async () => {
	await Bun.write(rootConfig("config.yml"), OFF);
	await Bun.write(box.configPath, ON);
	await Bun.write(box.path("overlay.yml"), ON);
	restoreEnvValue("PI_CONFIG_FILES", box.path("overlay.yml"));
	await using _daemon = await IsolatedDaemon.running();
	const billed: number[] = [];
	for (const agentDir of [box.agentDir, box.path("other-agent")]) {
		setAgentDir(agentDir);
		const file = seedCache(box.path(`${path.basename(agentDir)}.db`));
		await pingJudgmentDaemon(file);
		billed.push(await billedAfterMaintenance(file));
		// The next ping comes from a new client connection.
		await closeDaemonClient();
	}
	expect(billed).toEqual([1, 1]);
}, 60_000);

it.each([
	["prunes the default cache by default", undefined, {}, [".omp"], 0],
	["honors an opt-out before any client connects", OFF, {}, [".omp"], 1],
	[
		"honors it when a profile's client starts the daemon",
		OFF,
		{ OMP_PROFILE: "work" },
		[".omp", "profiles", "work"],
		1,
	],
] as const)(
	"at daemon startup, %s",
	async (_, config, env, cacheRoot, billed) => {
		if (config) await Bun.write(rootConfig("config.yml"), config);
		const file = seedCache(box.path("home", ...cacheRoot, "cache", "judgment-cache.db"));
		// No OMP_DAEMON_DIR: the normal startup path, contained by the private home.
		const daemon = Bun.spawn([process.execPath, "src/cli.ts", DAEMON_WORKER_ARG], {
			cwd: packageRoot,
			env: { PATH: process.env.PATH ?? "", HOME: box.path("home"), [DAEMON_IDLE_EXIT_GRACE_ENV]: "100", ...env },
			stdout: "ignore",
			stderr: "ignore",
		});
		try {
			expect(await billedAfterMaintenance(file)).toBe(billed);
		} finally {
			daemon.kill();
			await daemon.exited;
		}
	},
	60_000,
);

it("rejects a maintenance request without a boolean prune instead of running it", async () => {
	const file = seedCache(box.path("cache.db"));
	const worker = new Worker(new URL("../../src/judgment/cache-worker.ts", import.meta.url).href, { type: "module" });
	try {
		const { promise, resolve } = Promise.withResolvers<unknown>();
		worker.addEventListener("message", event => resolve(event.data));
		worker.postMessage({ path: file });
		expect(await promise).toContain("expected a string `path` and a boolean `prune`");
	} finally {
		worker.terminate();
	}
	using db = new Database(file, { readonly: true });
	expect(db.query("SELECT 1 FROM sqlite_schema WHERE name='judgment_vacuum_pending'").get()).not.toBeNull();
});
