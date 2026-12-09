import * as fs from "node:fs";
import * as path from "node:path";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import { Settings } from "../src/config/settings";
import { ModelRegistry } from "../src/config/model-registry";
import { AgentSession } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";
import { makeAssistantMessage } from "../test/session-manager/helpers";

// Each invocation uses a new process and an isolated on-disk directory.
// bun packages/coding-agent/bench/cold-history-memory.bench.ts <create|load|rewrite|ui|ui-mixed> <directory> <MiB> <leaf KiB>
const [phase, directory, sizeArg, leafArg = "2"] = process.argv.slice(2);
if (!directory || !["create", "load", "rewrite", "ui", "ui-mixed"].includes(phase))
	throw new Error("Expected phase, directory, MiB, leaf KiB");
const withUi = phase.startsWith("ui");
const mixed = phase === "ui-mixed";
const mib = Number(sizeArg);
const leafBytes = Number(leafArg) * 1024;
const count = Math.ceil((mib * 1024 * 1024) / leafBytes);
const manifest = path.join(directory, `history-${mib}-${leafArg}.path`);
fs.mkdirSync(directory, { recursive: true });
const started = performance.now();
function memory(label: string) {
	const before = process.memoryUsage();
	// Measurement only: quantify retained objects after the same explicit collection
	// in both variants. Production paging never invokes the collector.
	Bun.gc(true);
	const after = process.memoryUsage();
	const rollup = process.platform === "linux" ? fs.readFileSync("/proc/self/smaps_rollup", "utf8") : "";
	const pssKiB = Number(/^Pss:\s+(\d+)/m.exec(rollup)?.[1] ?? 0);
	console.log(
		JSON.stringify({ label, mib, leafBytes, count, elapsedMs: performance.now() - started, before, after, pssKiB }),
	);
}
function content(index: number): string {
	// Flatten each unique payload, so ropes/interned repetitions cannot conceal retention.
	const prefix = `message ${index}: `;
	return Buffer.from(
		(prefix + "ordinary history text ".repeat(Math.ceil(leafBytes / 22))).slice(0, leafBytes),
	).toString();
}
await Settings.init({ inMemory: true, cwd: directory });
const settings = Settings.isolated();
const auth = await AuthStorage.create(path.join(directory, "auth.db"));
const registry = new ModelRegistry(auth, path.join(directory, "models.yml"));
const model = registry.find("anthropic", "claude-sonnet-4-5");
if (!model) throw new Error("Missing fixture model");
const manager =
	phase === "create" || withUi
		? SessionManager.create(directory, directory)
		: await SessionManager.open((await Bun.file(manifest).text()).trim(), directory);
const agent = new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } });
const session = new AgentSession({ agent, sessionManager: manager, settings, modelRegistry: registry });
let redraw: (() => Promise<void>) | undefined;
let closeUi: (() => Promise<void>) | undefined;
if (withUi) {
	const [{ InteractiveMode }, { createModeTerminal }, { initTheme }] = await Promise.all([
		import("../src/modes/interactive-mode"),
		import("../test/helpers/mode-terminal"),
		import("../src/ui/theme/service"),
	]);
	initTheme();
	const terminal = createModeTerminal({ columns: 120, rows: 32 });
	await terminal.start();
	const mode = new InteractiveMode(session, "test", () => {}, undefined, undefined, undefined, terminal.frame);
	redraw = async () => {
		mode.rebuildChatFromMessages();
		await terminal.settle();
		// Test transport capture is not an application retention path. Kitty itself
		// has the harness's fixed 2000-row scrollback, exactly as in mode tests.
		terminal.memory.output.length = 0;
	};
	closeUi = async () => {
		mode.stop();
		await mode.shell.stop();
		terminal.dispose();
	};
}
memory("initial");
if (phase === "create" || withUi) {
	manager.appendModelChange("anthropic/claude-sonnet-4-5");
	manager.appendThinkingLevelChange("high");
	let kept = "";
	const perPage = mixed
		? Math.max(3, Math.floor((1024 * 1024) / leafBytes / 3) * 3)
		: Math.max(1, Math.floor((1024 * 1024) / leafBytes));
	for (let i = 0; i < count; i++) {
		let message: AgentMessage = { role: "user", content: content(i), timestamp: i };
		if (mixed && i % 3 === 1) {
			message = {
				...makeAssistantMessage(),
				content: [
					{ type: "text", text: content(i) },
					{ type: "toolCall", id: `read-${i}`, name: "read", arguments: { path: `file-${i}.txt` } },
				],
			};
		} else if (mixed && i % 3 === 2) {
			message = {
				role: "toolResult",
				toolCallId: `read-${i - 1}`,
				toolName: "read",
				content: [{ type: "text", text: content(i) }],
				isError: false,
				timestamp: i,
			};
		}
		agent.appendMessage(message);
		kept = manager.appendMessage(message);
		if (withUi && ((i + 1) % perPage === 0 || i === count - 1)) {
			if (mixed) kept = manager.appendMessage({ role: "user", content: "active tail", timestamp: count });
			const reply = makeAssistantMessage();
			agent.appendMessage(reply);
			manager.appendMessage(reply);
			await redraw?.();
			if (i === count - 1) memory("appended-rendered");
			manager.appendCompaction("small summary", undefined, kept, 1000);
			agent.replaceMessages(session.buildDisplaySessionContext().messages);
			await redraw?.();
		}
	}
	if (phase === "create") {
		kept = manager.appendMessage({ role: "user", content: "active tail", timestamp: count });
		manager.appendMessage(makeAssistantMessage());
		manager.appendCompaction("small summary", undefined, kept, 1000);
	}
	await manager.flush();
	await Bun.write(manifest, manager.getSessionFile()!);
}
agent.replaceMessages(session.buildDisplaySessionContext().messages);
memory("compacted");
if (agent.state.messages.length !== 3) throw new Error(`Bad active context: ${agent.state.messages.length}`);
if (manager.buildSessionContext().thinkingLevel !== "high") throw new Error("Changed reasoning setting");
if (manager.buildSessionContext().models.default !== "anthropic/claude-sonnet-4-5") throw new Error("Changed model");
for (let i = 0; i < 10; i++) session.getSessionStats();
memory("statistics");
if (phase === "rewrite") {
	await manager.rewriteEntries();
	memory("rewritten");
}
let visited = 0;
for (const entry of manager.getEntries()) {
	if (entry.type !== "message" || !("content" in entry.message)) continue;
	const payload = entry.message.content;
	let text: string | undefined;
	if (typeof payload === "string") {
		text = payload;
	} else if (Array.isArray(payload)) {
		for (const block of payload) {
			if (block.type === "text" && "text" in block && typeof block.text === "string") {
				text = block.text;
				break;
			}
		}
	}
	if (text?.startsWith("message ")) {
		if (text !== content(visited)) throw new Error(`Corrupt payload ${visited}`);
		visited++;
	}
}
if (visited !== count) throw new Error(`Incomplete history: ${visited}/${count}`);
await redraw?.();
memory("read-all-redrawn");
if (process.env.OMP_MEMORY_HEAP_SNAPSHOT) {
	await Bun.write(process.env.OMP_MEMORY_HEAP_SNAPSHOT, JSON.stringify(Bun.generateHeapSnapshot()));
}
console.log(
	JSON.stringify({
		entries: manager.getEntries().length,
		activeMessages: agent.state.messages.length,
		verifiedPayloads: visited,
	}),
);
await closeUi?.();
await session.dispose();
auth.close();
