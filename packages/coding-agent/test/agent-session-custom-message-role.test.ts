import { afterEach, describe, expect, it } from "bun:test";
import { Tokenizer } from "@oh-my-pi/pi-agent-core";
import { prepareBranchEntries } from "@oh-my-pi/pi-agent-core/compaction/branch-summarization";
import {
	convertMessageToLlm,
	createCustomMessage,
	getMessageFromEntry,
} from "@oh-my-pi/pi-agent-core/compaction/messages";
import { convertAnthropicMessages } from "@oh-my-pi/pi-ai/providers/anthropic";
import { convertMessages } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { buildResponsesInput } from "@oh-my-pi/pi-ai/providers/openai-shared";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import {
	convertToLlm,
	didSessionMessagesChange,
	wrapSteeringForModel,
} from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createExtensionSession, createTestSession, disposeTestSessions, onDispose } from "./helpers/t-agent-session-7";

afterEach(disposeTestSessions);

const payload = { customType: "plugin-note", content: "plugin content", display: true };
const text = [{ type: "text" as const, text: payload.content }];
const timestamp = new Date(0).toISOString();

describe("custom message model role", () => {
	it.each([undefined, "user", "developer"] as const)(
		"preserves public sendMessage role %s through events, disk reload, and compaction",
		async role => {
			let sendMessage: ExtensionAPI["sendMessage"] | undefined;
			const observed: unknown[] = [];
			const sends: Promise<unknown>[] = [];
			const errors: unknown[] = [];
			const { session, sessionManager, mock } = await createExtensionSession(
				pi => {
					sendMessage = pi.sendMessage.bind(pi);
					pi.on("message_end", event => {
						if (event.message.role === "custom") observed.push(event.message);
					});
				},
				{ sessionManager: "persisted", agent: { convertToLlm }, responses: [{ content: ["done"] }] },
			);
			await initializeExtensions(session, {
				reportSendError: (_action, error) => errors.push(error),
				reportRuntimeError: error => errors.push(error),
				trackExtensionSend: task => sends.push(task),
			});
			if (!sendMessage) throw new Error("Extension did not load");
			sendMessage(payload, role === undefined ? undefined : { role });
			await Promise.all(sends);
			expect(errors).toEqual([]);
			expect(mock.calls).toHaveLength(0);
			const expectedLlmRole = role === "developer" ? undefined : "user";
			const expectedRole = role ?? "user";
			expect(observed).toMatchObject([{ role: "custom", content: payload.content }]);
			expect((observed[0] as { llmRole?: string }).llmRole).toBe(expectedLlmRole);
			await session.prompt("continue");
			expect(mock.calls[0].context.messages[0]).toMatchObject({ role: expectedRole, content: text });
			await sessionManager.flush();
			const file = sessionManager.getSessionFile();
			if (!file) throw new Error("Expected a persisted session");
			const reopened = await SessionManager.open(file);
			onDispose(() => reopened.close());
			const entry = reopened.getEntries().find(entry => entry.type === "custom_message");
			if (!entry || entry.type !== "custom_message") throw new Error("Missing custom entry");
			expect(entry.llmRole).toBe(expectedLlmRole);
			const restored = reopened.buildSessionContext().messages;
			expect(convertToLlm(restored)[0]).toMatchObject({ role: expectedRole, content: text });
			const compacted = getMessageFromEntry(entry);
			if (!compacted) throw new Error("Missing compaction message");
			expect(convertMessageToLlm(compacted)).toMatchObject({ role: expectedRole, content: text });
			const branch = prepareBranchEntries([entry], new Tokenizer());
			expect(convertToLlm(branch.messages)).toMatchObject([{ role: expectedRole, content: text }]);
			expect(convertMessageToLlm(branch.messages[0])).toMatchObject({ role: expectedRole, content: text });
		},
	);

	for (const role of [undefined, "developer"] as const) {
		const expectedRole = role ?? "user";
		const expectedLlmRole = role === "developer" ? undefined : "user";

		it(`starts an idle turn with role ${role ?? "default"}`, async () => {
			const { session, mock } = createTestSession({ agent: { convertToLlm }, responses: [{ content: ["done"] }] });
			await session.sendCustomMessage(payload, { role, triggerTurn: true });
			await session.waitForIdle();
			expect(mock.calls).toHaveLength(1);
			expect(mock.calls[0].context.messages[0]).toMatchObject({ role: expectedRole, content: text });
		});

		it.each(["steer", "followUp", "nextTurn", "aside"] as const)(
			`preserves ${role ?? "default"} role through %s delivery`,
			async deliverAs => {
				const reached = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				const { session, sessionManager, mock } = createTestSession({
					agent: { convertToLlm },
					responses: [
						async () => {
							reached.resolve();
							await release.promise;
							return { content: ["first"] };
						},
						{ content: ["second"] },
					],
				});
				const running = session.prompt("start");
				await reached.promise;
				try {
					await session.sendCustomMessage(payload, { deliverAs, role, triggerTurn: true });
				} finally {
					release.resolve();
				}
				await running;
				await session.waitForIdle();
				expect(mock.calls).toHaveLength(2);
				expect(mock.calls[1].context.messages.at(-1)).toMatchObject({ role: expectedRole, content: text });
				const persisted = sessionManager.getEntries().filter(entry => entry.type === "custom_message");
				expect(persisted).toMatchObject([{ content: payload.content }]);
				expect(persisted[0]?.llmRole).toBe(expectedLlmRole);
				expect(convertToLlm(sessionManager.buildSessionContext().messages)).toContainEqual(
					expect.objectContaining({ role: expectedRole, content: text }),
				);
			},
		);
	}

	it("keeps legacy persisted custom messages as developer context", () => {
		const manager = SessionManager.inMemory();
		manager.appendCustomMessageEntry(payload.customType, payload.content, true);
		const restored = manager.buildSessionContext().messages;
		expect(restored[0]).not.toHaveProperty("llmRole");
		expect(convertToLlm(restored)).toMatchObject([{ role: "developer", content: text }]);
	});

	it.each(["plugin-note", "skill-prompt", "collab-prompt", "irc:incoming"])(
		"converts llmRole=user as user independently of attribution and custom type %s",
		customType => {
			for (const attribution of ["user", "agent"] as const) {
				const message = createCustomMessage(
					customType,
					payload.content,
					false,
					undefined,
					timestamp,
					attribution,
					false,
					"user",
				);
				expect(convertToLlm(wrapSteeringForModel([message]))).toMatchObject([{ role: "user", content: text }]);
				expect(convertMessageToLlm(message)).toMatchObject({ role: "user", content: text });
			}
		},
	);

	it("keeps user images and text together instead of splitting off developer instructions", () => {
		const content = [...text, { type: "image" as const, data: "ZmFrZQ==", mimeType: "image/png" }];
		const message = createCustomMessage("plugin-note", content, true, undefined, timestamp, "agent", false, "user");
		const converted = convertToLlm([message]);
		expect(converted).toMatchObject([{ role: "user", content }]);
		expect(converted[0]).not.toHaveProperty("llmRole");
		expect(convertMessageToLlm(message)).toMatchObject({ role: "user", content });
	});

	it("excludes display-only messages regardless of role", async () => {
		const { session, mock } = createTestSession({ agent: { convertToLlm } });
		for (const role of ["user", "developer"] as const) {
			await session.sendCustomMessage({ ...payload, excludeFromContext: true }, { role, triggerTurn: true });
		}
		expect(mock.calls).toHaveLength(0);
		expect(convertToLlm(session.messages)).toEqual([]);
		expect(session.messages.map(convertMessageToLlm)).toEqual([undefined, undefined]);
	});

	it("normalizes unexpected runtime role values to user", async () => {
		const { session } = createTestSession({ agent: { convertToLlm } });
		await session.sendCustomMessage(payload, { role: "system" as unknown as "user" });
		expect(convertToLlm(session.messages)).toMatchObject([{ role: "user", content: text }]);
	});

	it("invalidates provider replay when the stored model role changes", () => {
		const user = createCustomMessage("plugin-note", "note", false, undefined, timestamp, "agent", false, "user");
		expect(didSessionMessagesChange([user], [{ ...user, llmRole: undefined }])).toBe(true);
	});

	it("keeps default submissions user-role on OpenAI and Anthropic wire formats", async () => {
		const { session } = createTestSession({ agent: { convertToLlm } });
		await session.sendCustomMessage(payload);
		const messages = convertToLlm(session.messages);
		const completions = getBundledModel<"openai-completions">("openai", "gpt-4o-mini")!;
		const responses = getBundledModel<"openai-responses">("openai", "gpt-5")!;
		const anthropic = getBundledModel<"anthropic-messages">("anthropic", "claude-sonnet-4-5")!;
		expect(convertMessages(completions, { messages }, completions.compat)).toMatchObject([{ role: "user" }]);
		expect(
			buildResponsesInput({
				model: responses,
				context: { messages },
				strictResponsesPairing: true,
				supportsImageDetailOriginal: true,
			}),
		).toMatchObject([{ role: "user" }]);
		expect(convertAnthropicMessages(messages, anthropic, false)).toMatchObject([{ role: "user" }]);
	});
});
