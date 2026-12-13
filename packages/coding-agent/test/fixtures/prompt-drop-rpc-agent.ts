import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { registerProvider } from "@oh-my-pi/pi-coding-agent/capability";
import { type SlashCommand, slashCommandCapability } from "@oh-my-pi/pi-coding-agent/capability/slash-command";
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
const holdFirstSetup = Bun.argv[2] === "hold-first-setup";
const collabRelayUrl = Bun.env.OMP_TEST_COLLAB_RELAY;
const skillPath = path.join(cwd, "SKILL.md");
await Bun.write(skillPath, "---\nname: reviewer\ndescription: Review code\n---\n\nReview the supplied code.\n");
const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
authStorage.keys.setRuntime("anthropic", "test-key");
const modelRegistry = new ModelRegistry(authStorage, path.join(cwd, "models.yml"));
const sessionManager = SessionManager.inMemory(cwd);
const runtime = new ExtensionRuntime();

let nextStart = Promise.withResolvers<void>();
let nextEnd = Promise.withResolvers<void>();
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
		if (Bun.argv.includes("hold-command-discovery")) {
			pi.on("session_start", (_event, ctx) => {
				let first = true;
				registerProvider<SlashCommand>(slashCommandCapability.id, {
					id: "startup-test",
					displayName: "Startup test",
					description: "Hold the first slash-command discovery",
					priority: 1,
					async load() {
						if (first) {
							first = false;
							await ctx.ui.confirm("Release command discovery", "Continue RPC startup");
						}
						return { items: [] };
					},
				});
			});
		}
		if (Bun.argv.includes("shutdown-on-turn-end")) {
			pi.on("agent_end", (_event, ctx) => ctx.shutdown());
		}
		pi.on("input", async (event, ctx) => {
			const holdUntilEnd = event.text.startsWith("hold-input-until-end:");
			if (holdUntilEnd || event.text.startsWith("hold-input:")) {
				const release = holdUntilEnd ? nextEnd.promise : nextStart.promise;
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
const mock = createMockModel({
	handler: context => {
		const content = context.messages.findLast(message => message.role === "user")?.content;
		const text =
			typeof content === "string" ? content : content?.map(part => (part.type === "text" ? part.text : "")).join("");
		return text?.includes("long turn") ? held : reply;
	},
});
const agent = new Agent({
	getApiKey: () => "test-key",
	initialState: { model: getBundledModel("anthropic", "claude-sonnet-4-5")!, systemPrompt: ["Test"], tools: [] },
	streamFn: mock.stream,
});
const session = new AgentSession({
	agent,
	sessionManager,
	settings: Settings.isolated({
		"compaction.enabled": false,
		"retry.enabled": false,
		...(collabRelayUrl ? { "collab.relayUrl": collabRelayUrl, "collab.rpcAutoStart": "control" } : {}),
	}),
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
