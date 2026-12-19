import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionCommandContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { runRpcMode } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";

// Real RPC mode and a file-backed AgentSession (so `/session delete` has a file to drop) with a
// scripted model and an extension. Each hold below notifies the client and waits for a release;
// `abort_branch_summary`, which overtakes the serialized commands, releases the oldest open hold.
// - Every `session_before_switch` holds ("change held"): it runs inside the change's session transition,
//   before a live run is detached. With SESSION_CHANGE_HOLD=switch, every `session_switch` holds instead:
//   it runs at the end of the transition, after the live run was detached and aborted.
// - `/new-session-now` starts a new session while the command runs, inside its prompt's admitted submission.
// - `/keep-context` keeps its command context and returns. The next `abort_branch_summary` that finds no
//   hold open starts `newSession({ setup })` from that kept context; `setup` runs after the transition has
//   ended and holds for 8 macrotasks.
// - `/wait-gate` holds while its command runs ("command held"), then returns without starting a turn.
// - A model call whose last user message contains "long turn" stays open until aborted; others reply at once.
// SESSION_CHANGE_PROVIDER_SESSION_ID=<id> pins AgentSession's providerSessionId.
const cwd = process.cwd();
const authStorage = await AuthStorage.create(":memory:");
authStorage.keys.setRuntime("anthropic", "test-key");
const modelRegistry = new ModelRegistry(authStorage, path.join(cwd, "models.yml"), { cacheDbPath: ":memory:" });
const sessionManager = SessionManager.create(cwd, cwd);
const runtime = new ExtensionRuntime();

function nextMacrotask(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	return promise;
}

const openHolds: PromiseWithResolvers<void>[] = [];
async function holdUntilReleased(notice: string): Promise<void> {
	const gate = Promise.withResolvers<void>();
	openHolds.push(gate);
	session.emitNotice("info", notice);
	await gate.promise;
}

let keptContext: ExtensionCommandContext | undefined;
const extension = await loadExtensionFromFactory(
	pi => {
		if (Bun.env.SESSION_CHANGE_HOLD === "switch") {
			pi.on("session_switch", () => holdUntilReleased("change held"));
		} else {
			pi.on("session_before_switch", async () => {
				await holdUntilReleased("change held");
				return undefined;
			});
		}
		pi.registerCommand("new-session-now", {
			handler: async (_args, ctx) => {
				await ctx.newSession();
			},
		});
		pi.registerCommand("keep-context", {
			handler: async (_args, ctx) => {
				keptContext = ctx;
			},
		});
		pi.registerCommand("wait-gate", {
			handler: () => holdUntilReleased("command held"),
		});
	},
	cwd,
	new EventBus(),
	runtime,
	"session-change",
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
const providerSessionId = Bun.env.SESSION_CHANGE_PROVIDER_SESSION_ID || undefined;
const session = new AgentSession({
	agent,
	sessionManager,
	settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }),
	modelRegistry,
	extensionRunner,
	...(providerSessionId ? { providerSessionId } : {}),
});
/** The kept context's `setup` step: it runs after AgentSession's transition has ended. */
async function setupAfterTransition(): Promise<void> {
	for (let hop = 0; hop < 8; hop++) await nextMacrotask();
}
const originalAbortBranchSummary = session.abortBranchSummary.bind(session);
session.abortBranchSummary = () => {
	const gate = openHolds.shift();
	if (gate) {
		gate.resolve();
	} else if (keptContext) {
		const kept = keptContext;
		keptContext = undefined;
		void kept.newSession({ setup: setupAfterTransition }).catch(error => session.emitNotice("error", String(error)));
	}
	originalAbortBranchSummary();
};
await runRpcMode(session);
