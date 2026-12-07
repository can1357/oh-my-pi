/**
 * One process start of a persisted session: it opens the session file, sends one prompt to the model the test
 * names and writes the request body it sent to `out`. The append-only test spawns it so a row crosses a real
 * process boundary, with nothing kept in memory from the earlier process.
 */
import { vi } from "bun:test";
import * as path from "node:path";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { asGlobalFetch } from "../helpers/fetch-mock";
import {
	GATEWAY,
	type GatewayRequest,
	gatewaySessionOptions,
	messagesTextAnswer,
	OPENAI_BASE_URL,
	RESPONSES_GATEWAY_BASE_URL,
	responsesTextAnswer,
} from "../helpers/openai-gateway";
import { pinSnapshotHost } from "../helpers/snapshot-host";

export interface RestartInput {
	cwd: string;
	model: string;
	direct: boolean;
	sessionFile: string;
	turnOffset: number;
	out: string;
	appendSystemPrompt?: string;
	prompt: string;
	settings: Readonly<Record<string, unknown>>;
}

export interface RestartRequest extends GatewayRequest {
	model: string;
	previous_response_id?: string;
}

export interface RestartResult {
	requests: RestartRequest[];
}

const input = JSON.parse(Bun.argv[2]!) as RestartInput;
const messages = input.model === "claude-opus-5-5";
const base = input.direct ? OPENAI_BASE_URL : RESPONSES_GATEWAY_BASE_URL;
const url = messages ? `${GATEWAY}/v1/messages` : `${base}/responses`;
const requests: RestartRequest[] = [];
const errors: string[] = [];
const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(
	asGlobalFetch(async (address, init) => {
		if (String(address) === new URL(OPENAI_BASE_URL).origin && init?.method === "HEAD") return new Response(null);
		if (String(address) !== url) {
			errors.push(String(address));
			throw new Error(`Unexpected request to ${String(address)}`);
		}
		const body = JSON.parse(requestBodyText(init) ?? "{}") as RestartRequest;
		requests.push(body);
		const turn = input.turnOffset + requests.length;
		return messages ? messagesTextAnswer(turn, `seen ${turn}`) : responsesTextAnswer(turn, `seen ${turn}`);
	}),
);
const authStorage = createInMemoryAuthStorage();
const restoreHost = pinSnapshotHost({ home: path.join(input.cwd, "home") });
try {
	const registry = new ModelRegistry(authStorage, path.join(input.cwd, "models.yml"));
	const model = registry.find(messages ? "anthropic" : "openai", input.model);
	if (!model) throw new Error(`Missing model ${input.model}`);
	const manager = await SessionManager.open(input.sessionFile, path.join(input.cwd, "sessions"));
	const { session } = await createAgentSession({
		...gatewaySessionOptions({ path: () => input.cwd }),
		sessionManager: manager,
		toolNames: ["read", "bash"],
		contextFiles: [{ path: path.join(input.cwd, "AGENTS.md"), content: "Check the build output." }],
		skills: [],
		appendSystemPrompt: input.appendSystemPrompt,
		authStorage,
		modelRegistry: registry,
		settings: Settings.isolated(input.settings),
		model,
	});
	try {
		await session.prompt(input.prompt);
		await manager.flush();
	} finally {
		await session.dispose();
	}
	if (errors.length) throw new Error(`Unexpected requests: ${errors.join(", ")}`);
	if (requests.length !== 1 || requests[0]?.previous_response_id) {
		throw new Error("A fresh process must send one complete request without a response anchor");
	}
	const result: RestartResult = { requests };
	await Bun.write(input.out, JSON.stringify(result));
} finally {
	restoreHost();
	fetch.mockRestore();
	authStorage.close();
}
process.exit(0);
