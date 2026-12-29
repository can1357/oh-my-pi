import { afterEach, describe, expect, it, vi } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import * as ai from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import {
	buildSharpshooterEnvelope,
	flushSharpshooterExtraction,
	maybeStartSharpshooterExtraction,
} from "@oh-my-pi/pi-coding-agent/sharpshooter/extract";
import { listSharpshooterDeltas } from "@oh-my-pi/pi-coding-agent/sharpshooter/queue";
import type { SharpshooterDelta } from "@oh-my-pi/pi-coding-agent/sharpshooter/types";

import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "./helpers/agent-session-setup";

function message(role: "user" | "assistant", content: unknown): AgentMessage {
	return { role, content, timestamp: Date.now() } as unknown as AgentMessage;
}

const noToolReply = () => createAssistantMessage("No tool call.");

function extractionDependencies(
	cwd: string,
	prompt: string,
	sessionId = "session-extract",
	overrides: Record<string, unknown> = {},
	pool?: Model[],
) {
	const model = getBundledModel("anthropic", "claude-haiku-4-5");
	if (!model) throw new Error("Expected bundled Claude Haiku model");
	const available = pool ?? [model];
	const notices: string[] = [];
	const settings = Settings.isolated({ "sharpshooter.model": `${model.provider}/${model.id}`, ...overrides });
	const modelRegistry = {
		getAll: () => available,
		getAvailable: () => available,
		resolver: () => async () => "test-key",
	} as unknown as ModelRegistry;
	const session = {
		isDisposed: false,
		messages: [message("user", prompt)],
		sessionId,
		sessionManager: { getCwd: () => cwd },
		emitNotice: (level: string, text: string) => notices.push(`${level}: ${text}`),
	} as unknown as AgentSession;
	return { modelRegistry, session, settings, notices };
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("buildSharpshooterEnvelope", () => {
	it("selects visible referent context, strips fenced code, and enforces caps", () => {
		const previousHuman = `nearest user \`\`\`ts\nconst secret = true;\n\`\`\` ${"p".repeat(500)}`;
		const assistantText = `nearest assistant \`\`\`sh\necho secret\n\`\`\` ${"a".repeat(900)}`;
		const messages = [
			message("user", [{ type: "text", text: "older user" }]),
			message("assistant", [{ type: "text", text: "older assistant" }]),
			message("user", [{ type: "text", text: previousHuman }]),
			message("assistant", [
				{ type: "thinking", thinking: "private chain of thought" },
				{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "hidden" } },
				{ type: "text", text: assistantText },
			]),
			message("user", [{ type: "text", text: "Keep the cyan status indicator exactly as designed." }]),
		];

		const envelope = buildSharpshooterEnvelope(messages);

		expect(envelope?.prompt).toBe("Keep the cyan status indicator exactly as designed.");
		expect(envelope?.previousHuman).toHaveLength(400);
		expect(envelope?.previousHuman).toStartWith("nearest user [code omitted]");
		expect(envelope?.previousHuman).not.toContain("const secret");
		expect(envelope?.assistantContext).toHaveLength(800);
		expect(envelope?.assistantContext).toStartWith("nearest assistant [code omitted]");
		expect(envelope?.assistantContext).not.toContain("private chain of thought");
		expect(envelope?.assistantContext).not.toContain("hidden");
	});

	it("returns no referent fields when none are available and undefined without a user prompt", () => {
		expect(
			buildSharpshooterEnvelope([
				message("user", [{ type: "text", text: "This prompt has no prior conversation." }]),
			]),
		).toEqual({ prompt: "This prompt has no prior conversation." });
		expect(
			buildSharpshooterEnvelope([message("assistant", [{ type: "text", text: "No user yet" }])]),
		).toBeUndefined();
	});
});

