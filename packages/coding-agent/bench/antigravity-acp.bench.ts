import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";

const legacyNative = process.env.OMP_ANTIGRAVITY_LEGACY_NATIVE;
if (!legacyNative) throw new Error("Set OMP_ANTIGRAVITY_LEGACY_NATIVE to the baseline src/antigravity/native.ts.");

async function measure(retain: boolean) {
	await using tmp = await TempDir.create("antigravity-acp-bench-");
	await Bun.write(tmp.join("acp-bench.json"), JSON.stringify({ startup: 40, prompt: 5 }));
	const child = Bun.spawn(
		[
			process.execPath,
			"-e",
			`
import { runAcp } from "./src/antigravity/native";
const retain = ${retain};
const home = process.env.HOME;
const sessions = new Map();
const timings = [];
let previous;
for (let index = 0; index < 4; index++) {
	const started = performance.now();
	const result = await runAcp({
		account: { home, id: "bench", email: "bench@example.com" }, cwd: home,
		model: "test-model", effort: "high", prompt: "benchmark", previous,
		stateKey: "bench", sessions: retain ? sessions : undefined, onText() {},
	});
	timings.push(performance.now() - started);
	previous = result.sessionId;
}
const retained = sessions.size;
for (const host of sessions.values()) host.close();
console.log(JSON.stringify({ timings, retained }));`,
		],
		{
			cwd: path.resolve(import.meta.dir, ".."),
			env: {
				HOME: tmp.path(),
				AGY_BIN: path.join(import.meta.dir, "..", "test", "fixtures", "antigravity-acp-bench.ts"),
				PATH: path.dirname(process.execPath),
				PI_TEST_RUNTIME: "1",
			},
			stdout: "pipe",
			stderr: "pipe",
			timeout: 5_000,
		},
	);
	const [code, stdout, stderr] = await Promise.all([
		child.exited,
		Bun.readableStreamToText(child.stdout),
		Bun.readableStreamToText(child.stderr),
	]);
	if (code !== 0) throw new Error(`ACP benchmark failed (${code}): ${stderr}`);
	const events = await Bun.file(tmp.join("acp-bench-events.jsonl")).text();
	const rows = events
		.trim()
		.split("\n")
		.map(line => JSON.parse(line));
	return {
		...JSON.parse(stdout),
		spawns: rows.filter(row => row.type === "spawn").length,
		prompts: rows.filter(row => row.type === "prompt").length,
	};
}

async function measureLegacy() {
	await using tmp = await TempDir.create("antigravity-cli-bench-");
	await Bun.write(tmp.join("acp-bench.json"), JSON.stringify({ startup: 40, prompt: 5 }));
	const child = Bun.spawn(
		[
			process.execPath,
			"-e",
			`
import { runCli } from ${JSON.stringify(legacyNative)};
const home = process.env.HOME;
const timings = [];
let previous;
for (let index = 0; index < 4; index++) {
	const started = performance.now();
	const result = await runCli({
		account: { home, id: "bench", email: "bench@example.com" }, cwd: home,
		model: "test-model", effort: "high", prompt: "benchmark", previous, onText() {},
	});
	timings.push(performance.now() - started);
	previous = result.sessionId;
}
console.log(JSON.stringify({ timings }));`,
		],
		{
			cwd: path.resolve(import.meta.dir, ".."),
			env: {
				HOME: tmp.path(),
				AGY_BIN: path.join(import.meta.dir, "..", "test", "fixtures", "antigravity-cli-bench.ts"),
				PATH: path.dirname(process.execPath),
				PI_TEST_RUNTIME: "1",
			},
			stdout: "pipe",
			stderr: "pipe",
			timeout: 5_000,
		},
	);
	const [code, stdout, stderr] = await Promise.all([
		child.exited,
		Bun.readableStreamToText(child.stdout),
		Bun.readableStreamToText(child.stderr),
	]);
	if (code !== 0) throw new Error(`Legacy CLI benchmark failed (${code}): ${stderr}`);
	const events = await Bun.file(tmp.join("acp-legacy-events.jsonl")).text();
	const rows = events
		.trim()
		.split("\n")
		.map(line => JSON.parse(line));
	return {
		...JSON.parse(stdout),
		spawns: rows.filter(row => row.type === "spawn").length,
		prompts: rows.filter(row => row.type === "prompt").length,
	};
}

const legacy = await measureLegacy();
const ephemeral = await measure(false);
const persistent = await measure(true);
const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);
const legacyMs = sum(legacy.timings);
const ephemeralMs = sum(ephemeral.timings);
const persistentMs = sum(persistent.timings);
const warmAverageMs = sum(persistent.timings.slice(1)) / 3;
if (
	legacy.spawns !== 4 ||
	legacy.prompts !== 4 ||
	ephemeral.spawns !== 4 ||
	persistent.spawns !== 1 ||
	ephemeral.prompts !== 4 ||
	persistent.prompts !== 4 ||
	persistent.retained !== 1
) {
	throw new Error("Unexpected ACP benchmark lifecycle counts.");
}
if (persistentMs >= ephemeralMs || persistentMs >= legacyMs)
	throw new Error("Persistent ACP was not faster than the baselines.");
console.log(
	JSON.stringify(
		{
			turnsPerMode: 4,
			legacyCli: { spawns: legacy.spawns, prompts: legacy.prompts, totalMs: Math.round(legacyMs) },
			ephemeral: { spawns: ephemeral.spawns, prompts: ephemeral.prompts, totalMs: Math.round(ephemeralMs) },
			persistent: {
				spawns: persistent.spawns,
				prompts: persistent.prompts,
				totalMs: Math.round(persistentMs),
				warmAverageMs: Math.round(warmAverageMs),
			},
			speedup: Number((ephemeralMs / persistentMs).toFixed(2)),
			speedupVsLegacyCli: Number((legacyMs / persistentMs).toFixed(2)),
		},
		null,
		2,
	),
);
