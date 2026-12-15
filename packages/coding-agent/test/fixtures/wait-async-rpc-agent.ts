import * as fs from "node:fs";
import * as path from "node:path";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runRootCommand } from "@oh-my-pi/pi-coding-agent/main";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";

// Real RPC launch through runRootCommand's guard (main.ts builds
// `waitShellJobs: parsedArgs.waitAsync === true && !isInteractive`); only the
// model is scripted. The injected createAgentSession records the options the
// guard built to `wait-async-capture.json` under the temp root, forces the mock
// model, and calls through to the real SDK creator (no fake session).
//
// The mock's first reply runs a finite-timeout backgrounded shell job whose
// child polls for a gate marker instead of sleeping a fixed duration: the
// marker is created only when the fixture's injected createAgentSession
// wrapper observes the first loop end from the real session, so the job
// completes at idle however long the first loop took (relative sleeps raced
// a slow first loop: completion could land at a live-step boundary, where
// passive and holding results drain without an idle wake). A later reply
// answers WOKE_AFTER_JOB only when the context carries the session's
// "async-result" wake message (delivered only for holding jobs), so a pass
// proves the model was woken, not merely that the marker appeared in a
// tool result.
//
// argv: <temp-root> --mode rpc [--wait-async] ... (RpcClient appends --mode rpc
// etc. via its command builder; the root is our own first argument).
const root = process.argv[2];
if (!root || root.startsWith("-"))
	throw new Error("wait-async-rpc-agent: expected the temp root as the first argument");
const rest = process.argv.slice(3);
process.chdir(root);
const cwd = process.cwd();

const gatePath = path.join(cwd, "wait-async-first-agent-end.gate");
fs.rmSync(gatePath, { force: true });
const gateArg = `'${gatePath.replace(/'/g, "'\\''")}'`;
const jobCommand = `(while ! test -f ${gateArg}; do sleep 0.05; done; echo JOB_DONE_42) & sleep 0.3`;

registerMockApi();
let bashCalls = 0;
const mock = createMockModel({
	handler: context => {
		// A wake turn's context ends with the async-result delivered as a
		// developer message. (The stored transcript calls it a "custom"/
		// "async-result" message; convertToLlm rewrites it to developer role
		// for the model, and merely containing "async-result" anywhere in
		// history is not enough once a wake turn has been added.)
		const last = context.messages.at(-1);
		if (
			last?.role === "developer" &&
			Array.isArray(last.content) &&
			last.content.some(part => part.type === "text" && part.text.includes("Background job"))
		)
			return { content: ["WOKE_AFTER_JOB"] };
		// Only the first model call may start the job; any later call without a
		// wake answers plain text so the turn ends instead of re-running the
		// same tool call forever.
		if (bashCalls++ > 0) return { content: ["FIRST_TURN_DONE"] };
		return {
			content: [
				{
					type: "toolCall",
					id: "bash-1",
					name: "bash",
					arguments: { command: jobCommand, timeout: 30 },
				},
			],
		};
	},
});

const capturePath = path.join(cwd, "wait-async-capture.json");
const writeCapture = (patch: Record<string, unknown>) => {
	let current: Record<string, unknown> = {};
	try {
		current = JSON.parse(fs.readFileSync(capturePath, "utf8")) as Record<string, unknown>;
	} catch {
		// First capture.
	}
	fs.writeFileSync(capturePath, JSON.stringify({ ...current, ...patch }));
};

const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
authStorage.keys.setRuntime("mock", "test-key");

const settings = await Settings.loadIsolated({
	cwd,
	agentDir: path.join(cwd, "agent"),
	overrides: { "compaction.enabled": false },
});

const rawArgs = [...rest];
const parsed = parseArgs(rawArgs);
await runRootCommand(parsed, rawArgs, {
	settings,
	discoverAuthStorage: async () => authStorage,
	createAgentSession: async (options = {}) => {
		writeCapture({ waitShellJobs: options.waitShellJobs === true, waitAsync: parsed.waitAsync === true });
		const result = await createAgentSession({
			...options,
			model: mock.model,
			modelPattern: undefined,
			scopedModels: [],
		});
		let gateArmed = false;
		result.session.subscribe(event => {
			// Gate on the observed first loop end, whichever form it takes:
			// agent_pause when a holding job keeps the run open awaiting a
			// wake, agent_end when no job holds it. Let the idle transition
			// settle briefly before opening the gate: completing inside the
			// dispatch itself lands while the session is still leaving the
			// turn, where the result drains without an idle wake.
			if ((event.type === "agent_pause" || event.type === "agent_end") && !gateArmed) {
				gateArmed = true;
				setTimeout(() => fs.writeFileSync(gatePath, ""), 750);
			}
		});
		return result;
	},
});
