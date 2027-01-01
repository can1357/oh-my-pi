import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { runRpcMode } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	COST_GATE_NOTICE_SOURCE,
	type CostCapRefusal,
	CostCapError,
	type CostGateApi,
} from "@oh-my-pi/pi-coding-agent/session/cost-gate";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";

// Real RPC mode, AgentSession, and input hook with a scripted model:
// - The last user message containing "long turn" holds the provider open until abort; other calls reply at once.
// - "hold-input:" holds the input hook, then returns the input unchanged.
// - "hold-setup:" holds just the next getApiKey call, after admission in turn setup.
// Both holds notify the RPC client when reached, and a later agent_start releases them.
// - "cap-after-run:" runs a side turn from the hook, then arms a cost refusal for this prompt.
// - With "hold-first-setup", the first getApiKey waits until "cap-next:" is refused.
const cwd = process.cwd();
const holdFirstSetup = Bun.argv.includes("hold-first-setup");
const persistHistory = Bun.argv.includes("persist-history");
const skillPath = path.join(cwd, "SKILL.md");
await Bun.write(skillPath, "---\nname: reviewer\ndescription: Review code\n---\n\nReview the supplied code.\n");
const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
authStorage.keys.setRuntime("anthropic", "test-key");
const modelRegistry = new ModelRegistry(authStorage, path.join(cwd, "models.yml"));
const sessionManager = persistHistory
	? SessionManager.create(cwd, path.join(cwd, "sessions"))
	: SessionManager.inMemory(cwd);
const runtime = new ExtensionRuntime();

let nextStart = Promise.withResolvers<void>();
let nextEnd = Promise.withResolvers<void>();
const quietRelease = Promise.withResolvers<void>();
const refusal: CostCapRefusal = { spent: 2, cap: 1, message: "Cost cap reached" };
let costCapRefusal: CostCapRefusal | undefined;
const costGate: CostGateApi = {
	capped: true,
	spent: 0,
	onCapChange: () => () => {},
	check() {
		const refusal = costCapRefusal;
		costCapRefusal = undefined;
		return refusal;
	},
	admit() {
		if (costCapRefusal) throw new CostCapError(costCapRefusal);
	},
	record() {},
	meter: stream => stream,
};
let notifySetupHeld: (() => void) | undefined;
const getApiKey = modelRegistry.getApiKey.bind(modelRegistry);
modelRegistry.getApiKey = async (...args) => {
	if (notifySetupHeld) {
		const notify = notifySetupHeld;
		notifySetupHeld = undefined;
		const release = nextStart.promise;
		notify();
		await release;
	}
	return getApiKey(...args);
};
const extension = await loadExtensionFromFactory(
	pi => {
		pi.registerCommand("release-quiet", {
			description: "Release the held model response",
			handler: async args => {
				if (args === "aside") await session.sendUserMessage("quiet: empty aside", { deliverAs: "aside" });
				quietRelease.resolve();
			},
		});
		pi.on("input", async (event, ctx) => {
			if (event.text.startsWith("hold-input:")) {
				const release = nextStart.promise;
				ctx.ui.notify("input held");
				await release;
			} else if (event.text.startsWith("hold-setup:")) {
				notifySetupHeld = () => ctx.ui.notify("setup held");
			} else if (event.text.startsWith("cap-after-run:")) {
				const ended = nextEnd.promise;
				pi.sendUserMessage("side run");
				await ended;
				costCapRefusal = refusal;
			} else if (event.text.startsWith("cap-next:")) {
				costCapRefusal = refusal;
			}
			return undefined;
		});
	},
	cwd,
	new EventBus(),
	runtime,
	"prompt-drop",
);
const extensionRunner = new ExtensionRunner([extension], runtime, cwd, sessionManager, modelRegistry);
const held: MockResponse = { content: ["Held"], delayMs: 600_000 };
const reply: MockResponse = { content: ["Done"] };
const checkTool: AgentTool = {
	name: "check",
	label: "Check",
	description: "Check for changes",
	parameters: type({}),
	async execute() {
		return { content: [{ type: "text", text: "No changes" }], details: {} };
	},
};
const quietAttempts = new Set<string>();
const mock = createMockModel({
	handler: async context => {
		// The saved-history test runs a single skill prompt and needs a silent provider stop.
		if (persistHistory) return { content: [] };
		const content = context.messages.findLast(message => message.role === "user")?.content;
		const text =
			typeof content === "string" ? content : content?.map(part => (part.type === "text" ? part.text : "")).join("");
		if (text === "quiet: tool" && !context.messages.some(message => message.role === "toolResult")) {
			return { content: [{ type: "toolCall", name: "check", arguments: {} }] };
		}
		if (text === "quiet: held") {
			await quietRelease.promise;
			return reply;
		}
		if (text === "quiet: error") return { stopReason: "error", errorMessage: "Mock provider failed" };
		if (text?.startsWith("quiet: ") && !quietAttempts.has(text)) {
			quietAttempts.add(text);
			return text.includes("thinking")
				? { content: [{ type: "thinking", thinking: "Checking", thinkingSignature: "mock-signature" }] }
				: { content: [] };
		}
		return text?.includes("long turn") ? held : reply;
	},
});
const agent = new Agent({
	getApiKey: () => "test-key",
	initialState: {
		model: getBundledModel("anthropic", "claude-sonnet-4-5")!,
		systemPrompt: ["Test"],
		tools: [checkTool],
	},
	streamFn: mock.stream,
});
const session = new AgentSession({
	agent,
	sessionManager,
	settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }),
	modelRegistry,
	extensionRunner,
	costGate,
	skills: [{ name: "reviewer", description: "Review code", source: "project", filePath: skillPath, baseDir: cwd }],
	skillsSettings: { enableSkillCommands: true },
});
if (holdFirstSetup) notifySetupHeld = () => session.emitNotice("info", "setup held");
session.subscribe(event => {
	if (event.type === "agent_start") {
		const release = nextStart;
		nextStart = Promise.withResolvers<void>();
		release.resolve();
	} else if (event.type === "agent_end") {
		const release = nextEnd;
		nextEnd = Promise.withResolvers<void>();
		release.resolve();
	} else if (holdFirstSetup && event.type === "notice" && event.source === COST_GATE_NOTICE_SOURCE) {
		nextStart.resolve();
	}
});
await runRpcMode(session);
