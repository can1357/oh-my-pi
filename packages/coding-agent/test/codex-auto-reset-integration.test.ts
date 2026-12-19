import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { ResetCreditAccountStatus, ResetCreditTarget, UsageReport } from "@oh-my-pi/pi-ai";
import * as envApiKey from "@oh-my-pi/pi-ai/env-api-key";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { createAcpExtensionUiContext } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-agent";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { createCodexAutoRedeemCoordinator } from "@oh-my-pi/pi-coding-agent/session/codex-auto-reset";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { AgentSideConnection, CreateElicitationRequest } from "@oh-my-pi/pi-utils/acp";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";
import { getTestModel } from "./helpers/model-fixtures";

const EMAIL = "user@example.com";
const ACCOUNT_ID = "acct-a";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const CODEX_USAGE_LIMIT_ERROR =
	'429 {"type":"error","error":{"type":"rate_limit_error","message":"usage_limit_reached"}} retry-after-ms=259200000';
const NO_UI_NOTICE = "auto-redeem is unset and no prompt UI is available";

/** A weekly-exhausted, limit-reached Codex account. */
function codexReport(): UsageReport {
	const now = Date.now();
	const scope = { provider: "openai-codex", accountId: ACCOUNT_ID };
	const limit = (id: string, windowId: string, label: string, resetsInMs: number, usedFraction: number) => ({
		id: `openai-codex:${id}`,
		label,
		scope,
		window: { id: windowId, label, resetsAt: now + resetsInMs },
		amount: { usedFraction, unit: "percent" as const },
	});
	return {
		provider: "openai-codex",
		fetchedAt: now,
		limits: [limit("primary", "5h", "5 Hour", 2 * HOUR, 0.1), limit("secondary", "7d", "Weekly", 72 * HOUR, 1)],
		metadata: { accountId: ACCOUNT_ID, email: EMAIL, limitReached: true },
	};
}

