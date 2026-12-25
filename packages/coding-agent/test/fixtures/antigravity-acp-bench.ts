#!/usr/bin/env bun
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
const args = Bun.argv.slice(2);
if (args.includes("--version")) {
	console.log("1.6.4");
	process.exit(0);
}
if (args[0] !== "acp") process.exit(0);
const home = os.homedir();
const delays = await Bun.file(path.join(home, "acp-bench.json")).json();
const log = path.join(home, "acp-bench-events.jsonl");
const record = (entry: object) => fs.appendFile(log, `${JSON.stringify(entry)}\n`);
await record({ type: "spawn", args });
let sessionId = "";
const config = [
	{ id: "model", type: "select", currentValue: "test-model", options: [{ value: "test-model", name: "test" }] },
	{
		id: "thought_level",
		type: "select",
		currentValue: "high",
		options: [
			{ value: "low", name: "low" },
			{ value: "high", name: "high" },
		],
	},
];
const modes = { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] };
let buffer = "";
const send = (message: any) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
for await (const chunk of Bun.stdin.stream()) {
	buffer += new TextDecoder().decode(chunk);
	let at: number;
	while ((at = buffer.indexOf("\n")) >= 0) {
		const line = buffer.slice(0, at).trim();
		buffer = buffer.slice(at + 1);
		if (!line) continue;
		const message = JSON.parse(line);
		const params = message.params ?? {};
		if (message.method === "initialize") {
			send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: {} } });
			continue;
		}
		if (message.method === "session/new" || message.method === "session/load") {
			await Bun.sleep(delays.startup);
			sessionId = message.method === "session/load" ? params.sessionId : crypto.randomUUID();
			await record({ type: message.method });
			send({ id: message.id, result: { sessionId, configOptions: config, modes } });
			continue;
		}
		if (message.method === "session/set_config_option") {
			config.find(option => option.id === params.configId)!.currentValue = params.value;
			send({ id: message.id, result: { configOptions: config } });
			continue;
		}
		if (message.method === "session/set_mode") {
			send({ id: message.id, result: {} });
			continue;
		}
		if (message.method === "session/prompt") {
			await Bun.sleep(delays.prompt);
			await record({ type: "prompt" });
			send({
				method: "session/update",
				params: {
					sessionId,
					update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "BENCH_OK" } },
				},
			});
			send({
				id: message.id,
				result: { stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
			});
		}
	}
}