describe("maybeStartSharpshooterExtraction", () => {
	it("allows only one in-flight extraction for a session", async () => {
		const cwd = path.join(os.tmpdir(), "sharpshooter-in-flight-project");
		const deps = extractionDependencies(cwd, "Preserve this product behavior across releases.");
		const pending = Promise.withResolvers<AssistantMessage>();
		const called = Promise.withResolvers<void>();
		const completion = vi.spyOn(ai, "completeSimple").mockImplementation(() => {
			called.resolve();
			return pending.promise;
		});

		maybeStartSharpshooterExtraction({ agentDir: path.join(os.tmpdir(), "sharpshooter-in-flight-agent"), ...deps });
		await called.promise;
		maybeStartSharpshooterExtraction({ agentDir: path.join(os.tmpdir(), "sharpshooter-in-flight-agent"), ...deps });

		expect(completion).toHaveBeenCalledTimes(1);
		pending.resolve(noToolReply());
		await flushSharpshooterExtraction(deps.session);
	});

	it("gates short prompts on sharpshooter.minPromptLength, counting user-perceived characters", async () => {
		const cwd = path.join(os.tmpdir(), "sharpshooter-min-length-project");
		const agentDir = path.join(os.tmpdir(), "sharpshooter-min-length-agent");
		const completion = vi.spyOn(ai, "completeSimple").mockResolvedValue(noToolReply());

		// Await the session's in-flight extraction (none when the gate drops the prompt) before counting calls.
		const extractionStarts = async (text: string, overrides: Record<string, unknown> = {}): Promise<boolean> => {
			completion.mockClear();
			const deps = extractionDependencies(cwd, text, `session-${text}`, overrides);
			maybeStartSharpshooterExtraction({ agentDir, ...deps });
			await flushSharpshooterExtraction(deps.session);
			return completion.mock.calls.length === 1;
		};

		expect(await extractionStarts("用方案二")).toBe(false);
		expect(await extractionStarts("用方案二", { "sharpshooter.minPromptLength": 4 })).toBe(true);
		// Values below the floor of 2 still drop one-character acks.
		expect(await extractionStarts("好", { "sharpshooter.minPromptLength": 0 })).toBe(false);
		// "👍" is one character even though its UTF-16 length is 2.
		expect(await extractionStarts("👍", { "sharpshooter.minPromptLength": 2 })).toBe(false);
	});

	it.each([
		["built-in smol list", {}, "claude-haiku-5-5"],
		["configured default", { default: "anthropic/claude-sonnet-4-5" }, "claude-sonnet-4-5"],
		[
			"configured smol over default",
			{ default: "anthropic/claude-sonnet-4-5", smol: "anthropic/claude-haiku-4-5" },
			"claude-haiku-4-5",
		],
	])("extracts with the %s when sharpshooter.model is unset", async (_source, modelRoles, expected) => {
		const pool = ["claude-sonnet-4-5", "claude-haiku-4-5", "claude-haiku-5-5"].map(id => {
			const model = getBundledModel("anthropic", id);
			if (!model) throw new Error(`Expected bundled model ${id}`);
			return model;
		});
		const deps = extractionDependencies(
			path.join(os.tmpdir(), "sharpshooter-role-project"),
			"Preserve this product behavior across releases.",
			"session-role",
			{ "sharpshooter.model": undefined, modelRoles },
			pool,
		);
		const completion = vi.spyOn(ai, "completeSimple").mockResolvedValue(noToolReply());

		maybeStartSharpshooterExtraction({ agentDir: path.join(os.tmpdir(), "sharpshooter-role-agent"), ...deps });
		await flushSharpshooterExtraction(deps.session);

		expect(completion.mock.calls.map(([model]) => model.id)).toEqual([expected]);
		expect(deps.notices).toEqual([]);
	});

	it("warns once per session when no model is available", async () => {
		const deps = extractionDependencies(
			path.join(os.tmpdir(), "sharpshooter-no-model-project"),
			"Preserve this product behavior across releases.",
			"session-no-model",
			{ "sharpshooter.model": undefined },
			[],
		);
		const completion = vi.spyOn(ai, "completeSimple").mockResolvedValue(noToolReply());
		const agentDir = path.join(os.tmpdir(), "sharpshooter-no-model-agent");

		for (let turn = 0; turn < 2; turn++) {
			maybeStartSharpshooterExtraction({ agentDir, ...deps });
			await flushSharpshooterExtraction(deps.session);
		}

		expect(completion).not.toHaveBeenCalled();
		expect(deps.notices).toEqual([expect.stringMatching(/^warning: .*no extraction model is available/)]);
	});

	it.each([false, true])("only stores queued deltas with verbatim evidence (tool response: %s)", async toolCall => {
		using temp = TempDir.createSync("sharpshooter-extract-");
		const cwd = temp.join("project");
		const agentDir = temp.join("agent");
		const deps = extractionDependencies(cwd, "Keep the cyan status indicator and never replace it with magenta.");
		const accepted: Omit<SharpshooterDelta, "v" | "sessionId" | "ts"> = {
			kind: "style_decision",
			statement: "Status indicator uses cyan.",
			rejectedAlternative: "Magenta",
			rationale: "Cyan is intentional.",
			source: "explicit_user",
			evidence: "cyan status indicator",
			friction: { corrective: true, regression: false, subtle: true },
		};
		const invented = { ...accepted, statement: "Status indicator uses green.", evidence: "always green" };
		const reply = noToolReply();
		if (toolCall)
			reply.content = [
				{
					type: "toolCall",
					id: "call-record",
					name: "record_deltas",
					arguments: { deltas: [accepted, invented] },
				},
			];
		const complete = vi.spyOn(ai, "completeSimple").mockResolvedValue(reply);
		maybeStartSharpshooterExtraction({ agentDir, ...deps });
		await flushSharpshooterExtraction(deps.session);
		expect(complete).toHaveBeenCalledTimes(1);
		const groups = await listSharpshooterDeltas(agentDir, cwd);
		expect(groups).toHaveLength(toolCall ? 1 : 0);
		expect(groups.flatMap(group => group.deltas.map(entry => entry.delta))).toEqual(
			toolCall ? [{ ...accepted, v: 1, sessionId: "session-extract", ts: expect.any(Number) }] : [],
		);
	});
});
