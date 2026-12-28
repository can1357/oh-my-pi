import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { ResetCreditTarget, UsageReport } from "@oh-my-pi/pi-ai";
import * as envApiKey from "@oh-my-pi/pi-ai/env-api-key";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionUIDialogOptions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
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

describe("Codex saved-reset consent", () => {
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
		return { session, coordinator, targets, notices };
	}

	/** One saved reset at a fixed expiry, as every process sees it; `available` drops when it is gone. */
	function bankCredit(expiresInMs: number): { available: number } {
		const expiresAt = new Date(Date.now() + expiresInMs).toISOString();
		const bank = { available: 1 };
		vi.spyOn(authStorage.resets, "list").mockImplementation(async request =>
			request?.provider !== "openai-codex"
				? []
				: [
						{
							provider: "openai-codex",
							credentialId: 1,
							accountId: ACCOUNT_ID,
							email: EMAIL,
							active: true,
							availableCount: bank.available,
							credits: bank.available > 0 ? [{ id: "credit-1", status: "available", expiresAt }] : [],
						},
					],
		);
		return bank;
	}

	/** A session of its own omp process (own coordinator, shared lock files) whose prompts wait for `answer`. */
	function buildPromptingSession() {
		const built = buildSession(4 * MINUTE, true);
		const runner = built.session.extensionRunner!;
		const asked: { answer: (choice: string) => void; closed: boolean }[] = [];
		let opened = Promise.withResolvers<void>();
		vi.spyOn(runner, "hasUI").mockReturnValue(true);
		vi.spyOn(runner, "getUIContext").mockReturnValue(
			Object.create(runner.getUIContext(), {
				select: {
					value: (_question: string, _options: unknown, dialog?: ExtensionUIDialogOptions) => {
						const { promise, resolve } = Promise.withResolvers<string | undefined>();
						const prompt = { answer: resolve as (choice: string) => void, closed: false };
						dialog?.signal?.addEventListener("abort", () => {
							prompt.closed = true;
							resolve(undefined);
						});
						asked.push(prompt);
						opened.resolve();
						return promise;
					},
				},
			}),
		);
		const sweep = async () => {
			built.coordinator.lastSweepAt = 0;
			await built.session.fetchUsageReports();
			return built.coordinator.sweepPromise;
		};
		/** Runs `start` until it opens a prompt; `settled` is what `start` returned. */
		const ask = async (start: () => Promise<void> | undefined = sweep) => {
			opened = Promise.withResolvers<void>();
			const settled = start();
			await opened.promise;
			return { prompt: asked.at(-1)!, settled };
		};
		return { ...built, asked, sweep, ask };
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

	it("closes the prompt when the reset it offers expires", async () => {
		const omp = buildPromptingSession();
		bankCredit(1_000);
		const { prompt, settled } = await omp.ask();
		await settled;
		expect(prompt.closed).toBe(true);
		expect(omp.targets).toEqual([]);
	});

	it("closes and suppresses other processes' prompts once one declines, but asks again there next time", async () => {
		const [first, second, third] = [buildPromptingSession(), buildPromptingSession(), buildPromptingSession()];
		bankCredit(4 * MINUTE);
		const answered = await first.ask();
		const open = await second.ask();

		answered.prompt.answer("Not now");
		await Promise.all([answered.settled, open.settled]);
		expect(open.prompt.closed).toBe(true);

		await third.sweep();
		expect(third.asked).toEqual([]);

		const again = await first.ask();
		again.prompt.answer("Not now");
		await again.settled;
		expect(first.asked).toHaveLength(2);
	});

	it("closes a blocked turn's prompt and resumes the turn once another process spends the reset", async () => {
		mockSchedulerWaitWithClock();
		const spender = buildPromptingSession();
		const blocked = buildPromptingSession();
		bankCredit(4 * MINUTE);
		const turn = await blocked.ask(async () => {
			await blocked.session.prompt("trigger a codex usage limit");
			await blocked.session.waitForIdle();
		});
		const sweep = await spender.ask();

		sweep.prompt.answer("Redeem once");
		await Promise.all([sweep.settled, turn.settled]);
		expect(turn.prompt.closed).toBe(true);
		// The later session's redeem mock records every process's spends.
		expect(blocked.targets).toHaveLength(1);
		expect(blocked.session.agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
	});

	it("spends nothing and says so when the answer lands after the reset expired", async () => {
		const omp = buildPromptingSession();
		// A later credit stays banked, so the live balance alone would let the redeem through.
		bankCredit(4 * MINUTE);
		const { prompt, settled } = await omp.ask();
		const wallNow = Date.now.bind(Date);
		vi.spyOn(Date, "now").mockImplementation(() => wallNow() + 5 * MINUTE);
		prompt.answer("Redeem once");
		await settled;
		expect(omp.targets).toEqual([]);
		expect(omp.notices).toEqual([expect.stringContaining("expired before it was redeemed")]);
	});

	it("tells the user when the reset they chose to redeem is already gone", async () => {
		const omp = buildPromptingSession();
		const bank = bankCredit(4 * MINUTE);
		const { prompt, settled } = await omp.ask();
		bank.available = 0;
		prompt.answer("Redeem once");
		await settled;
		expect(omp.targets).toEqual([]);
		expect(omp.notices).toEqual([expect.stringContaining("already gone")]);
	});
});
