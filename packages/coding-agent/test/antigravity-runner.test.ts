import * as fs from "node:fs/promises";
import * as path from "node:path";
import { expect, test } from "bun:test";
import { TempDir } from "@oh-my-pi/pi-utils";

interface Scenario {
	previous?: string;
	image?: boolean;
	cancelOnText?: boolean;
	exitCode?: number;
}

async function run(events: unknown[], options: Scenario = {}) {
	await using tmp = await TempDir.create("antigravity-runner-");
	const executable = tmp.join("agy.ts");
	await Bun.write(
		executable,
		`#!/usr/bin/env bun
const { message } = await Bun.stdin.json();
const { events, exitCode = 0 } = JSON.parse(message.content);
process.stdout.write(events.map(event => JSON.stringify(event)).join("\\n"));
process.exitCode = exitCode;
`,
	);
	await fs.chmod(executable, 0o755);
	const child = Bun.spawn(
		[
			process.execPath,
			"-e",
			`import { runCli } from "./src/antigravity/native";
const { events, previous, image, cancelOnText, exitCode } = await Bun.stdin.json();
const home = process.env.HOME;
const controller = new AbortController();
const deltas = [], sessions = [], tools = [];
try {
	const result = await runCli({
		account: { home, id: "probe", email: "probe@example.com" },
		cwd: home, model: "test-model", previous, signal: controller.signal,
		prompt: JSON.stringify({ events, exitCode }),
		onSession(id) { sessions.push(id); },
		onImageTool: image ? state => tools.push(state) : undefined,
		onText(delta) {
			deltas.push(delta);
			if (cancelOnText) controller.abort(new Error("cancelled by reader"));
		},
	});
	console.log(JSON.stringify({ result, deltas, sessions, tools }));
} catch (error) {
	console.log(JSON.stringify({ error: error.message, deltas, sessions, tools }));
}`,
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
			stdin: Buffer.from(JSON.stringify({ events, ...options })),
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
	if (code !== 0) throw new Error(`Runner probe exited with ${code}: ${stderr}`);
	return JSON.parse(stdout);
}

const init = { event: "init", conversation_id: "one" };
const delta = { event: "step_update", step_update: { step_type: "agent_response", text_delta: "hello" } };
const success = { event: "result", result: { status: "SUCCESS", conversation_id: "one", response: "hello" } };
const done = { event: "result", result: { status: "SUCCESS" } };

test("a result-only turn supplies its conversation and text, ignoring events after the terminal result", async () => {
	const terminal = { event: "result", result: { ...success.result, response: "answer", finish_reason: "max_tokens" } };
	expect(await run([terminal, delta])).toMatchObject({
		result: { sessionId: "one", stopReason: "length" },
		deltas: ["answer"],
		sessions: ["one"],
	});
});

test("a final snapshot only adds the missing suffix and does not repeat streamed text", async () => {
	const final = { event: "result", result: { ...success.result, response: "hello world" } };
	expect(await run([init, delta, final])).toMatchObject({ deltas: ["hello", " world"], sessions: ["one"] });
	expect(await run([init, delta, success])).toMatchObject({ deltas: ["hello"], result: { sessionId: "one" } });
	expect(await run([init, delta, done])).toMatchObject({ deltas: ["hello"], result: { sessionId: "one" } });
});

test("no result or empty successful chat cannot finish a turn", async () => {
	expect(await run([init, delta])).toMatchObject({ error: expect.stringContaining("no result"), deltas: ["hello"] });
	expect(await run([init, done])).toMatchObject({ error: expect.stringContaining("empty chat"), deltas: [] });
});

test("completed image tools need no chat text and can report the conversation on a step", async () => {
	const image = {
		event: "step_update",
		step_update: { step_type: "tool", tool_name: "generate_image", state: "DONE", conversation_id: "one" },
	};
	expect(await run([image, done], { image: true })).toMatchObject({
		result: { sessionId: "one" },
		deltas: [],
		sessions: ["one"],
		tools: ["completed"],
	});
});

test("missing or inconsistent conversation IDs never publish a resumable success", async () => {
	const missing = { event: "result", result: { status: "SUCCESS", response: "answer" } };
	const foreignStep = { event: "step_update", step_update: { ...delta.step_update, conversation_id: "two" } };
	const foreignResult = { event: "result", result: { ...success.result, conversation_id: "two" } };
	const rejected = { error: expect.stringContaining("conversation ID"), deltas: [] };
	expect(await run([missing])).toMatchObject(rejected);
	expect(await run([init, foreignStep, success])).toMatchObject(rejected);
	expect(await run([init, foreignResult])).toMatchObject(rejected);
	expect(await run([init, success], { previous: "two" })).toMatchObject(rejected);
});

test("a terminal failure is not replaced by later output or by a missing ID error", async () => {
	const failure = { event: "result", result: { status: "ERROR", message: "conversation not found" } };
	expect(await run([failure, delta, success])).toMatchObject({ error: "conversation not found", deltas: [] });
	expect(await run([success], { exitCode: 1 })).toMatchObject({ error: expect.any(String), deltas: [] });
});

test("cancellation during a callback stops buffered deltas and prevents terminal success", async () => {
	const cancelled = { error: "cancelled by reader", deltas: ["hello"] };
	expect(await run([init, delta, delta, success], { cancelOnText: true })).toMatchObject(cancelled);
	expect(await run([success], { cancelOnText: true })).toMatchObject(cancelled);
});