describe("Codex saved-reset consent without a prompt UI", () => {
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let sessions: AgentSession[];
	let managers: SessionManager[];
	let tempDir: TempDir;

	beforeAll(async () => {
		authStorage = await AuthStorage.create(":memory:");
		modelRegistry = new ModelRegistry(authStorage, undefined, { ignoreLocalModelConfig: true });
	});

	beforeEach(() => {
		vi.spyOn(envApiKey, "getEnvApiKey").mockReturnValue(undefined);
		sessions = [];
		managers = [];
		tempDir = TempDir.createSync("pi-codex-reset-");
	});

	afterEach(async () => {
		for (const session of sessions.splice(0).reverse()) await session.dispose();
		for (const manager of managers.splice(0).reverse()) await manager.close();
		tempDir.removeSync();
		vi.restoreAllMocks();
	});

	afterAll(() => authStorage.close());

	/** Session whose first turn hits a Codex usage limit; `acpForm` builds it the way ACP does. */
	function buildSession(creditExpiresInMs: number, acpForm?: boolean) {
		const model = getTestModel("openai-codex", candidate => !candidate.id.includes("-spark"));
		authStorage.keys.setRuntime("openai-codex", "test-key");
		vi.spyOn(authStorage.oauth, "identity").mockReturnValue({ accountId: ACCOUNT_ID, email: EMAIL });
		vi.spyOn(authStorage.usage, "reports").mockImplementation(async () => [codexReport()]);
		vi.spyOn(authStorage.resets, "list").mockImplementation(async () => [
			{
				provider: "openai-codex",
				credentialId: 1,
				accountId: ACCOUNT_ID,
				email: EMAIL,
				active: true,
				availableCount: 1,
				credits: [
					{
						id: "credit-1",
						status: "available",
						expiresAt: new Date(Date.now() + creditExpiresInMs).toISOString(),
					},
				],
			},
		]);
		const targets: ResetCreditTarget[] = [];
		vi.spyOn(authStorage.resets, "redeem").mockImplementation(async request => {
			targets.push(request.target);
			return { ok: true, code: "reset", provider: "openai-codex", email: EMAIL, creditId: "credit" };
		});

		const mock = createMockModel();
		let calls = 0;
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: (requestedModel, context, streamOptions) => {
				if (++calls === 1) mock.push({ throw: CODEX_USAGE_LIMIT_ERROR });
				else mock.push({ content: ["recovered after reset redemption"], stopReason: "stop" });
				return mock.stream(requestedModel, context, streamOptions);
			},
		});
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.baseDelayMs": 5,
			"retry.maxDelayMs": 100,
			"retry.maxRetries": 1,
			"codexResets.autoRedeem": "unset",
			"claudeResets.autoRedeem": "no",
		});
		settings.setModelRole("default", `${model.provider}/${model.id}`);
		const sessionManager = SessionManager.inMemory();
		managers.push(sessionManager);
		const coordinator = createCodexAutoRedeemCoordinator();
		coordinator.resetLockPath = `${tempDir.path()}/agent.db`;
		const session = new AgentSession({
			agent,
			sessionManager,
			settings,
			modelRegistry,
			codexResetCoordinator: coordinator,
			extensionRunner:
				acpForm === undefined
					? undefined
					: new ExtensionRunner([], new ExtensionRuntime(), tempDir.path(), sessionManager, modelRegistry),
			interactivePrompts: acpForm,
		});
		sessions.push(session);
		const notices: string[] = [];
		session.subscribe(event => {
			if (event.type === "notice") notices.push(event.message);
		});
		return { session, targets, notices };
	}

	/** Initializes extensions with ACP's elicitation-bridged UI context, installed whether or not the client can show forms. */
	async function attachAcpClient(session: AgentSession, form: boolean): Promise<string[]> {
		const elicitations: string[] = [];
		const connection = {
			unstable_createElicitation: async (request: CreateElicitationRequest) => {
				elicitations.push(request.message);
				return { action: "decline" };
			},
		} as unknown as AgentSideConnection;
		await initializeExtensions(session, {
			mode: "rpc",
			reportSendError: () => {},
			reportRuntimeError: () => {},
			uiContext: createAcpExtensionUiContext(
				connection,
				() => session.sessionId,
				form ? { elicitation: { form: {} } } : {},
			),
		});
		return elicitations;
	}

	async function trigger(session: AgentSession) {
		mockSchedulerWaitWithClock();
		await session.prompt("trigger a codex usage limit");
		await session.waitForIdle();
	}

	it.each([4 * MINUTE, 6 * HOUR])(
		"never spends a reset expiring in %i ms without a prompt UI while auto-redeem is unset",
		async creditExpiresInMs => {
			const { session, targets, notices } = buildSession(creditExpiresInMs);
			await trigger(session);
			expect(targets).toEqual([]);
			expect(notices).toContainEqual(expect.stringContaining(NO_UI_NOTICE));
			expect(session.agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "error" });
		},
	);

	it("never spends for an ACP client without form elicitation while auto-redeem is unset", async () => {
		const { session, targets, notices } = buildSession(4 * MINUTE, false);
		const elicitations = await attachAcpClient(session, false);
		await trigger(session);
		// Extensions keep ACP's UI context; only the consent prompt knows it cannot reach anyone.
		expect(session.extensionRunner?.hasUI()).toBe(true);
		expect(elicitations).toEqual([]);
		expect(targets).toEqual([]);
		expect(notices).toContainEqual(expect.stringContaining(NO_UI_NOTICE));
	});

	it("still asks an ACP client with form elicitation about a reset about to expire", async () => {
		const { session, targets } = buildSession(4 * MINUTE, true);
		const elicitations = await attachAcpClient(session, true);
		await trigger(session);
		expect(elicitations).toEqual([expect.stringContaining("Spend a saved Codex rate-limit reset?")]);
		expect(targets).toEqual([]);
		expect(session.agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "error" });
	});
});

const ZAI_USAGE_LIMIT_ERROR =
	'429 {"type":"error","error":{"type":"rate_limit_error","message":"usage_limit_reached"}} retry-after-ms=259200000';

