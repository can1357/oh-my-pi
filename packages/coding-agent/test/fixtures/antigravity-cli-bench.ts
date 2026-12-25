#!/usr/bin/env bun
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
const args = Bun.argv.slice(2);
if (args[0] === "models" || args[0] === "usage") process.exit(0);
const home = os.homedir();
const delays = await Bun.file(path.join(home, "acp-bench.json")).json();
await fs.appendFile(path.join(home, "acp-legacy-events.jsonl"), `${JSON.stringify({ type: "spawn", args })}\n`);
await Bun.sleep(delays.startup);
await Bun.stdin.text();
const conversation = args.includes("--conversation") ? args[args.indexOf("--conversation") + 1] : crypto.randomUUID();
console.log(JSON.stringify({ event: "init", conversation_id: conversation }));
await Bun.sleep(delays.prompt);
await fs.appendFile(path.join(home, "acp-legacy-events.jsonl"), `${JSON.stringify({ type: "prompt" })}\n`);
console.log(
	JSON.stringify({
		event: "step_update",
		step_update: { step_type: "agent_response", state: "DONE", text_delta: "BENCH_OK" },
	}),
);
console.log(
	JSON.stringify({
		event: "result",
		result: {
			status: "SUCCESS",
			conversation_id: conversation,
			response: "BENCH_OK",
			stop_reason: "end_turn",
			usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
		},
	}),
);
