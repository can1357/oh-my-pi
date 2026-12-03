/**
 * A subagent's tool receives the named secret its spawner authorized when the model calls it with the secret's
 * placeholder: at the spawn, after a revive in memory, and after a revive from the stored session, which takes the
 * secret from the live parent. No line of the subagent's session file, its spawn spec included, holds the value. A
 * record that does not name the secret inputs, or holds no spawn spec, revives with no named secret, as on `main`: its
 * session holds none, and a tool it calls with the placeholder receives the placeholder.
 */
import { afterEach, expect, it } from "bun:test";
import * as path from "node:path";
import { buildSecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets";
import type { NamedSecretEntry } from "@oh-my-pi/pi-coding-agent/secrets/obfuscator";
import { createEvalCustomTools } from "@oh-my-pi/pi-coding-agent/task/eval-tools";
import { getAgentDir } from "@oh-my-pi/pi-utils";
import {
	editSessionRecords,
	editStoredSpawnSpecs,
	type LiveParent,
	LOOKUP_TOOL,
	openReviveEnv,
	type ReviveEnv,
	sessionInitRecords,
} from "./revive-harness";

const SECRET_INPUTS: readonly string[] = ["inheritedNamedSecrets", "inheritedSecretKeyDir"];

/** The one named secret the parent authorizes for its children: a test value. */
const SECRET: NamedSecretEntry = { id: "deploy_token", value: "made-up-deploy-token-7f3a91c0", ephemeral: false };

let env: ReviveEnv | undefined;

afterEach(async () => {
	await env?.close();
	env = undefined;
});

/**
 * A process whose root authorizes {@link SECRET} under its own placeholder key directory, whose kernel defines
 * {@link LOOKUP_TOOL}, and whose subagents' model calls that tool with the secret's placeholder at the spawn and at
 * each wake.
 */
async function openWithSecret() {
	const opened = await openReviveEnv({ "eval.tools.enabled": true });
	env = opened;
	const root = opened.createLiveParent();
	const keyDir = path.join(opened.root, "parent-secret-keys");
	root.toolSession.getNamedSecrets = () => [SECRET];
	root.toolSession.secretKeyDir = keyDir;
	opened.kernels.define(root.toolSession, [LOOKUP_TOOL]);
	// The placeholder the parent's registry gives the secret; a registry keyed in the same directory maps it back.
	const registry = await buildSecretObfuscator({
		cwd: opened.cwd,
		agentDir: getAgentDir(),
		keyDir,
		includeScanner: false,
		namedSecrets: [SECRET],
	});
	const placeholder = registry?.placeholderForNamedSecret(SECRET.id);
	if (!placeholder) throw new Error("The parent's registry gave the secret no placeholder");
	const call = { name: LOOKUP_TOOL.name, arguments: { key: placeholder } };
	opened.spawnToolCall = call;
	opened.wakeToolCall = call;
	opened.installColdReviver(root);
	return { env: opened, root, placeholder };
}

/** The `key` arguments the kernel's tool received since its call `from`. */
function receivedKeys(opened: ReviveEnv, from: number): unknown[] {
	return opened.kernels.calls.slice(from).map(call => call.args.key);
}

/** Spawns `id` with the kernel's tool and parks it; returns it with the keys its tool received on the spawn's run. */
async function spawnAndPark(opened: ReviveEnv, root: LiveParent, id: string) {
	const customTools = createEvalCustomTools(root.toolSession, [LOOKUP_TOOL]);
	const from = opened.kernels.calls.length;
	const spawned = await opened.spawn(opened.taskSpawn(root, id, { invocationKind: "eval", customTools }));
	const keys = receivedKeys(opened, from);
	await opened.park(id);
	return { spawned, keys };
}

/**
 * Revives parked `id` (in memory while its reviver is adopted, else from the stored session) and wakes it; returns the
 * keys its tool received on the wake and the ids of the named secrets its session holds.
 */
async function reviveAndWake(opened: ReviveEnv, id: string) {
	const from = opened.kernels.calls.length;
	const revived = await opened.revive(id);
	await opened.wake(revived.session, id);
	const namedSecrets = (revived.session.obfuscator?.getNamedSecrets() ?? []).map(entry => entry.id);
	return { keys: receivedKeys(opened, from), namedSecrets };
}

it("hands a subagent's tool its spawner's named secret at the spawn and after both revives, and stores no value", async () => {
	const { env, root } = await openWithSecret();
	const { spawned, keys } = await spawnAndPark(env, root, "SecretRoutes");
	const warm = (await reviveAndWake(env, spawned.id)).keys;
	await env.park(spawned.id);
	env.dropWarmReviver(spawned.id);
	const cold = (await reviveAndWake(env, spawned.id)).keys;

	expect({ spawn: keys, warm, cold }).toEqual({ spawn: [SECRET.value], warm: [SECRET.value], cold: [SECRET.value] });
	// The spawn spec names both secret inputs; no line of the session file, the spawn spec included, holds the value.
	const specs = (await sessionInitRecords(spawned.sessionFile)).map(record => record.spawnSpec);
	expect(specs.length).toBeGreaterThan(0);
	for (const spec of specs) {
		const names = (spec as { liveInputs?: unknown } | undefined)?.liveInputs;
		expect(names).toEqual(expect.arrayContaining([...SECRET_INPUTS]));
	}
	expect(await Bun.file(spawned.sessionFile).text()).not.toContain(SECRET.value);
}, 30_000);

it("revives with no named secret from the stored session where the record does not name the secret inputs or holds no spawn spec", async () => {
	const { env, root, placeholder } = await openWithSecret();

	// A spec written before the secret inputs were live inputs (at 1e842999 or earlier) lists neither name.
	const older = await spawnAndPark(env, root, "OlderSpecSecret");
	const edited = await editStoredSpawnSpecs(older.spawned.sessionFile, spec => {
		spec.liveInputs = (spec.liveInputs as string[]).filter(name => !SECRET_INPUTS.includes(name));
	});
	expect(edited).toBeGreaterThan(0);
	env.dropWarmReviver(older.spawned.id);
	const olderSpec = await reviveAndWake(env, older.spawned.id);

	// A record with no spawn spec, as an omp before spawn specs wrote, names no live input at all.
	const noSpecRecord = await spawnAndPark(env, root, "NoSpecSecret");
	expect(
		await editSessionRecords(
			noSpecRecord.spawned.sessionFile,
			record => record.type === "session_init" && delete record.spawnSpec,
		),
	).toBeGreaterThan(0);
	env.dropWarmReviver(noSpecRecord.spawned.id);
	const noSpec = await reviveAndWake(env, noSpecRecord.spawned.id);

	// A record with no spawn spec names no custom tool either, so it has no `lookup_rows` to call; its session holds no
	// named secret.
	expect({ olderSpec, noSpec }).toEqual({
		olderSpec: { keys: [placeholder], namedSecrets: [] },
		noSpec: { keys: [], namedSecrets: [] },
	});
}, 30_000);
