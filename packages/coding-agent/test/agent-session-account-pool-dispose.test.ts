import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { SessionAccountPoolScope } from "@oh-my-pi/pi-coding-agent/config/account-pools";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { assistantMessage, sonnet, useSessionHarness } from "./helpers/agent-session-9";

const PROVIDER_SESSION_ID = "pooled-provider-session";
// An unrestricted session resolves the runtime key; a pooled one never does.
const h = useSessionHarness({ anthropic: "runtime-key" });
const resolvedKey = () => h.auth.keys.get("anthropic", PROVIDER_SESSION_ID);

beforeEach(async () => {
	await h.auth.credentials.set(
		"anthropic",
		["a", "b", "c"].map(suffix => ({
			type: "oauth" as const,
			access: `access-${suffix}`,
			refresh: `refresh-${suffix}`,
			expires: Date.now() + 60 * 60_000,
			accountId: `account-${suffix}`,
			email: `${suffix}@example.com`,
			orgId: `org-${suffix}`,
		})),
	);
});

afterEach(() => {
	AsyncJobManager.resetForTests();
	vi.restoreAllMocks();
});

/**
 * A session pooled to account c. With `stallUntil`, its `message_end` handler holds dispose past its
 * deadline until that promise resolves; `released` resolves once the session released its pool scope.
 */
async function createPooledSession(
	stallUntil?: Promise<void>,
): Promise<{ session: AgentSession; released: Promise<void> }> {
	const sessionManager = SessionManager.inMemory(h.dir.path());
	const accountPoolScope = new SessionAccountPoolScope(
		h.auth,
		{ anthropic: ["email:c@example.com|org:org-c"] },
		PROVIDER_SESSION_ID,
	);
	const modelRegistry = accountPoolScope.registry(h.registry);
	const reached = Promise.withResolvers<void>();
	const extensionRunner = stallUntil
		? await h.extensions(
				pi => {
					pi.on("message_end", async () => {
						reached.resolve();
						await stallUntil;
					});
				},
				sessionManager,
				modelRegistry,
			)
		: undefined;
	const { session } = h.create({
		sessionManager,
		settings: {},
		modelRegistry,
		agentId: "Main",
		extensionRunner,
		providerSessionId: PROVIDER_SESSION_ID,
		accountPoolScope,
	});
	const released = Promise.withResolvers<void>();
	const release = accountPoolScope.release.bind(accountPoolScope);
	vi.spyOn(accountPoolScope, "release").mockImplementation(() => {
		release();
		released.resolve();
	});
	if (stallUntil) {
		session.agent.emitExternalEvent({
			type: "message_end",
			message: assistantMessage(sonnet(), [{ type: "text", text: "done" }]),
		});
		await reached.promise;
	}
	return { session, released: released.promise };
}

it("lifts the pool once a run that outlived the deadline settles", async () => {
	const release = Promise.withResolvers<void>();
	const { session, released } = await createPooledSession(release.promise);
	await session.dispose({ drainTimeoutMs: 20 });
	// The unsettled run may still resolve keys, so the pool stays for now.
	expect(await resolvedKey()).toBe("access-c");

	release.resolve();
	await released;
	expect(await resolvedKey()).toBe("runtime-key");
});

it("keeps the pool a revival installed on the same provider session id", async () => {
	const release = Promise.withResolvers<void>();
	const { session, released } = await createPooledSession(release.promise);
	await session.dispose({ drainTimeoutMs: 20 });

	const { session: revived } = await createPooledSession();
	release.resolve();
	await released;
	// The late release holds the timed-out session's lease, not the revival's.
	expect(await resolvedKey()).toBe("access-c");

	await revived.dispose();
	expect(await resolvedKey()).toBe("runtime-key");
});
