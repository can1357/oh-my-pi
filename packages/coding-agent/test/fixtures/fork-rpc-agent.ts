import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { cfgAdvisorEnabled } from "@oh-my-pi/pi-coding-agent/advisor/settings";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { cfgOffline } from "@oh-my-pi/pi-coding-agent/config/auxiliary-model-policy";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { EvalPreludeDefinition } from "@oh-my-pi/pi-coding-agent/eval/preludes";
import { runRpcMode } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	cfgCompactionAsyncEnabled,
	cfgCompactionMethodOrder,
	cfgCompactionThresholdTokens,
	cfgExtendedContext,
} from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { cfgSttEnabled } from "@oh-my-pi/pi-coding-agent/stt/settings";
import { cfgComputerEnabled } from "@oh-my-pi/pi-coding-agent/tools/settings";

// Real RPC dispatch over a session persisted under the test's temp root; only model replies are scripted.
// The root arrives as argv so storage can never land in an inherited cwd such as the repo checkout.
const root = process.argv[2];
if (!root || root.startsWith("-")) throw new Error("fork-rpc-agent: expected the temp root as the first argument");
// Modes that settings turn on by default arrive as a comma-separated list in the second argument.
const defaultOn = new Set((process.argv[3] ?? "").split(",").filter(Boolean));
process.chdir(root);
const cwd = process.cwd();
const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
authStorage.keys.setRuntime("anthropic", "test-key");
const modelRegistry = new ModelRegistry(authStorage, path.join(cwd, "models.yml"));
const askHtml =
	'<form><p>Where?</p><label><input type="radio" name="target" value="staging" checked> staging</label><label><input type="radio" name="target" value="prod"> prod</label></form>';
const mock = createMockModel({
	// A prompt mentioning "slow" announces with a notice that its model call is in flight, then
	// streams until the test aborts it.
	// "seed-ask" calls `ask` (not registered here, so it records an error result) with a form
	// the UI could reopen; "seed-bad-ask" calls it with arguments carrying no form.
	handler: context => {
		const last = JSON.stringify(context.messages.at(-1)?.content);
		if (last.includes("seed-ask") || last.includes("seed-bad-ask")) {
			const args = last.includes("seed-ask") ? { html: askHtml } : {};
			return { content: [{ type: "toolCall", id: "ask-1", name: "ask", arguments: args }] };
		}
		if (!last.includes("slow")) return { content: ["Done"] };
		session.emitNotice("info", "slow turn streaming", "fork-rpc-agent");
		// The delay only bounds a leaked process; the test aborts the turn.
		return { content: ["Done"], delayMs: 600_000 };
	},
});
// The first goal continuation waits here until a branch summary starts, so it is decided but not yet started.
const summaryStarted = Promise.withResolvers<void>();
// Settles once a user bash command is running (the runner registers it synchronously).
const bashStarted = Promise.withResolvers<void>();
// Branch summaries: one whose instructions say "hang-summary" announces itself with a notice and runs
// until aborted; "bash-summary" announces itself and answers once a user bash command is running;
// any other releases the held continuation and answers once that continuation has been decided.
const side = createMockModel({
	handler: async context => {
		summaryStarted.resolve();
		const prompt = JSON.stringify(context.messages);
		if (prompt.includes("hang-summary") || prompt.includes("bash-summary")) {
			session.emitNotice("info", "summary started", "fork-rpc-agent");
		}
		if (prompt.includes("hang-summary")) return { content: ["unreachable"], delayMs: 600_000 };
		if (prompt.includes("bash-summary")) await bashStarted.promise;
		// The released continuation decides within microtasks; one macrotask turn runs them all.
		else if (heldGoalIdle) {
			const turn = Promise.withResolvers<void>();
			setImmediate(turn.resolve);
			await turn.promise;
		}
		return { content: ["Branch summary"] };
	},
});
const sessionModel = getBundledModel("anthropic", "claude-sonnet-4-5")!;
const agent = new Agent({
	getApiKey: () => "test-key",
	initialState: {
		model: defaultOn.has("text-only") ? { ...sessionModel, input: ["text"] } : sessionModel,
		systemPrompt: ["Test"],
		tools: [],
	},
	streamFn: mock.stream,
});
// Config values, not overrides, so the slash commands can turn them off again.
const settings = Settings.isolated({
	...(defaultOn.has("compaction") ? {} : { "compaction.enabled": false }),
	"goal.continuationModes": ["rpc"],
});
if (defaultOn.has("extended-context")) cfgExtendedContext.set(settings, true);
// `compaction` compacts at half of the session model's 200K window, with a summary it can prepare in the background.
if (defaultOn.has("compaction")) {
	cfgCompactionThresholdTokens.set(settings, 100_000);
	cfgCompactionMethodOrder.set(settings, ["soft"]);
}
if (defaultOn.has("compaction-sync")) cfgCompactionAsyncEnabled.set(settings, false);
if (defaultOn.has("compaction-no-method")) cfgCompactionMethodOrder.set(settings, []);
// The session model of `text-only` cannot read the images this method archives history into.
if (defaultOn.has("compaction-images")) cfgCompactionMethodOrder.set(settings, ["snapcompact"]);
if (defaultOn.has("computer")) cfgComputerEnabled.set(settings, true);
if (defaultOn.has("stt")) cfgSttEnabled.set(settings, true);
if (defaultOn.has("offline")) cfgOffline.set(settings, true);
// `stt-session-model` adds a speech-to-text model from the session's own provider and makes it the dictation role.
if (defaultOn.has("stt-session-model")) {
	const sttModel = {
		...getBundledModel("anthropic", "claude-sonnet-4-5")!,
		id: "test-dictation",
		api: "openai-transcriptions" as const,
		kind: "stt" as const,
	};
	const getAvailable = modelRegistry.getAvailable.bind(modelRegistry);
	modelRegistry.getAvailable = (...args) => [...getAvailable(...args), sttModel];
	settings.setModelRole("dictation", "anthropic/test-dictation");
}
// Like a session with eval, the computer prelude loads while `computer.enabled` is on.
const computerPrelude: EvalPreludeDefinition = {
	name: "computer",
	documentation: "",
	javascript: "",
	python: "",
	exports: [],
};
// `advisor-no-model` names a model the registry lacks, so the advisor stays on without a runtime.
if (defaultOn.has("advisor") || defaultOn.has("advisor-no-model")) {
	cfgAdvisorEnabled.set(settings, true);
	settings.setModelRole(
		"advisor",
		defaultOn.has("advisor") ? "anthropic/claude-sonnet-4-5" : "anthropic/claude-missing",
	);
}
const session = new AgentSession({
	agent,
	sessionManager: SessionManager.create(cwd, path.join(cwd, "sessions")),
	settings,
	modelRegistry,
	sideStreamFn: side.stream,
	getEvalPreludes: () => (cfgComputerEnabled.get(settings) ? [computerPrelude] : []),
});
const executeBash = session.executeBash.bind(session);
session.executeBash = (...args) => {
	const result = executeBash(...args);
	bashStarted.resolve();
	return result;
};
const waitForIdle = session.waitForIdle.bind(session);
let heldGoalIdle = false;
session.waitForIdle = async () => {
	await waitForIdle();
	if (heldGoalIdle || !session.getGoalModeState()?.enabled) return;
	heldGoalIdle = true;
	await summaryStarted.promise;
};
await runRpcMode(session);
