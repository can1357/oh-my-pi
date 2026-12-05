import * as fs from "node:fs/promises";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "bun:test";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { AssistantMessage, ModelSpec } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { createAcpConnection } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-mode";
import * as piUtils from "@oh-my-pi/pi-utils";
import { TempDir } from "@oh-my-pi/pi-utils";
import { ClientSideConnection, ndJsonStream } from "@oh-my-pi/pi-utils/acp";
import { useSessionHarness } from "./helpers/agent-session-9";

// omp names a rejected request's dump file in the error it shows. The path is
// local text: a HOME or logs directory can hold a word ACP's stop reason keys
// on. Each test prompts a session over the ACP transport against a local
// Responses server that rejects the request, with omp's request dumps written
// under a path that holds the word, and requires the stop reason the plain
// path gets.

const MODEL = buildModel({
	api: "openai-responses",
	provider: "openai",
	id: "local-responses-test",
	name: "Local Responses Test",
	baseUrl: "http://127.0.0.1",
	contextWindow: 200_000,
	maxTokens: 8192,
	input: ["text"],
	reasoning: false,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
} satisfies ModelSpec<"openai-responses">);

// A request-validation rejection: neither a refusal nor a content filter.
const INVALID_REQUEST_BODY = {
	error: { message: "messages: text content blocks must be non-empty", type: "invalid_request_error" },
};

describe("local text in omp's request-dump path", () => {
	const base = useSessionHarness({ openai: "local-test-key" });
	afterEach(() => {
		vi.restoreAllMocks();
	});

	/**
	 * One ACP prompt against a server that rejects every request, with omp's
	 * rejected-request dumps (off under the test runner) written under a logs
	 * directory whose path carries `localText`. Returns the ACP stop reason, or
	 * the code of the error the prompt was rejected with.
	 */
	async function acpOutcomeWithDumpsUnder(localText: string): Promise<string | { code: number }> {
		const server = Bun.serve({
			port: 0,
			fetch: async request => {
				await request.text();
				return Response.json(INVALID_REQUEST_BODY, { status: 400 });
			},
		});
		base.defer(() => server.stop(true));
		const root = TempDir.createSync("@pi-acp-dump-path-");
		base.defer(() => root.removeSync());
		const logsDir = path.join(root.path(), `home-${localText}`, ".omp", "logs");
		vi.spyOn(piUtils, "isBunTestRuntime").mockReturnValue(false);
		vi.spyOn(piUtils, "getLogsDir").mockReturnValue(logsDir);

		const { session } = base.create({
			model: { ...MODEL, baseUrl: server.url.toString().replace(/\/$/, "") },
			streamFn: streamSimple,
			settings: { "compaction.enabled": false, "retry.enabled": false },
		});
		const turns: AssistantMessage[] = [];
		session.subscribe(event => {
			if (event.type === "message_end" && event.message.role === "assistant") {
				turns.push(structuredClone(event.message));
			}
		});
		const clientToAgent = new TransformStream<Uint8Array>();
		const agentToClient = new TransformStream<Uint8Array>();
		const client = new ClientSideConnection(
			() => ({
				requestPermission: async () => ({ outcome: { outcome: "selected", optionId: "allow_once" } }),
				sessionUpdate: async () => {},
			}),
			ndJsonStream(clientToAgent.writable, agentToClient.readable),
		);
		const connection = createAcpConnection(
			ndJsonStream(agentToClient.writable, clientToAgent.readable),
			async () => session,
		);
		let outcome: string | { code: number };
		try {
			await client.initialize({ protocolVersion: 1, clientCapabilities: {} });
			const { sessionId } = await client.newSession({ cwd: base.dir.path(), mcpServers: [] });
			outcome = await client
				.prompt({ sessionId, prompt: [{ type: "text", text: "Summarize the repository" }] })
				.then(
					response => response.stopReason,
					(error: { code: number }) => ({ code: error.code }),
				);
			await client.closeSession({ sessionId });
		} finally {
			await clientToAgent.writable.close();
			await connection.closed;
			await agentToClient.writable.close();
			await client.closed;
		}
		vi.restoreAllMocks();

		// The instrument: omp dumped the rejected request under the path and named it in the error it shows.
		expect((await fs.readdir(path.join(logsDir, "http-400-requests"))).length).toBeGreaterThan(0);
		const failed = turns.find(turn => turn.stopReason === "error");
		expect(failed?.errorMessage).toContain(`home-${localText}`);

		return outcome;
	}

	it.each([
		// `\brefusal\b` turned the provider error into a model refusal.
		["a refusal marker", "refusal"],
		// `content[_ ]?filter` did the same.
		["a content-filter marker", "content_filter"],
		// `\brefused\b` did too, for an error not classified as transient.
		["a refused marker", "refused"],
	])(
		"reports a provider rejection as the plain path does when the logs path carries %s",
		async (_label, localText) => {
			const plain = await acpOutcomeWithDumpsUnder("plain");
			expect(plain).toEqual({ code: -32603 });

			expect(await acpOutcomeWithDumpsUnder(localText)).toEqual(plain);
		},
		30_000,
	);
});
