import * as path from "node:path";
import { expect, test } from "bun:test";
import { TempDir } from "@oh-my-pi/pi-utils";

interface AcpEvent {
	type: string;
	method?: string;
	params: { configId?: string; value?: string; prompt?: unknown[] };
}

interface Scenario {
	prompts: string[];
	efforts?: string[];
	previous?: string;
	image?: boolean;
	vision?: boolean;
	noImageCapability?: boolean;
	retain?: boolean;
	stateKeys?: string[];
	replacePrevious?: string;
	freshSecond?: boolean;
	closeAfterFirst?: boolean;
	cancelOnText?: boolean;
	missingId?: boolean;
}

async function run(options: Scenario) {
	await using tmp = await TempDir.create("antigravity-acp-runner-");
	if (options.noImageCapability) await Bun.write(tmp.join("no-images"), "1");
	if (options.missingId) await Bun.write(tmp.join("missing-id"), "1");
	const child = Bun.spawn(
		[
			process.execPath,
			"-e",
			`import { runAcp } from "./src/antigravity/native";
import {preparePrompt} from "./src/antigravity/stream";
const options = await Bun.stdin.json();
const home = process.env.HOME;
const sessions = new Map();
const turns = [];
let previous = options.previous;
for (let index = 0; index < options.prompts.length; index++) {
	const controller = new AbortController();
	const deltas = [], sessionIds = [], tools = [];
	const input=options.vision?await preparePrompt({messages:[{role:"user",timestamp:0,content:[{type:"text",text:options.prompts[index]},{type:"image",mimeType:"image/png",data:btoa("test-image")},{type:"text",text:"end"}]}]},false):undefined;
 try {
  const result = await runAcp({
			account: { home, id: "probe", email: "probe@example.com" },
			cwd: home, model: "test-model", effort: options.efforts?.[index] ?? "high",
			previous, stateKey: options.stateKeys?.[index] ?? "runner", sessions: options.retain ? sessions : undefined,
			signal: controller.signal, prompt: options.prompts[index]==="redacted"?"redacted":input?.content??options.prompts[index],images:input?.images,attachmentDir:input?.attachmentDir,
			onSession(id) { sessionIds.push(id); },
			onImageTool: options.image ? state => tools.push(state) : undefined,
			onText(delta) { deltas.push(delta); if (options.cancelOnText) controller.abort(new Error("cancelled by reader")); },
		});
		turns.push({ result, deltas, sessionIds, tools });
		previous = options.freshSecond ? undefined : options.replacePrevious ?? result.sessionId;
		if (options.closeAfterFirst) for (const host of sessions.values()) host.close();
	} catch (error) {
		turns.push({ error: error.message, deltas, sessionIds, tools });
		break;
	}finally{await input?.dispose();}
}
console.log(JSON.stringify({ turns, retained: sessions.size }));
for (const host of sessions.values()) host.close();`,
		],
		{
			cwd: path.resolve(import.meta.dir, ".."),
			env: {
				AGY_BIN: path.join(import.meta.dir, "fixtures", "antigravity-print.ts"),
				HOME: tmp.path(),
				PATH: path.dirname(process.execPath),
				PI_CODING_AGENT_DIR: tmp.join("agent"),
				PI_TEST_RUNTIME: "1",
			},
			stdin: Buffer.from(JSON.stringify(options)),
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
	if (code !== 0) throw new Error(`ACP runner exited with ${code}: ${stderr}`);
	const text = await Bun.file(tmp.join("acp-events.jsonl"))
		.text()
		.catch(() => "");
	const events: AcpEvent[] = text.trim()
		? text
				.trim()
				.split("\n")
				.map(line => JSON.parse(line))
		: [];
	const parsed = JSON.parse(stdout) as { turns: any[]; retained: number };
	return { turns: parsed.turns, retained: parsed.retained, events };
}

test("vision sends bytes in place and honors removed markers and hosts without image support", async () => {
	const { events } = await run({ prompts: ["input", "redacted"], vision: true, retain: true });
	const calls = events.filter(e => e.method === "session/prompt");
	expect(calls[0]?.params.prompt).toEqual([
		{ type: "text", text: "input\n\n" },
		{ type: "image", mimeType: "image/png", data: btoa("test-image") },
		{ type: "text", text: "\n\nend" },
	]);
	expect(calls[1]?.params.prompt).toEqual([{ type: "text", text: "redacted" }]);
	const legacy = await run({ prompts: ["input"], vision: true, noImageCapability: true });
	expect(legacy.events.find(e => e.method === "session/prompt")?.params.prompt).toEqual([
		{ type: "text", text: expect.stringContaining("image-1.png") },
	]);
});

test("discard the terminal finish echo, not repeated stream chunks or a distinct final answer", async () => {
	const response = await run({ prompts: ["echo after finish", "new after finish"], retain: true });
	expect(response.turns.map(t => t.deltas.join(""))).toEqual(["yesyes", "yesyes\n\nno"]);
});

test("persistent ACP reuses one host and applies new effort on a warm turn", async () => {
	const outcome = await run({ prompts: ["first", "second"], efforts: ["high", "low"], retain: true });
	expect(outcome.retained).toBe(1);
	expect(outcome.turns).toHaveLength(2);
	expect(outcome.events.filter(event => event.type === "spawn")).toHaveLength(1);
	expect(outcome.events.filter(event => event.method === "session/prompt")).toHaveLength(2);
	expect(outcome.events.filter(event => event.method === "session/load")).toHaveLength(0);
	const effort = outcome.events.filter(
		event => event.method === "session/set_config_option" && event.params.configId === "thought_level",
	);
	expect(effort.map(event => event.params.value)).toEqual(["high", "low"]);
});

test("ephemeral turns respawn and load history without emitting it again", async () => {
	const outcome = await run({ prompts: ["first", "second"] });
	expect(outcome.events.filter(event => event.type === "spawn")).toHaveLength(2);
	expect(outcome.events.filter(event => event.method === "session/load")).toHaveLength(1);
	expect(outcome.turns[1]?.deltas).not.toContain("HISTORY_MUST_NOT_REPEAT");
});

test("side turns retain independent hosts", async () => {
	const outcome = await run({
		prompts: ["main", "side"],
		retain: true,
		stateKeys: ["main", "side"],
		freshSecond: true,
	});
	expect(outcome.retained).toBe(2);
	expect(outcome.events.filter(event => event.type === "spawn")).toHaveLength(2);
	expect(outcome.events.filter(event => event.method === "session/new")).toHaveLength(2);
});

test("a compacted conversation replaces its host instead of reusing stale state", async () => {
	const outcome = await run({ prompts: ["first", "second"], retain: true, replacePrevious: "compacted" });
	expect(outcome.retained).toBe(1);
	expect(outcome.events.filter(event => event.type === "spawn")).toHaveLength(2);
	expect(outcome.events.filter(event => event.method === "session/load")).toHaveLength(1);
});

test("provider-state close releases the host and permits a clean replacement", async () => {
	const outcome = await run({ prompts: ["first", "second"], retain: true, closeAfterFirst: true });
	expect(outcome.retained).toBe(0);
	expect(outcome.events.filter(event => event.type === "spawn")).toHaveLength(2);
});

test("empty chat and token limits retain their distinct outcomes", async () => {
	expect((await run({ prompts: ["EMPTY_RESPONSE"] })).turns[0]?.error).toContain("empty chat response");
	const limited = await run({ prompts: ["MAX_TOKENS"] });
	expect(limited.turns[0]).toMatchObject({ result: { stopReason: "length" }, deltas: ["limited"] });
});

test("image completion needs no chat text and reports native tool states", async () => {
	const outcome = await run({ prompts: ["image"], image: true });
	expect(outcome.turns[0]).toMatchObject({ deltas: [], tools: ["started", "completed"] });
	expect(outcome.turns[0]?.result.sessionId).toBeTruthy();
});

test("native orchestration tools are accepted without enabling write or shell execution", async () => {
	expect((await run({ prompts: ["MANAGE_TASK"] })).turns[0]?.deltas).toEqual(["MANAGE_TASK_OK"]);
	expect((await run({ prompts: ["INVOKE_SUBAGENT"] })).turns[0]?.deltas).toEqual(["INVOKE_SUBAGENT_OK"]);
	expect((await run({ prompts: ["Unexpected native event"] })).turns[0]?.error).toContain(
		"did not offer an allowed native permission",
	);
});

test("unexpected native tools, quota notices, and missing session IDs fail closed", async () => {
	expect((await run({ prompts: ["Unexpected native event"] })).turns[0]?.error).toContain(
		"did not offer an allowed native permission",
	);
	expect((await run({ prompts: ["quota"] })).turns[0]?.error).toContain("429");
	expect((await run({ prompts: ["missing"], missingId: true })).turns[0]?.error).toContain("no conversation ID");
});

test("cancelling streamed text cannot produce terminal success", async () => {
	const outcome = await run({ prompts: ["first"], cancelOnText: true });
	expect(outcome.turns[0]?.error).toBe("cancelled by reader");
	expect(outcome.turns[0]?.result).toBeUndefined();
});
