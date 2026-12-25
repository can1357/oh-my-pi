import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type {
	ResetCreditAccountStatus,
	ResetCreditTarget,
	SessionRestrictionLease,
	UsageReport,
	UsageResetCredit,
} from "@oh-my-pi/pi-ai";
import * as envApiKey from "@oh-my-pi/pi-ai/env-api-key";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { runUsageCommand } from "@oh-my-pi/pi-coding-agent/cli/usage-cli";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	type CodexAutoRedeemCoordinator,
	createCodexAutoRedeemCoordinator,
} from "@oh-my-pi/pi-coding-agent/session/codex-auto-reset";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { resetWindowModes } from "@oh-my-pi/pi-coding-agent/session/settings";
import { __resetDirsFromEnvForTests, logger, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";

const ACCOUNT_ID = "claude-account";
const EMAIL = "claude@example.com";
const ORG_ID = "11111111-1111-4111-8111-111111111111";
const CREDENTIAL_ID = 7;
const HOUR = 3_600_000;
const POOL_KEY = `email:${EMAIL}|org:${ORG_ID}`;
const CLAUDE_USAGE_LIMIT_ERROR =
	'429 {"type":"error","error":{"type":"rate_limit_error","message":"usage_limit_reached"}} retry-after-ms=259200000';
const TARGET: ResetCreditTarget = {
	provider: "anthropic",
	credentialId: CREDENTIAL_ID,
	creditId: "cedar-grant-1",
	accountId: ACCOUNT_ID,
	email: EMAIL,
	orgId: ORG_ID,
};

function claudeReport(weeklyUsed: number, weeklyResetsInMs = 3 * 24 * HOUR): UsageReport {
	const now = Date.now();
	const limit = (windowId: string, label: string, durationMs: number, resetsAt: number, usedFraction: number) => ({
		id: `anthropic:${windowId}`,
		label: `Claude ${label}`,
		scope: { provider: "anthropic", shared: true, windowId },
		window: { id: windowId, label, durationMs, resetsAt },
		amount: { usedFraction, unit: "percent" as const },
	});
	return {
		provider: "anthropic",
		fetchedAt: now,
		limits: [
			limit("5h", "5 Hour", 5 * HOUR, now + 2 * HOUR, 0.5),
			limit("7d", "7 Day", 7 * 24 * HOUR, now + weeklyResetsInMs, weeklyUsed),
		],
		metadata: { accountId: ACCOUNT_ID, email: EMAIL, orgId: ORG_ID },
	};
}

/** The account's live reset listing; `requiresLimit` grants restore an exhausted weekly window. */
function claudeStatus(requiresLimit: boolean, expiresInMs = 2 * HOUR): ResetCreditAccountStatus {
	return {
		provider: "anthropic",
		credentialId: CREDENTIAL_ID,
		report: claudeReport(requiresLimit ? 1 : 0.5),
		accountId: ACCOUNT_ID,
		email: EMAIL,
		orgId: ORG_ID,
		active: true,
		availableCount: 1,
		redeemableCount: 1,
		eligible: true,
		nextCreditId: "cedar-grant-1",
		credits: [
			{
				id: "cedar-grant-1",
				title: "Claude saved reset",
				program: "cedar_ember",
				remainingCount: 1,
				usable: true,
				requiresLimit,
				clears: ["anthropic:7d"],
				blocking: requiresLimit ? ["anthropic:7d"] : [],
				usedFractions: { "anthropic:7d": requiresLimit ? 1 : 0.5 },
				expiresAt: new Date(Date.now() + expiresInMs).toISOString(),
				status: "available",
			},
		],
	};
}

/** A listing whose account has no reset left to spend. */
function spentStatus(): ResetCreditAccountStatus {
	return { ...claudeStatus(true), availableCount: 0, redeemableCount: 0, eligible: false };
}

/** The usage report as the broker or local usage fetch hands it over, carrying the account's reset inventory. */
function withInventory(report: UsageReport, status: ResetCreditAccountStatus): UsageReport {
	const { availableCount, redeemableCount, eligible, nextCreditId, credits } = status;
	return { ...report, resetCredits: { availableCount, redeemableCount, eligible, nextCreditId, credits } };
}

const lastMessage = (session: AgentSession) => session.agent.state.messages.at(-1);
const expectEnded = (session: AgentSession, stopReason: "stop" | "error") =>
	expect(lastMessage(session)).toMatchObject({ role: "assistant", stopReason });

interface SessionOptions {
	report?: UsageReport | null;
	status?: ResetCreditAccountStatus;
	/** Quota-blocked until a reset restores it; otherwise the model answers at once. */
	blocked?: boolean;
	withExtensionRunner?: boolean;
	transientFailures?: number;
	listFailures?: number;
	maxDelayMs?: number;
	quota?: { restored: boolean };
	autoRedeem?: "unset" | "yes" | "no";
	salvageHorizonHours?: number;
	askAgainMinutes?: number;
	keepCredits?: number;
	/** Answers the auto-redeem consent prompt; without it the session has no prompt UI. */
	consent?: () => Promise<string | undefined>;
	/** Shares another session's coordinator, as sessions of one process do. */
	coordinator?: CodexAutoRedeemCoordinator;
}

describe("Claude saved-reset trigger integration", () => {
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
		tempDir = TempDir.createSync("pi-claude-reset-");
	});

	afterEach(async () => {
		for (const session of sessions.splice(0).reverse()) await session.dispose();
		for (const manager of managers.splice(0).reverse()) await manager.close();
		tempDir.removeSync();
		vi.restoreAllMocks();
	});

	afterAll(() => {
		authStorage.close();
	});

	/** A session over one stored Claude account; by default quota-blocked with a live listing and no usage report. */
	function buildSession(options: SessionOptions = {}) {
		const { report = null, status = claudeStatus(true), blocked = true } = options;
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled anthropic/claude-sonnet-4-5 to exist");
		authStorage.keys.setRuntime("anthropic", "test-key");
		vi.spyOn(authStorage.oauth, "identity").mockReturnValue({ accountId: ACCOUNT_ID, email: EMAIL, orgId: ORG_ID });
		vi.spyOn(authStorage.oauth, "accounts").mockReturnValue([
			{ position: 0, credentialId: CREDENTIAL_ID, accountId: ACCOUNT_ID, email: EMAIL, orgId: ORG_ID, active: true },
		]);
		vi.spyOn(authStorage.usage, "reports").mockImplementation(async () => report && [report]);
		let listAttempts = 0;
		vi.spyOn(authStorage.resets, "list").mockImplementation(async request => {
			if (request?.provider !== "anthropic") return [];
			listAttempts++;
			return [
				listAttempts <= (options.listFailures ?? 0)
					? { ...status, report: undefined, error: "Rate limited", retryAfterMs: 0 }
					: status,
			];
		});
		const targets: ResetCreditTarget[] = [];
		const quota = options.quota ?? { restored: !blocked };
		vi.spyOn(authStorage.resets, "redeem").mockImplementation(async request => {
			targets.push(request.target);
			quota.restored = true;
			return { ...TARGET, ok: true, code: "reset", cleared: ["anthropic:7d"] };
		});

		const mock = createMockModel();
		let calls = 0;
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: (requestedModel, context, streamOptions) => {
				calls++;
				const transientFailures = options.transientFailures ?? 0;
				if (calls <= transientFailures) mock.push({ throw: "503 Service unavailable" });
				else if (blocked && (calls === transientFailures + 1 || !quota.restored)) {
					mock.push({ throw: CLAUDE_USAGE_LIMIT_ERROR });
				} else mock.push({ content: ["recovered after Claude reset"], stopReason: "stop" });
				return mock.stream(requestedModel, context, streamOptions);
			},
		});
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.baseDelayMs": 5,
			"retry.maxDelayMs": options.maxDelayMs ?? 100,
			"retry.maxRetries": 1,
			"codexResets.autoRedeem": "no",
			"claudeResets.autoRedeem": options.autoRedeem ?? "yes",
			"claudeResets.salvageHorizonHours": options.salvageHorizonHours ?? 12,
			"claudeResets.keepCredits": options.keepCredits ?? 0,
			...(options.askAgainMinutes === undefined ? {} : { "claudeResets.askAgainMinutes": options.askAgainMinutes }),
		});
		settings.setModelRole("default", `${model.provider}/${model.id}`);
		const sessionManager = SessionManager.inMemory();
		managers.push(sessionManager);
		let coordinator = options.coordinator;
		if (!coordinator) {
			coordinator = createCodexAutoRedeemCoordinator();
			coordinator.resetLockPath = `${tempDir.path()}/auth.db`;
		}
		let extensionRunner: ExtensionRunner | undefined;
		if (options.consent || options.withExtensionRunner) {
			extensionRunner = new ExtensionRunner(
				[],
				new ExtensionRuntime(),
				tempDir.path(),
				sessionManager,
				modelRegistry,
			);
		}
		if (extensionRunner && options.consent) {
			vi.spyOn(extensionRunner, "hasUI").mockReturnValue(true);
			vi.spyOn(extensionRunner.getUIContext(), "select").mockImplementation(options.consent);
		}
		const session = new AgentSession({
			agent,
			sessionManager,
			settings,
			modelRegistry,
			codexResetCoordinator: coordinator,
			extensionRunner,
		});
		sessions.push(session);
		const run = async (text: string) => {
			await session.prompt(text);
			await session.waitForIdle();
		};
		const sweep = async () => {
			await session.fetchUsageReports();
			await coordinator.sweepPromise;
		};
		return { session, coordinator, targets, run, sweep, modelCalls: () => calls, listCalls: () => listAttempts };
	}

	/**
	 * Stores the session's account and one outside its pool, pools the session to
	 * its own, and lists both as blocked with a saved reset. The outside account's
	 * weekly wall clears in `outsideWaitMs` and its reset is far from expiry, so
	 * only a restore could spend it.
	 */
	async function poolToSessionAccount(session: AgentSession, outsideWaitMs = 3 * 24 * HOUR) {
		const outsideIdentity = { accountId: "claude-excluded", email: "excluded@example.com", orgId: "org-excluded" };
		await authStorage.credentials.set(
			"anthropic",
			[{ accountId: ACCOUNT_ID, email: EMAIL, orgId: ORG_ID }, outsideIdentity].map(identity => ({
				type: "oauth" as const,
				access: `access-${identity.accountId}`,
				refresh: `refresh-${identity.accountId}`,
				expires: Date.now() + HOUR,
				...identity,
			})),
		);
		const [pooled, outside] = authStorage.credentials.list("anthropic");
		if (!pooled || !outside) throw new Error("expected stored accounts");
		const outsideStatus: ResetCreditAccountStatus = {
			...claudeStatus(true, 20 * 24 * HOUR),
			...outsideIdentity,
			credentialId: outside.id,
			active: false,
			availableCount: 2,
			report: { ...claudeReport(1, outsideWaitMs), metadata: outsideIdentity },
		};
		vi.spyOn(authStorage.resets, "list").mockImplementation(async () => [
			{ ...claudeStatus(true), credentialId: pooled.id },
			outsideStatus,
		]);
		const lease = authStorage.sessions.restrict("anthropic", session.sessionId, [POOL_KEY]);
		return {
			pooledId: pooled.id,
			outsideId: outside.id,
			release: async () => {
				authStorage.sessions.unrestrict("anthropic", session.sessionId, lease);
				await authStorage.credentials.remove("anthropic");
			},
		};
	}

	/** Records each redeemed credential and restores the quota it serves. */
	function recordSpends(quotaFor: (credentialId: number) => { restored: boolean } | undefined): number[] {
		const spent: number[] = [];
		vi.spyOn(authStorage.resets, "redeem").mockImplementation(async request => {
			spent.push(request.target.credentialId);
			const quota = quotaFor(request.target.credentialId);
			if (quota) quota.restored = true;
			return {
				ok: true,
				code: "reset",
				provider: "anthropic",
				creditId: "cedar-grant-1",
				cleared: ["anthropic:7d"],
			};
		});
		return spent;
	}

	/**
	 * Prompts `runner` and, once its blocked pass is listing resets, `joiner`,
	 * which finds that pass in flight; the listing answers only after it has.
	 */
	async function promptJoined(
		runner: AgentSession,
		joiner: AgentSession,
		coordinator: CodexAutoRedeemCoordinator,
	): Promise<void> {
		const statuses = await authStorage.resets.list({ provider: "anthropic" });
		const listing = Promise.withResolvers<void>();
		const joined = Promise.withResolvers<void>();
		vi.spyOn(authStorage.resets, "list").mockImplementation(async () => {
			listing.resolve();
			await joined.promise;
			return statuses;
		});
		const inFlight = coordinator.inFlightByAccount;
		const get = inFlight.get.bind(inFlight);
		vi.spyOn(inFlight, "get").mockImplementation(key => {
			const pass = get(key);
			if (pass) joined.resolve();
			return pass;
		});
		const running = runner.prompt("run the blocked pass");
		await listing.promise;
		await Promise.all([running, joiner.prompt("join the blocked pass")]);
		await Promise.all([runner.waitForIdle(), joiner.waitForIdle()]);
	}

	/** Empties the session's pool while the first pending attempt marker is written; returns that lease. */
	function emptyPoolOnPendingMarker(session: AgentSession): () => SessionRestrictionLease | undefined {
		const write = Bun.write.bind(Bun);
		let replaced: SessionRestrictionLease | undefined;
		vi.spyOn(Bun, "write").mockImplementation(async (destination, input) => {
			// Only the reset lock files are written here, always as text.
			const written = await write(destination as string, input as string);
			if (!replaced && typeof input === "string" && input.startsWith("pending:")) {
				replaced = authStorage.sessions.restrict("anthropic", session.sessionId, []);
			}
			return written;
		});
		return () => replaced;
	}

	it("redeems the exact live Cedar grant on a blocked retry and immediately recovers", async () => {
		const { session, targets, run } = buildSession({ report: claudeReport(1) });
		mockSchedulerWaitWithClock();
		const info = vi.spyOn(logger, "info");

		await run("trigger a Claude usage limit");

		expect(targets).toEqual([TARGET]);
		expect(lastMessage(session)).toMatchObject({
			role: "assistant",
			stopReason: "stop",
			content: [{ type: "text", text: "recovered after Claude reset" }],
		});
		expect(info).toHaveBeenCalledWith(
			"reset spend",
			expect.objectContaining({
				provider: "anthropic",
				credentialId: CREDENTIAL_ID,
				creditId: "cedar-grant-1",
				trigger: "blocked",
				reason: "blocked-account",
				code: "reset",
			}),
		);
	});

	it("tells the user why it held the account's wider reset while it restores another account", async () => {
		const farExpiry = new Date(Date.now() + 20 * 24 * HOUR).toISOString();
		/** Blocked by the 5h window only; the weekly window has room. */
		const fiveHourBlocked = (metadata: UsageReport["metadata"]): UsageReport => {
			const report = claudeReport(0.5);
			report.metadata = metadata;
			for (const limit of report.limits) {
				if (limit.id === "anthropic:5h") limit.amount = { usedFraction: 1, unit: "percent" };
			}
			return report;
		};
		const grant = (id: string, clears: string[]): UsageResetCredit => ({
			id,
			title: "Claude saved reset",
			program: "cedar_ember",
			remainingCount: 1,
			usable: true,
			requiresLimit: true,
			clears,
			blocking: ["anthropic:5h"],
			usedFractions: { "anthropic:5h": 1 },
			expiresAt: farExpiry,
			status: "available",
		});
		const held: ResetCreditAccountStatus = {
			...claudeStatus(true),
			report: fiveHourBlocked({ accountId: ACCOUNT_ID, email: EMAIL, orgId: ORG_ID }),
			nextCreditId: "wide-reset",
			credits: [
				grant("wide-reset", ["anthropic:5h", "anthropic:7d"]),
				{ ...grant("five-hour-later", ["anthropic:5h"]), usable: false, status: "unavailable" },
			],
		};
		const other: ResetCreditAccountStatus = {
			...claudeStatus(true),
			credentialId: 22,
			accountId: "claude-other",
			email: "other@example.com",
			orgId: "org-other",
			active: false,
			report: fiveHourBlocked({ accountId: "claude-other", email: "other@example.com", orgId: "org-other" }),
			nextCreditId: "five-hour-reset",
			credits: [grant("five-hour-reset", ["anthropic:5h"])],
		};
		const { session, targets, run } = buildSession({ status: held });
		vi.spyOn(authStorage.resets, "list").mockImplementation(async request =>
			request?.provider === "anthropic" ? [held, other] : [],
		);
		const notices = vi.spyOn(session, "emitNotice");
		mockSchedulerWaitWithClock();

		await run("restore another account while this one's reset is held");

		expect(targets.map(target => target.credentialId)).toEqual([22]);
		expect(notices.mock.calls.some(([, message]) => message.includes(`anthropic/${CREDENTIAL_ID}:wide-reset`))).toBe(
			true,
		);
	});

	it.each([
		{ name: "using live reset evidence when broker usage polling is unavailable", options: {} },
		{ name: "when earlier provider failures consumed the retry budget", options: { transientFailures: 1 } },
		{
			name: "after waiting for throttled reset discovery without retrying the blocked model prematurely",
			options: { listFailures: 1, maxDelayMs: 2_500 },
		},
	])("redeems and continues $name", async ({ options }) => {
		const { session, targets, run } = buildSession(options);
		mockSchedulerWaitWithClock();

		await run("continue through a quota reset");

		expect(targets.map(target => target.credentialId)).toEqual([CREDENTIAL_ID]);
		expectEnded(session, "stop");
	});

	it("never spends the reset of an account outside the session's account pool", async () => {
		// The pooled account holds only the kept reserve; the excluded one has a spare reset.
		const { session, targets, run } = buildSession({ keepCredits: 1 });
		const pool = await poolToSessionAccount(session);
		mockSchedulerWaitWithClock();
		try {
			await run("stay inside the account pool");
		} finally {
			await pool.release();
		}
		expect(targets).toEqual([]);
		expectEnded(session, "error");
	});

	it("drops a planned restore whose account leaves the session's pool before it is spent", async () => {
		let replaced: SessionRestrictionLease | undefined;
		const { session, coordinator, targets, run } = buildSession({
			autoRedeem: "unset",
			// The pool is replaced while the planned restore waits for consent.
			consent: async () => {
				replaced = authStorage.sessions.restrict("anthropic", session.sessionId, []);
				return "Always redeem";
			},
		});
		const pool = await poolToSessionAccount(session);
		mockSchedulerWaitWithClock();
		try {
			await run("lose the pooled account mid-recovery");
		} finally {
			if (replaced) authStorage.sessions.unrestrict("anthropic", session.sessionId, replaced);
			await pool.release();
		}
		expect(replaced).toBeDefined();
		expect(targets).toEqual([]);
		expect(coordinator.attemptedKeys.size).toBe(0);
		expectEnded(session, "error");
	});

	it("drops a restore whose account leaves the session's pool while its attempt is recorded, then retries it", async () => {
		const { session, coordinator, targets, run } = buildSession();
		const pool = await poolToSessionAccount(session);
		mockSchedulerWaitWithClock();
		const replaced = emptyPoolOnPendingMarker(session);
		let repooled: SessionRestrictionLease | undefined;
		try {
			await run("lose the pooled account while recording the attempt");
			expect(replaced()).toBeDefined();
			expect(targets).toEqual([]);
			expect(coordinator.attemptedKeys.size).toBe(0);
			expectEnded(session, "error");

			// Neither the attempt nor its pending marker fences the account once it is pooled again.
			repooled = authStorage.sessions.restrict("anthropic", session.sessionId, [POOL_KEY]);
			await run("recover once the account is pooled again");
		} finally {
			const lease = repooled ?? replaced();
			if (lease) authStorage.sessions.unrestrict("anthropic", session.sessionId, lease);
			await pool.release();
		}
		expect(targets.map(target => target.credentialId)).toEqual([pool.pooledId]);
		expectEnded(session, "stop");
	});

	it("restores an account outside a pooled peer's pool for an unrestricted session that joined its pass", async () => {
		// The shared account holds only the kept reserve; the outside account has a spare reset.
		const openQuota = { restored: false };
		const pooled = buildSession({ keepCredits: 1 });
		const open = buildSession({ keepCredits: 1, quota: openQuota, coordinator: pooled.coordinator });
		const pool = await poolToSessionAccount(pooled.session);
		const spent = recordSpends(credentialId => (credentialId === pool.outsideId ? openQuota : undefined));
		mockSchedulerWaitWithClock();
		try {
			await promptJoined(pooled.session, open.session, pooled.coordinator);
		} finally {
			await pool.release();
		}
		expect(spent).toEqual([pool.outsideId]);
		expectEnded(open.session, "stop");
		expectEnded(pooled.session, "error");
	});

	it("restores the shared account for an unrestricted session that joined a pass whose pool dropped it mid-spend", async () => {
		const openQuota = { restored: false };
		const pooled = buildSession();
		const open = buildSession({ quota: openQuota, coordinator: pooled.coordinator });
		const pool = await poolToSessionAccount(pooled.session);
		// Only the shared account is listed, so planning excludes nothing.
		const listed = await authStorage.resets.list({ provider: "anthropic" });
		vi.spyOn(authStorage.resets, "list").mockResolvedValue(
			listed.filter(status => status.credentialId === pool.pooledId),
		);
		const replaced = emptyPoolOnPendingMarker(pooled.session);
		const spent = recordSpends(credentialId => (credentialId === pool.pooledId ? openQuota : undefined));
		mockSchedulerWaitWithClock();
		try {
			await promptJoined(pooled.session, open.session, pooled.coordinator);
		} finally {
			const lease = replaced();
			if (lease) authStorage.sessions.unrestrict("anthropic", pooled.session.sessionId, lease);
			await pool.release();
		}
		expect(replaced()).toBeDefined();
		expect(spent).toEqual([pool.pooledId]);
		expect(open.modelCalls()).toBe(2);
		expectEnded(open.session, "stop");
		expectEnded(pooled.session, "error");
	});

	it("recovers a pooled session and an unrestricted one with one restore of the account they share", async () => {
		const quota = { restored: false };
		const open = buildSession({ quota });
		const pooled = buildSession({ quota, coordinator: open.coordinator });
		const pool = await poolToSessionAccount(pooled.session, 24 * HOUR);
		const spent = recordSpends(credentialId => (credentialId === pool.pooledId ? quota : undefined));
		mockSchedulerWaitWithClock();
		try {
			await promptJoined(open.session, pooled.session, open.coordinator);
		} finally {
			await pool.release();
		}
		expect(spent).toEqual([pool.pooledId]);
		for (const { session, modelCalls } of [open, pooled]) {
			expect(modelCalls()).toBe(2);
			expectEnded(session, "stop");
		}
	});

	it("cancels reset discovery backoff without spending a credit or resuming the task", async () => {
		const { session, targets } = buildSession({ maxDelayMs: 5_000 });
		const listed = Promise.withResolvers<void>();
		vi.spyOn(authStorage.resets, "list").mockImplementation(async () => {
			listed.resolve();
			return [{ ...claudeStatus(true), report: undefined, error: "Rate limited", retryAfterMs: 1_000 }];
		});

		const prompt = session.prompt("cancel while waiting for reset eligibility");
		await listed.promise;
		await session.abort();
		await prompt;
		await session.waitForIdle();

		expect(targets).toEqual([]);
		expect(session.isRetrying).toBe(false);
		expect(lastMessage(session)).not.toMatchObject({ stopReason: "stop" });
	});

	it("adopts a peer's confirmed reset without spending again or looping on the same marker", async () => {
		const quota = { restored: false };
		const first = buildSession({ quota });
		await first.run("restore the shared account");
		expect(first.targets).toHaveLength(1);

		const peer = buildSession({ status: spentStatus(), quota });
		await peer.run("recover a request issued before the peer reset");
		expect(peer.targets).toEqual([]);
		expectEnded(peer.session, "stop");

		quota.restored = false;
		await peer.run("do not reuse an old reset for a new quota failure");
		expect(peer.targets).toEqual([]);
		expectEnded(peer.session, "error");
	});

	it("does not adopt a peer's reset of an account outside the session's pool", async () => {
		// The shared account holds only the kept reserve, so the unrestricted peer restores the outside account.
		const openQuota = { restored: false };
		const open = buildSession({ keepCredits: 1, quota: openQuota });
		const pooled = buildSession({ keepCredits: 1 });
		const pool = await poolToSessionAccount(pooled.session);
		const spent = recordSpends(credentialId => (credentialId === pool.outsideId ? openQuota : undefined));
		mockSchedulerWaitWithClock();
		try {
			await open.run("restore the outside account");
			await pooled.run("nothing in the pool can be restored");
		} finally {
			await pool.release();
		}
		expect(spent).toEqual([pool.outsideId]);
		expectEnded(open.session, "stop");
		// No retry of the still-blocked pooled account on the outside account's reset marker.
		expect(pooled.modelCalls()).toBe(1);
		expectEnded(pooled.session, "error");
	});

	it("adopts a reset `omp usage reset` just spent instead of spending again", async () => {
		const originalEnv = {
			PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
			OMP_PROFILE: process.env.OMP_PROFILE,
			PI_PROFILE: process.env.PI_PROFILE,
		};
		setAgentDir(tempDir.path());
		try {
			const status = claudeStatus(true);
			const { session, coordinator, targets, run } = buildSession({ status });
			// The production lock root beside agent.db, which the CLI shares.
			coordinator.resetLockPath = undefined;
			vi.spyOn(Settings, "loadReadOnly").mockResolvedValue(Settings.isolated());
			vi.spyOn(sdkModule, "discoverAuthStorage").mockResolvedValue(authStorage);
			// The CLI closes the store it discovered; this one outlives the test.
			vi.spyOn(authStorage, "close").mockImplementation(() => {});
			let stdout = "";
			vi.spyOn(process.stdout, "write").mockImplementation(chunk => {
				stdout += String(chunk);
				return true;
			});
			const info = vi.spyOn(logger, "info");
			await runUsageCommand({ action: "reset", target: `claude/${CREDENTIAL_ID}`, noExtensions: true });
			expect(stdout).toContain("Reset applied");
			expect(targets).toHaveLength(1);
			expect(info).toHaveBeenCalledWith(
				"reset spend",
				expect.objectContaining({ credentialId: CREDENTIAL_ID, trigger: "manual", code: "reset" }),
			);

			Object.assign(status, { availableCount: 0, redeemableCount: 0, eligible: false });
			const revalidate = vi.spyOn(authStorage.credentials, "revalidate");
			await run("recover a request issued before the CLI reset");

			expect(targets).toHaveLength(1);
			expect(revalidate).toHaveBeenCalled();
			expectEnded(session, "stop");
		} finally {
			for (const key in originalEnv) {
				const value = originalEnv[key as keyof typeof originalEnv];
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
			__resetDirsFromEnvForTests();
			// The CLI's ModelRegistry opened `<agentDir>/models.db`; Windows cannot delete it while open.
			closeModelCache();
		}
	});

	describe("usage heartbeat salvage", () => {
		/** A healthy session whose usage report carries `status` as inventory unless told otherwise. */
		const heartbeat = (status: ResetCreditAccountStatus, options: SessionOptions = {}) =>
			buildSession({ report: withInventory(claudeReport(0.5), status), status, blocked: false, ...options });

		it("salvages an expiring early-use Cedar grant exactly once, listing only to confirm it", async () => {
			const { coordinator, targets, sweep, listCalls } = heartbeat(claudeStatus(false));

			await sweep();
			expect(targets).toHaveLength(1);
			coordinator.lastSweepAt = 0;
			await sweep();
			expect(targets).toHaveLength(1);
			expect(listCalls()).toBe(1);
		});

		it("lists no Claude account and salvages nothing when its usage report carries no reset inventory", async () => {
			const { targets, sweep, listCalls } = heartbeat(claudeStatus(false), { report: claudeReport(0.5) });
			await sweep();
			expect(targets).toEqual([]);
			expect(listCalls()).toBe(0);
		});

		it("does not salvage on usage a carried-over inventory recorded before the window rolled over", async () => {
			// A failed reset probe keeps the previous report's inventory, usage figures included.
			const carried = claudeStatus(false);
			carried.credits[0]!.usedFractions = { "anthropic:7d": 0.8 };
			const live = claudeStatus(false);
			live.report = claudeReport(0.01);
			live.credits[0]!.usedFractions = { "anthropic:7d": 0.01 };
			const { targets, sweep, listCalls } = heartbeat(live, { report: withInventory(claudeReport(0.01), carried) });

			await sweep();
			expect(listCalls()).toBe(1);
			expect(targets).toEqual([]);
		});

		it("spends for a credential stored without its organization under the organization its live listing resolves", async () => {
			const status = claudeStatus(false);
			const report = withInventory(claudeReport(0.5), status);
			report.metadata = { accountId: ACCOUNT_ID, email: EMAIL };
			const { coordinator, targets, sweep } = heartbeat(status, { report });
			vi.spyOn(authStorage.oauth, "accounts").mockReturnValue([
				{ position: 0, credentialId: CREDENTIAL_ID, accountId: ACCOUNT_ID, email: EMAIL, active: true },
			]);

			await sweep();
			expect(targets).toEqual([TARGET]);
			expect([...coordinator.lastAttemptAtByAccount.keys()]).toEqual([`anthropic|${ORG_ID}|${CREDENTIAL_ID}`]);
		});

		it.each(["yes", "no", "unset"] as const)(
			"consumes an imminent reset without a prompt UI only when auto-redeem is yes (%s)",
			async autoRedeem => {
				const status = claudeStatus(false, 4 * 60_000);
				status.credits[0]!.usedFractions = { "anthropic:7d": 0 };
				const report = withInventory(claudeReport(0), status);
				status.report = report;
				const { coordinator, targets, sweep } = heartbeat(status, {
					report,
					autoRedeem,
					salvageHorizonHours: 0,
					keepCredits: 1,
				});

				await sweep();
				expect(targets).toEqual(autoRedeem === "yes" ? [TARGET] : []);
				coordinator.lastSweepAt = 0;
				await sweep();
				expect(targets).toHaveLength(autoRedeem === "yes" ? 1 : 0);
			},
		);

		it("does not spend headlessly before independent Claude consent", async () => {
			// Codex being disabled does not enable Claude, and short of a reset about to expire an unset
			// headless session cannot spend silently.
			const { session, coordinator, targets, sweep } = heartbeat(claudeStatus(false), { autoRedeem: "unset" });
			await sweep();
			expect(targets).toHaveLength(0);
			expect(coordinator.attemptedKeys.size).toBe(0);
			expect(resetWindowModes("anthropic", session.settings)).toEqual({
				"5h": "unset",
				weekly: "unset",
				fable: "unset",
			});
		});

		it.each<{ answer?: string; askAgainMinutes?: number; expected: number[] }>([
			{ answer: "Not now", askAgainMinutes: undefined, expected: [0, 61, 121, 176] },
			{ answer: undefined, askAgainMinutes: undefined, expected: [0, 61, 121, 176] },
			{ answer: "Not now", askAgainMinutes: 120, expected: [0, 121, 176] },
			{ answer: "Not now", askAgainMinutes: 0, expected: [0, 5, 59, 61, 119, 121, 126, 174, 176] },
		])(
			"asks again about a declined expiring reset only after the wait, and once in its last 5 minutes (%j)",
			async ({ answer, askAgainMinutes, expected }) => {
				const start = Date.now();
				let now = start;
				vi.spyOn(Date, "now").mockImplementation(() => now);
				const status = claudeStatus(false, 3 * HOUR);
				const report = withInventory(claudeReport(0.5), status);
				status.report = report;
				const asked: number[] = [];
				const { coordinator, targets, sweep } = heartbeat(status, {
					report,
					autoRedeem: "unset",
					askAgainMinutes,
					consent: async () => {
						asked.push((now - start) / 60_000);
						return answer;
					},
				});

				for (const minute of [0, 5, 59, 61, 119, 121, 126, 174, 176, 178]) {
					now = start + minute * 60_000;
					report.fetchedAt = now;
					coordinator.lastSweepAt = 0;
					await sweep();
				}

				expect(asked).toEqual(expected);
				expect(targets).toEqual([]);
			},
		);

		// A block clearing within minBlockedMinutes is planned as an expiring reset, not as a blocked account.
		it.each([
			["days", 72 * HOUR],
			["40 minutes", 40 * 60_000],
		])("still asks on a limit that clears in %s after its expiring reset was declined", async (_, clearsInMs) => {
			const status = claudeStatus(true);
			const report = withInventory(claudeReport(1, clearsInMs), status);
			status.report = report;
			const answers = ["Not now", "Redeem once"];
			const { session, targets, run, sweep } = heartbeat(status, {
				report,
				blocked: true,
				autoRedeem: "unset",
				consent: async () => answers.shift(),
			});
			mockSchedulerWaitWithClock();

			await sweep();
			expect(targets).toEqual([]);
			await run("trigger a Claude usage limit");
			expect(targets).toEqual([TARGET]);
			expectEnded(session, "stop");
		});

		it("still asks before spending an imminent reset when a prompt UI is available", async () => {
			const status = claudeStatus(false, 4 * 60_000);
			const report = withInventory(claudeReport(0.5), status);
			status.report = report;
			const { session, targets, sweep } = heartbeat(status, {
				report,
				withExtensionRunner: true,
				autoRedeem: "unset",
				salvageHorizonHours: 0,
			});
			const questions: string[] = [];
			await initializeExtensions(session, {
				reportSendError: () => {},
				reportRuntimeError: () => {},
				uiContext: Object.create(session.extensionRunner!.getUIContext(), {
					select: {
						value: async (question: string) => {
							questions.push(question);
							return "Never redeem";
						},
					},
				}),
			});

			await sweep();
			expect(questions).toEqual([expect.stringContaining("Spend a saved Claude rate-limit reset?")]);
			expect(targets).toEqual([]);
		});
	});
});