describe("Z.AI opportunity-claim consent", () => {
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let sessions: AgentSession[];
	let managers: SessionManager[];
	let tempDir: TempDir;

	const ZAI_ACCOUNT_ID = "zai-acct-1";

	beforeAll(async () => {
		authStorage = await AuthStorage.create(":memory:");
		modelRegistry = new ModelRegistry(authStorage, undefined, { ignoreLocalModelConfig: true });
	});

	beforeEach(() => {
		vi.spyOn(envApiKey, "getEnvApiKey").mockReturnValue(undefined);
		sessions = [];
		managers = [];
		tempDir = TempDir.createSync("@pi-zai-reset-");
	});

	afterEach(async () => {
		for (const session of sessions.splice(0).reverse()) {
			await session.dispose();
		}
		for (const manager of managers.splice(0).reverse()) {
			await manager.close();
		}
		tempDir.removeSync();
		vi.restoreAllMocks();
	});

	afterAll(() => {
		authStorage.close();
	});

	function zaiReport(): UsageReport {
		const now = Date.now();
		return {
			provider: "zai",
			fetchedAt: now,
			limits: [
				{
					id: "zai:tokens:5h",
					label: "5 Hour",
					scope: { provider: "zai", accountId: ZAI_ACCOUNT_ID },
					window: { id: "5h", label: "5 Hour", resetsAt: now + HOUR },
					amount: { usedFraction: 1, unit: "percent" },
				},
			],
			metadata: { accountId: ZAI_ACCOUNT_ID, email: EMAIL, limitReached: true },
		};
	}

	/** The account's live listing, with one banked 5-hour offer when `bankedExpiresInMs` is given. */
	function zaiStatus(bankedExpiresInMs?: number): ResetCreditAccountStatus {
		const expiresAtMs = bankedExpiresInMs === undefined ? undefined : Date.now() + bankedExpiresInMs;
		const credits: ResetCreditAccountStatus["credits"] =
			expiresAtMs === undefined
				? []
				: [
						{
							id: `five_hour:${expiresAtMs}`,
							status: "available",
							usable: true,
							remainingCount: 1,
							expiresAt: new Date(expiresAtMs).toISOString(),
							clears: ["zai:tokens:5h"],
						},
					];
		return {
			provider: "zai",
			credentialId: 1,
			accountId: ZAI_ACCOUNT_ID,
			email: EMAIL,
			active: true,
			availableCount: credits.length,
			credits,
		};
	}

	function buildZaiSession(options: { autoRedeem: "unset" | "yes"; acpForm?: boolean; bankedExpiresInMs?: number }) {
		const model = getTestModel("zai");
		authStorage.keys.setRuntime("zai", "test-key");
		vi.spyOn(authStorage.oauth, "identity").mockReturnValue({ accountId: ZAI_ACCOUNT_ID, email: EMAIL });
		vi.spyOn(authStorage.usage, "reports").mockImplementation(async () => [zaiReport()]);
		vi.spyOn(authStorage.resets, "list").mockImplementation(async () => [zaiStatus(options.bankedExpiresInMs)]);
		const claimed: ResetCreditTarget[] = [];
		vi.spyOn(authStorage.resets, "claimOpportunity").mockImplementation(async request => {
			claimed.push(request.target);
			return { ok: true, granted: true, code: "granted" };
		});
		const redeemed: ResetCreditTarget[] = [];
		vi.spyOn(authStorage.resets, "redeem").mockImplementation(async request => {
			redeemed.push(request.target);
			return { ok: true, code: "reset", provider: "zai", email: EMAIL, creditId: request.target.creditId };
		});

		const mock = createMockModel();
		let calls = 0;
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: (requestedModel, context, streamOptions) => {
				calls++;
				if (calls === 1) mock.push({ throw: ZAI_USAGE_LIMIT_ERROR });
				else mock.push({ content: ["recovered after the zai reset pass"], stopReason: "stop" });
				return mock.stream(requestedModel, context, streamOptions);
			},
		});
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.baseDelayMs": 5,
			"retry.maxDelayMs": 100,
			"retry.maxRetries": 1,
			"zaiResets.autoRedeem": options.autoRedeem,
			"claudeResets.autoRedeem": "no",
		});
		settings.setModelRole("default", `${model.provider}/${model.id}`);
		const sessionManager = SessionManager.inMemory();
		managers.push(sessionManager);
		const coordinator = createCodexAutoRedeemCoordinator();
		coordinator.resetLockPath = `${tempDir.path()}/agent.db`;
		const session = new AgentSession({
			agent,
			sessionManager,
			settings,
			modelRegistry,
			codexResetCoordinator: coordinator,
			extensionRunner:
				options.acpForm === undefined
					? undefined
					: new ExtensionRunner([], new ExtensionRuntime(), tempDir.path(), sessionManager, modelRegistry),
			interactivePrompts: options.acpForm,
		});
		sessions.push(session);
		const notices: string[] = [];
		session.subscribe(event => {
			if (event.type === "notice") notices.push(event.message);
		});
		return { session, claimed, redeemed, notices };
	}

	it("never claims an opportunity headlessly while auto-claim is unset", async () => {
		const { session, claimed, notices } = buildZaiSession({ autoRedeem: "unset" });
		mockSchedulerWaitWithClock();

		await session.prompt("trigger a zai usage limit");
		await session.waitForIdle();

		expect(claimed).toEqual([]);
		expect(notices).toContainEqual(expect.stringContaining("auto-claim is unset and no prompt UI is available"));
		expect(session.agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "error" });
	});

	it.each([4 * MINUTE, 90 * MINUTE])(
		"never spends a banked Z.AI reset expiring in %i ms without a prompt UI while auto-claim is unset",
		async bankedExpiresInMs => {
			const { session, claimed, redeemed, notices } = buildZaiSession({ autoRedeem: "unset", bankedExpiresInMs });
			mockSchedulerWaitWithClock();

			await session.prompt("trigger a zai usage limit");
			await session.waitForIdle();

			expect(redeemed).toEqual([]);
			expect(claimed).toEqual([]);
			expect(notices).toContainEqual(expect.stringContaining(NO_UI_NOTICE));
			expect(session.agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "error" });
		},
	);

	it("spends a banked Z.AI reset without prompting when auto-claim is yes", async () => {
		const { session, redeemed } = buildZaiSession({ autoRedeem: "yes", bankedExpiresInMs: 4 * MINUTE });
		mockSchedulerWaitWithClock();

		await session.prompt("trigger a zai usage limit");
		await session.waitForIdle();

		expect(redeemed).toEqual([
			expect.objectContaining({
				provider: "zai",
				credentialId: 1,
				creditId: expect.stringMatching(/^five_hour:\d+$/),
			}),
		]);
	});

	it("claims opportunities without prompting when auto-claim is yes", async () => {
		const { session, claimed } = buildZaiSession({ autoRedeem: "yes" });
		mockSchedulerWaitWithClock();

		await session.prompt("trigger a zai usage limit");
		await session.waitForIdle();

		expect(claimed).toEqual([{ provider: "zai", credentialId: 1, accountId: ZAI_ACCOUNT_ID, email: EMAIL }]);
	});

	it("asks an ACP client with form elicitation before the first claim", async () => {
		const { session, claimed } = buildZaiSession({ autoRedeem: "unset", acpForm: true });
		const elicitations: string[] = [];
		const connection = {
			unstable_createElicitation: async (request: CreateElicitationRequest) => {
				elicitations.push(request.message);
				return { action: "decline" };
			},
		} as unknown as AgentSideConnection;
		await initializeExtensions(session, {
			mode: "rpc",
			reportSendError: () => {},
			reportRuntimeError: () => {},
			uiContext: createAcpExtensionUiContext(connection, () => session.sessionId, {
				elicitation: { form: {} },
			}),
		});
		mockSchedulerWaitWithClock();

		await session.prompt("trigger a zai usage limit");
		await session.waitForIdle();

		expect(elicitations).toEqual([expect.stringContaining("Claim Z.AI coding-plan reset opportunities for")]);
		expect(claimed).toEqual([]);
	});
});
