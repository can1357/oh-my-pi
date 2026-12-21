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

// Real SDK session and RPC dispatch with a persisted session; only the model is scripted.
// A main prompt containing "slow main" streams until aborted. The side channel is scripted at
// `runEphemeralTurn` (the provider stream is covered by AgentSession tests): a question
// containing "slow" streams one chunk, then waits for its abort signal, where it writes
// `btw-aborted` and emits a late chunk that must never reach the host; "fail" rejects;
// a prompt carrying the `<inject>` instruction (checked first: its example mentions a failing
// build) answers with a steering block; anything else streams two chunks naming the number of
// replayed context messages.
const cwd = process.cwd();
const authStorage = await AuthStorage.create(":memory:");
authStorage.keys.setRuntime("anthropic", "test-key");
const modelRegistry = new ModelRegistry(authStorage, path.join(cwd, "models.yml"), { cacheDbPath: ":memory:" });
const settings = await Settings.init({
	inMemory: true,
	cwd,
	overrides:
		process.env.BTW_INJECT_SETTING !== undefined ? { "btw.inject": process.env.BTW_INJECT_SETTING === "1" } : {},
});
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
	handler: context => ({
		content: ["Main answer."],
		// The delay only bounds a leaked process.
		delayMs: JSON.stringify(context.messages.at(-1)).includes("slow main") ? 600_000 : 0,
	}),
}).stream;
session.runEphemeralTurn = async args => {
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
	const question = args.promptText.split("Question:\n").at(-1) ?? args.promptText;
	if (question.includes("fail")) throw new Error("provider exploded");
	if (question.includes("slow")) {
		args.onTextDelta?.("Thinking");
		const { promise, reject } = Promise.withResolvers<never>();
		args.signal?.addEventListener(
			"abort",
			() => {
				fs.writeFileSync(path.join(cwd, "btw-aborted"), "");
				args.onTextDelta?.("late");
				reject(new Error("aborted"));
			},
			{ once: true },
		);
		return promise;
	}
	if (args.promptText.includes("</inject>") && question.includes("tell it")) {
		const text = "Draft below.\n<inject>\tFix the build first.  </inject>";
		args.onTextDelta?.(text);
		return reply(text);
	}
	const text = `Answer with ${args.history?.length ?? 0} context messages.`;
	args.onTextDelta?.(text.slice(0, 7));
	args.onTextDelta?.(text.slice(7));
	return reply(text);
};
await runRpcMode(session);
