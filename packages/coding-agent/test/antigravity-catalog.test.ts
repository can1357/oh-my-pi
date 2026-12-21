import * as fs from "node:fs/promises";
import * as path from "node:path";
import { test } from "bun:test";
import { TempDir } from "@oh-my-pi/pi-utils";

async function probe(scenario: string) {
	await using tmp = await TempDir.create("antigravity-catalog-");
	const executable = tmp.join("agy.ts");
	await Bun.write(
		executable,
		`#!/usr/bin/env bun
import * as fs from "node:fs/promises";
if (Bun.argv.slice(2).join(" ") !== "models") process.exit(2);
const home = process.env.HOME;
await fs.appendFile(home + "/calls", "models\\n");
process.stdout.write(await Bun.file(home + "/models").text());
if (await Bun.file(home + "/fail").exists()) process.exitCode = 1;
`,
	);
	await fs.chmod(executable, 0o755);
	const child = Bun.spawn(
		[
			process.execPath,
			"-e",
			`import * as assert from "node:assert/strict";
import { accountsAdvertising, fetchDynamicModels } from "./src/antigravity/catalog";
import { accountsFile } from "./src/antigravity/cli";
const home = process.env.HOME;
const [a, b, c] = ["a", "b", "c"].map(key => ({id: key.repeat(24), email: key + "@example.com", home: home + "/" + key}));
const save = accounts => Bun.write(accountsFile, JSON.stringify(accounts));
const roster = (account, ...rows) => Bun.write(account.home + "/models", rows.join("\\n"));
const low = "gemini-4-neon-low\\tGemini Neon (Low)";
const high = "gemini-4-neon-high\\tGemini Neon (High)";
const fixed = "gpt-oss-120b-medium\\tGPT-OSS 120B (Medium)";
${scenario}`,
		],
		{
			cwd: path.resolve(import.meta.dir, ".."),
			env: {
				AGY_BIN: executable,
				HOME: tmp.path(),
				PATH: path.dirname(process.execPath),
				PI_CODING_AGENT_DIR: tmp.join("agent"),
				PI_TEST_RUNTIME: "1",
			},
			stdout: "ignore",
			stderr: "pipe",
			timeout: 5_000,
		},
	);
	const [code, stderr] = await Promise.all([child.exited, Bun.readableStreamToText(child.stderr)]);
	if (code !== 0) throw new Error(`Catalog probe exited with ${code}: ${stderr}`);
}

test("discovery combines split effort families without granting one home another's models", async () => {
	await probe(`
await save([a, b, c]);
await roster(a, high, fixed);
await Bun.write(a.home + "/fail", "1");
await roster(b, low, fixed, fixed);
await roster(c, high, fixed, "last-only\\tLast model");
const models = await fetchDynamicModels();
assert.deepEqual(models.map(model => model.id), ["gemini-4-neon", "gpt-oss-120b-medium", "last-only"]);
assert.deepEqual(models[0].thinking.efforts, ["low", "high"]);
assert.equal(models[0].thinking.defaultLevel, "high");
assert.equal(models[1].thinking, undefined);
assert.deepEqual(await accountsAdvertising([a, b, c], "gemini-4-neon", "high"), [c]);
assert.deepEqual(await accountsAdvertising([c, b], "gemini-4-neon", "low"), [b]);
assert.deepEqual(await accountsAdvertising([c, b], "gemini-4-neon", "medium"), []);
assert.deepEqual(await accountsAdvertising([c, b], "gpt-oss-120b-medium"), [c, b]);
assert.deepEqual(await accountsAdvertising([c, b], "gpt-oss-120b", "medium"), []);
assert.deepEqual(await accountsAdvertising([b], "last-only"), []);
assert.equal(await Bun.file(b.home + "/calls").text(), "models\\n");
`);
});

test("a cold worker probes only its candidates and never reuses a roster across homes or refreshes", async () => {
	await probe(`
await save([a, b]);
await roster(a, high);
await roster(b, low);
assert.deepEqual(await accountsAdvertising([a], "gemini-4-neon", "high"), [a]);
assert.equal(await Bun.file(b.home + "/calls").exists(), false);
const moved = { ...a, home: c.home };
await roster(moved, low);
assert.deepEqual(await accountsAdvertising([moved], "gemini-4-neon", "high"), []);
assert.deepEqual(await accountsAdvertising([moved], "gemini-4-neon", "low"), [moved]);
await fetchDynamicModels();
await roster(a, "gemini-4-neon\\tGemini Neon");
await roster(b, "not a model");
const refreshed = await fetchDynamicModels();
assert.deepEqual(refreshed.map(model => model.id), ["gemini-4-neon"]);
assert.equal(refreshed[0].thinking, undefined);
assert.deepEqual(await accountsAdvertising([a, b], "gemini-4-neon"), [a]);
assert.deepEqual(await accountsAdvertising([a, b], "gemini-4-neon", "high"), []);
assert.deepEqual(await accountsAdvertising([a, b], "gemini-4-neon", "low"), []);
`);
});

test("default-home discovery and offline seeds never qualify a failed saved account", async () => {
	await probe(`
await roster({home}, low, high);
assert.deepEqual((await fetchDynamicModels()).map(model => model.id), ["gemini-4-neon"]);
await save([a]);
await roster(a, "gemini-nano-banana-3\\tNano Banana 3");
assert.ok((await fetchDynamicModels()).some(model => model.id === "gemini-4-carbon"));
assert.deepEqual(await accountsAdvertising([a], "gemini-4-neon", "low"), []);
assert.deepEqual(await accountsAdvertising([a], "gemini-4-carbon", "medium"), []);
await roster(a, low);
assert.deepEqual(await accountsAdvertising([a], "gemini-4-neon", "low"), [a]);
`);
});

test("cancellation rejects the entire lookup even with a successful cached candidate", async () => {
	await probe(`
await roster(a, fixed);
await roster(b, fixed);
assert.deepEqual(await accountsAdvertising([a], "gpt-oss-120b-medium"), [a]);
const ctrl = new AbortController();
const cancelled = new Error("cancelled");
const lookup = accountsAdvertising([a, b], "gpt-oss-120b-medium", undefined, ctrl.signal);
ctrl.abort(cancelled);
await assert.rejects(lookup, error => error === cancelled);
await assert.rejects(accountsAdvertising([a], "gpt-oss-120b-medium", undefined, ctrl.signal), error => error === cancelled);
`);
});
