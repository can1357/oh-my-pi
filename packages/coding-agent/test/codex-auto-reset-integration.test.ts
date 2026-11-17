import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { ResetCreditTarget, UsageReport } from "@oh-my-pi/pi-ai";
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
const DAY = 24 * HOUR;
const CODEX_USAGE_LIMIT_ERROR =
	'429 {"type":"error","error":{"type":"rate_limit_error","message":"usage_limit_reached"}} retry-after-ms=259200000';
const NO_UI_NOTICE = "auto-redeem is unset and no prompt UI is available";

/** A weekly-exhausted, limit-reached Codex account. */
function codexReport(accountId = ACCOUNT_ID): UsageReport {
	const now = Date.now();
	const scope = { provider: "openai-codex", accountId };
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
		metadata: { accountId, email: EMAIL, limitReached: true },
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
		tempDir = TempDir.createSync("@pi-codex-reset-");
	});

	afterEach(async () => {
		for (const session of sessions.splice(0).reverse()) await session.dispose();
		for (const manager of managers.splice(0).reverse()) await manager.close();
		authStorage.setAccountPolicies({ accountPolicies: [], defaultReservePct: 10 });
		tempDir.removeSync();
		vi.restoreAllMocks();
	});

	afterAll(() => authStorage.close());

	/**
	 * Session whose first turn hits a Codex usage limit on the first of `accounts`, each holding one saved
	 * reset; `acpForm` builds it the way ACP does.
	 */
	function buildSession(
		creditExpiresInMs: number,
		acpForm?: boolean,
		{
			accounts = [{ accountId: ACCOUNT_ID, credentialId: 1 }],
			settings: extraSettings,
		}: { accounts?: { accountId: string; credentialId: number }[]; settings?: Record<string, unknown> } = {},
	) {
		const model = getTestModel("openai-codex", candidate => !candidate.id.includes("-spark"));
		const [active] = accounts;
		authStorage.keys.setRuntime("openai-codex", "test-key");
		vi.spyOn(authStorage.oauth, "identity").mockReturnValue({ accountId: active.accountId, email: EMAIL });
		vi.spyOn(authStorage.usage, "reports").mockImplementation(async () =>
			accounts.map(account => codexReport(account.accountId)),
		);
		vi.spyOn(authStorage.resets, "list").mockImplementation(async () =>
			accounts.map(account => ({
				provider: "openai-codex",
				credentialId: account.credentialId,
				accountId: account.accountId,
				email: EMAIL,
				active: account === active,
				availableCount: 1,
				credits: [
					{
						id: `credit-${account.credentialId}`,
						status: "available",
						expiresAt: new Date(Date.now() + creditExpiresInMs).toISOString(),
					},
				],
			})),
		);
		// The runtime key hides stored OAuth rows; account policies match the accounts the listing names.
		vi.spyOn(authStorage.oauth, "accounts").mockImplementation(() =>
			accounts.map((account, position) => ({
				position,
				credentialId: account.credentialId,
				accountId: account.accountId,
				email: EMAIL,
				active: account === active,
			})),
		);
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
			...extraSettings,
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

	it.each(["no", "yes"])(
		"spends only the account whose policy consents while codexResets.autoRedeemWeekly is %s",
		async providerMode => {
			authStorage.setAccountPolicies({
				accountPolicies: [
					{ provider: "openai-codex", account: { accountId: "acct-pro" }, autoRedeemWeekly: "no" },
					{ provider: "openai-codex", account: { accountId: "acct-team" }, autoRedeemWeekly: "yes" },
				],
				defaultReservePct: 10,
			});
			const { session, targets, notices } = buildSession(DAY, undefined, {
				accounts: [
					{ accountId: "acct-pro", credentialId: 1 },
					{ accountId: "acct-team", credentialId: 2 },
				],
				settings: { "codexResets.autoRedeem5h": providerMode, "codexResets.autoRedeemWeekly": providerMode },
			});
			await trigger(session);
			expect(targets.map(target => target.credentialId)).toEqual([2]);
			expect(notices).not.toContainEqual(expect.stringContaining("auto-redeem is unset"));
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
