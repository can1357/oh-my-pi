import { beforeAll, describe, expect, it, vi } from "bun:test";
import { resolveApiKeyOnce } from "@oh-my-pi/pi-ai";
import { credentialPinHash } from "@oh-my-pi/pi-coding-agent/session/credential-pin";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	assistantMessage,
	inlineExtensionRunner,
	messageTexts,
	stubTool,
	toolCallResponse,
	useSessionHarness,
	userMessage,
} from "./helpers/agent-session-8";

describe("serving account provenance", () => {
	const harness = useSessionHarness();
	const provider = "anthropic";
	const settings = {
		"compaction.idleEnabled": true,
		"compaction.idleOnAccountChange": true,
		"compaction.idleBeforeRequest": true,
		"compaction.idleThresholdTokens": 500,
		"compaction.idleMethodOrder": ["shake"],
		"compaction.idleAccountMethodOrder": ["shake"],
		"compaction.spotlightTargetTokens": 200,
	};
	const login = (name: string) => ({
		type: "oauth" as const,
		access: `access-${name}`,
		refresh: `refresh-${name}`,
		expires: Date.now() + 3_600_000,
		accountId: "same-account",
		email: "person@example.com",
		orgId: `org-${name}`,
	});
	const a = login("a");
	const b = login("b");
	const pinA = credentialPinHash(provider, a)!;
	const pinB = credentialPinHash(provider, b)!;
	let idA: number;
	let idB: number;

	beforeAll(async () => {
		const storage = harness.authStorage;
		storage.keys.removeRuntime(provider);
		await storage.credentials.set(provider, [a, b]);
		const accounts = storage.oauth.accounts(provider);
		idA = accounts.find(account => account.orgId === a.orgId)!.credentialId;
		idB = accounts.find(account => account.orgId === b.orgId)!.credentialId;
	});

	function history() {
		const manager = SessionManager.inMemory(harness.cwd);
		manager.appendMessage(userMessage("investigate"));
		manager.appendMessage(
			assistantMessage([{ type: "toolCall", id: "old", name: "lookup", arguments: {} }], {
				stopReason: "toolUse",
			}),
		);
		manager.appendMessage({
			role: "toolResult",
			toolCallId: "old",
			toolName: "lookup",
			isError: false,
			timestamp: Date.now(),
			content: [{ type: "text", text: "old search output ".repeat(4500) }],
		});
		manager.appendMessage(assistantMessage("Search finished."));
		manager.appendMessage(userMessage("important recent context ".repeat(3500)));
		manager.appendMessage(assistantMessage("Acknowledged."));
		return manager;
	}

	function pins(manager: SessionManager) {
		return manager
			.getBranch()
			.flatMap(entry => (entry.type === "credential_pin" && entry.provider === provider ? [entry.hash] : []));
	}

	for (const bare of [false, true]) {
		it(`compares the selected ${bare ? "SDK bearer" : "OAuth row"} against a legacy pin despite unchanged affinity`, async () => {
			const manager = history();
			manager.appendCredentialPin(provider, pinA);
			vi.spyOn(harness.modelRegistry, "getApiKey").mockResolvedValue(a.access);
			let resolutions = 0;
			const { session, agent, mock } = harness.create({
				sessionManager: manager,
				settings,
				agent: {
					getApiKey: () => () => {
						resolutions++;
						return bare ? b.access : { apiKey: "wrapped-b", credentialId: idB };
					},
				},
				mock: {
					provider,
					responses: [
						async (_context, options) => {
							await resolveApiKeyOnce(options?.apiKey);
							return { content: ["done"] };
						},
					],
				},
			});
			agent.replaceMessages(session.buildDisplaySessionContext().messages);
			expect(harness.authStorage.oauth.identity(provider, session.sessionId)?.orgId).toBe(a.orgId);
			await session.prompt("keep this request");
			await session.settleInFlightMessagePersistence();
			expect(harness.authStorage.oauth.identity(provider, session.sessionId)?.orgId).toBe(a.orgId);
			expect(resolutions).toBe(1);
			expect(messageTexts(mock.calls[0]!.context.messages).join(" ")).not.toContain("old search output");
			expect(pins(manager)).toEqual([pinA, pinB]);
		});
	}

	it("uses the first tool reply's opaque pin before its notification listener finishes", async () => {
		const manager = history();
		vi.spyOn(harness.modelRegistry, "getApiKey").mockResolvedValue(a.access);
		const release = Promise.withResolvers<void>();
		let held = false;
		const extensionRunner = await inlineExtensionRunner(harness, manager, pi => {
			pi.on("message_end", async event => {
				if (event.message.role !== "assistant" || event.message.stopReason !== "toolUse") return;
				held = true;
				await release.promise;
				held = false;
			});
		});
		let resolutions = 0;
		let dispatchedWhileHeld = false;
		const { session, agent, mock } = harness.create({
			sessionManager: manager,
			settings,
			tools: [stubTool("lookup")],
			config: { extensionRunner },
			agent: { getApiKey: () => () => (++resolutions === 1 ? "sdk-private-A" : "sdk-private-B") },
			mock: {
				provider,
				responses: [
					toolCallResponse("lookup"),
					() => {
						dispatchedWhileHeld = held;
						release.resolve();
						return { content: ["done"] };
					},
				],
			},
		});
		agent.replaceMessages(session.buildDisplaySessionContext().messages);
		try {
			await session.prompt("keep this request");
			await session.settleInFlightMessagePersistence();
		} finally {
			release.resolve();
		}
		expect(dispatchedWhileHeld).toBe(true);
		expect(resolutions).toBe(2);
		expect(messageTexts(mock.calls[0]!.context.messages).join(" ")).toContain("old search output");
		expect(messageTexts(mock.calls[1]!.context.messages).join(" ")).not.toContain("old search output");
		const hashes = pins(manager);
		expect(hashes).toHaveLength(2);
		expect(hashes[0]).not.toBe(hashes[1]);
		expect(JSON.stringify(manager.getBranch())).not.toContain("sdk-private-");
		expect(manager.getCredentialPins().has(provider)).toBe(false);
	});

	for (const reason of ["error", "aborted"] as const) {
		it(`does not advance the last serving account on ${reason}, even if affinity moves`, async () => {
			const manager = SessionManager.inMemory(harness.cwd);
			manager.appendCredentialPin(provider, pinA);
			const pinnedAt = manager.getCredentialPins().get(provider)!.lastUsedAt;
			const { session, agent } = harness.create({
				sessionManager: manager,
				settings,
				agent: {
					getApiKey: () => () => {
						harness.authStorage.sessions.pin(provider, manager.getSessionId(), idB);
						return { apiKey: b.access, credentialId: idB };
					},
				},
				mock: { provider, responses: [{ stopReason: reason, errorMessage: "transport interrupted" }] },
			});
			await agent.prompt("try");
			await session.settleInFlightMessagePersistence();
			expect(harness.authStorage.oauth.identity(provider, session.sessionId)?.orgId).toBe(b.orgId);
			expect(pins(manager)).toEqual([pinA]);
			expect(manager.getCredentialPins().get(provider)).toEqual({ hash: pinA, lastUsedAt: pinnedAt });
		});
	}

	it("records the successful retry, not the preflight selection or the sticky account", async () => {
		let resolutions = 0;
		const { session, agent, sessionManager } = harness.create({
			settings,
			agent: {
				getApiKey: () => ctx => {
					resolutions++;
					return ctx.lastChance
						? { apiKey: b.access, credentialId: idB }
						: { apiKey: a.access, credentialId: idA };
				},
			},
			mock: {
				provider,
				responses: [
					async (_context, options) => {
						const key = options?.apiKey;
						if (typeof key !== "function") throw new Error("Expected retryable key");
						await resolveApiKeyOnce(key);
						await key({ lastChance: true, error: new Error("quota"), previousKey: a.access });
						return { content: ["done"] };
					},
				],
			},
		});
		harness.authStorage.sessions.pin(provider, session.sessionId, idA);
		await agent.prompt("try another account");
		await session.settleInFlightMessagePersistence();
		expect(resolutions).toBe(2);
		expect(pins(sessionManager)).toEqual([pinB]);
		expect(harness.authStorage.oauth.identity(provider, session.sessionId)?.orgId).toBe(a.orgId);
	});

	it("does not introduce opaque journal entries when account checks are disabled", async () => {
		const { session, agent, sessionManager } = harness.create({
			settings: { "compaction.idleOnAccountChange": false },
			agent: { getApiKey: () => "external-key" },
			mock: { provider, responses: [{ content: ["done"] }] },
		});
		await agent.prompt("try");
		await session.settleInFlightMessagePersistence();
		expect(pins(sessionManager)).toEqual([]);
	});
});
