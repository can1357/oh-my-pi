import * as fs from "node:fs";
import * as path from "node:path";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runRpcMode } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

// Real SDK session and RPC dispatch; only the model and `runEphemeralTurn` are scripted.
const cwd = process.cwd();
const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
authStorage.keys.setRuntime("anthropic", "test-key");
const modelRegistry = new ModelRegistry(authStorage, path.join(cwd, "models.yml"));
const settings = await Settings.init({ inMemory: true, cwd });
const { session } = await createAgentSession({
	cwd,
	agentDir: cwd,
	sessionManager: SessionManager.create(cwd, path.join(cwd, "sessions")),
	authStorage,
	modelRegistry,
	settings,
	model: getBundledModel("anthropic", "claude-sonnet-4-5"),
	disableExtensionDiscovery: true,
	skills: [],
	contextFiles: [],
	workspaceTree: { rootPath: cwd, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
	promptTemplates: [],
	slashCommands: [],
	enableMCP: false,
	enableLsp: false,
});
session.agent.streamFn = createMockModel({
	handler: () => ({ content: ["Main answer."] }),
}).stream;
const callsFile = path.join(cwd, "ephemeral-calls.jsonl");
const startedFile = path.join(cwd, "prediction-started");
const abortedFile = path.join(cwd, "prediction-aborted");
session.runEphemeralTurn = async args => {
	fs.appendFileSync(
		callsFile,
		`${JSON.stringify({
			promptText: args.promptText,
			minimizeEffort: args.minimizeEffort,
			hasTools: Object.hasOwn(args, "tools"),
			tools: args.tools,
			purpose: args.purpose,
		})}\n`,
	);
	const transcript = JSON.stringify(session.messages);
	const reply = (text: string) => ({
		replyText: text,
		assistantMessage: {
			role: "assistant" as const,
			content: [{ type: "text" as const, text }],
			api: "anthropic-messages" as const,
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop" as const,
			timestamp: Date.now(),
		},
		messages: [],
	});
	if (transcript.includes("trigger-slow") && !fs.existsSync(startedFile)) {
		fs.writeFileSync(startedFile, "");
		const { promise, reject } = Promise.withResolvers<never>();
		args.signal?.addEventListener(
			"abort",
			() => {
				fs.writeFileSync(abortedFile, "");
				reject(new Error("aborted"));
			},
			{ once: true },
		);
		return promise;
	}
	if (transcript.includes("trigger-slow")) return reply("Second winner");
	if (transcript.includes("trigger-skip")) return reply("NO_PREDICTION");
	if (transcript.includes("trigger-multi")) return reply("First guess\nSecond guess\nFirst guess\nThird guess");
	return reply("Run the test suite");
};
await runRpcMode(session);
