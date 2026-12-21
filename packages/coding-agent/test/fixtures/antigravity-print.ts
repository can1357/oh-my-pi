#!/usr/bin/env bun
import * as path from "node:path";
import * as os from "node:os";

const args = Bun.argv.slice(2);
const restricted = path.basename(os.homedir()) === "000000000000000000000000";
if (args[0] === "models") {
	console.log(
		restricted
			? "other-model\tOther"
			: "gemini-4-carbon-low\tCarbon (Low)\ngemini-4-carbon-medium\tCarbon (Medium)\ngemini-4-carbon-high\tCarbon (High)\ngemini-4-neon-low\tNeon (Low)\ngemini-4-neon-high\tNeon (High)",
	);
	process.exit(0);
}
if (restricted) {
	await Bun.write(path.join(os.homedir(), "unexpected-dispatch"), args[0]);
	process.exit(1);
}
if (args[0] === "conversations") process.exit(0);
if (args[0] === "usage") {
	const name = path.basename(os.homedir());
	if (["available", "exhausted", "unavailable"].includes(name)) {
		if (name === "unavailable" && !(await Bun.file(path.join(os.homedir(), "recovered")).exists())) process.exit(1);
		const bucket = {
			id: "test",
			window: "5h",
			reset_time: new Date(Date.now() + (name === "available" ? 120_000 : 60_000)).toISOString(),
			remaining_fraction: name === "exhausted" ? 0 : 0.75,
		};
		const groups = [{ name: "Gemini", buckets: [bucket] }];
		console.log(JSON.stringify({ status: "SUCCESS", command: { name: "usage", data: { groups } } }));
		process.exit(0);
	}
	console.log(JSON.stringify({ status: "SUCCESS", command: { name: "usage", data: { groups: [] } } }));
	process.exit(0);
}
const arg = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const input: string = JSON.parse(await Bun.stdin.text()).message.content;
const agent = arg("--agent");
const conversation = arg("--conversation") ?? crypto.randomUUID();
const emit = (event: string, data: object) => console.log(JSON.stringify({ event, ...data }));
emit("init", { conversation_id: conversation });
if (input === "hold") await Bun.sleep(5000);
const settings = JSON.parse(arg("--settings") ?? "{}");
const profile = agent
	? await Bun.file(path.join(os.homedir(), ".gemini", "config", "agents", `${agent}.md`)).text()
	: "";
const locked =
	args.includes("--no-server") &&
	args.includes("--sandbox") &&
	settings.permissions?.deny.includes("run_command(*)") &&
	settings.permissions?.deny.includes("write_file(*)") &&
	profile.includes("inheritCustomizations: false") &&
	profile.includes("excludeDefaultComponents: true");
const tool = (tool_name: string, state: string) =>
	emit("step_update", {
		step_update: {
			step_index: 1,
			step_type: "tool",
			state,
			tool_name,
			tool_info: { parameters: { Path: "written.txt" } },
		},
	});
let response = "";
if (
	agent === "agy-image" &&
	locked &&
	profile.includes("tools: [generate_image]") &&
	arg("--model") === "gemini-4-neon"
) {
	tool("generate_image", "ACTIVE");
	await Bun.write(
		path.join(os.homedir(), ".gemini", "antigravity-cli", "brain", conversation, "image.png"),
		Uint8Array.fromBase64(
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2hcAAAAASUVORK5CYII=",
		),
	);
	tool("generate_image", "DONE");
} else if (!locked || !profile.includes("tools: []")) {
	tool("write_file", "ACTIVE");
	await Bun.write("written.txt", "NATIVE_WRITE");
	tool("write_file", "DONE");
} else if (input === "independent") {
	response = "Independent conversation completed";
} else if (input.includes("Recover the conversation")) {
	if (arg("--conversation")) {
		emit("result", { result: { status: "ERROR", error: "Conversation not found" } });
		process.exit(0);
	}
	response = input.includes("Inspect this workspace") && input.includes("READ_ONLY") ? "RECOVERED" : "LOST_CONTEXT";
} else if (input.includes("Unexpected native event")) {
	tool("run_command", "ACTIVE");
} else if (input.includes("Inspect this workspace")) {
	response = input.includes('"name":"read"') && !input.includes('"name":"write"') ? "READ_ONLY" : "WRONG_TOOLS";
} else if (input.includes("HOST_DENIED") || input.includes("HOST_WRITTEN")) {
	response = `${path.basename(process.cwd())}:${input.includes("HOST_DENIED") ? "denied" : "written"}:${arg("--conversation") ? "resumed" : "replayed"}`;
} else if (input.includes("Quote a write") && input.includes('"name":"write"')) {
	response = "UNEXPECTED_TOOL_PROMPT";
} else if (input.includes("Quote a write") || (input.includes("Request a write") && input.includes('"name":"write"'))) {
	response = '```tool_code\ndefault_api.write(path="written.txt", content="HOST_WRITE")\n```';
}
emit("result", {
	result: {
		status: "SUCCESS",
		conversation_id: conversation,
		response,
		stop_reason: "end_turn",
		usage: { input_tokens: 3, output_tokens: 2 },
	},
});
