import { afterEach, expect, it, spyOn, vi } from "bun:test";
import {
	clearChatGPTRegistration,
	saveChatGPTRegistration,
	selectChatGPTRegistration,
} from "@oh-my-pi/pi-ai/oauth/openai-chatgpt-state";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils";
import { RpcModelPicker } from "../src/modes/rpc/rpc-model-picker";
import { sonnet, useSessionHarness } from "./helpers/agent-session-9";

// Switching the active model must be synchronous: it may only use the "is a credential
// configured" pre-flight (`hasConfiguredAuth`), never the async key resolver, which can
// block on a command-backed key program or stall on an OAuth refresh.
const h = useSessionHarness();
afterEach(() => vi.restoreAllMocks());
const to = getBundledModel("anthropic", "claude-sonnet-4-6")!;

function setup(roles: Record<string, string> = {}) {
	const { session, settings } = h.create({ settings: {} });
	for (const role in roles) settings.setModelRole(role, roles[role]);
	return { session, getApiKey: spyOn(h.registry, "getApiKey"), hasAuth: spyOn(h.registry, "hasConfiguredAuth") };
}

it.each(["setModel", "setModelTemporary"] as const)(
	"%s switches via the synchronous auth check, not the resolver",
	async method => {
		const { session, getApiKey, hasAuth } = setup();
		await session[method](to);
		expect(session.model?.id).toBe(to.id);
		if (method === "setModel") expect(hasAuth).toHaveBeenCalled();
		expect(getApiKey).not.toHaveBeenCalled();
	},
);

it("cycles role models without invoking the resolver", async () => {
	const { session, getApiKey } = setup({ default: "anthropic/claude-sonnet-4-5", slow: `anthropic/${to.id}` });
	const result = await session.cycleRoleModels(["default", "slow"]);
	expect(result?.role).toBe("slow");
	expect(result?.model.id).toBe(to.id);
	expect(session.model?.id).toBe(to.id);
	expect(getApiKey).not.toHaveBeenCalled();
});
it("updates scoped RPC picker rows when session availability changes", () => {
	const { session } = setup();
	const model = sonnet();
	const image = { ...model, provider: "runner", id: "image-model", kind: "image" as const };
	let connected = true;
	const available = spyOn(h.registry, "getAvailable").mockImplementation(() => (connected ? [model, image] : [image]));
	try {
		session.setScopedModels([{ model }]);
		const picker = new RpcModelPicker(session);
		expect(picker.query("", 100).rows.map(row => row.id)).toEqual([model.id]);
		connected = false;
		expect(picker.query("", 100).rows).toEqual([]);
	} finally {
		available.mockRestore();
	}
});

it("rejects the switch synchronously when no credential is configured, without calling the resolver", async () => {
	const { session, getApiKey, hasAuth } = setup();
	hasAuth.mockReturnValue(false);
	await expect(session.setModel(to)).rejects.toThrow(/No API key/);
	expect(session.model?.id).toBe(sonnet().id);
	expect(getApiKey).not.toHaveBeenCalled();
});

it.each(["setModel", "setModelTemporary"] as const)(
	"%s accepts the active provider session's pinned account without a default registration",
	async method => {
		const previousAgentDir = getAgentDir();
		setAgentDir(h.dir.path());
		try {
			const provider = "openai-chatgpt";
			const model = getBundledModel(provider, "gpt-6.2-sol")!;
			const credential = {
				type: "oauth" as const,
				access: "access-a",
				refresh: "refresh-a",
				expires: Date.now() + 3_600_000,
				issuer: "https://auth.openai.com",
				subject: "account-a",
				clientId: "client-a",
			};
			await h.auth.credentials.set(provider, [credential]);
			await saveChatGPTRegistration(credential);
			await selectChatGPTRegistration(credential);
			const { session } = h.create({ providerSessionId: "pinned-provider-session" });
			const account = h.auth.oauth.accounts(provider, session.sessionId)[0];
			expect(h.auth.sessions.pin(provider, session.sessionId, account.credentialId)).toBe(true);
			await clearChatGPTRegistration(credential);
			expect(h.auth.keys.source(provider)).toBeUndefined();
			expect(
				session
					.getAvailableModels()
					.some(candidate => candidate.provider === provider && candidate.id === model.id),
			).toBe(true);
			expect(
				new RpcModelPicker(session)
					.query(model.id, 100)
					.rows.some(row => row.provider === provider && row.id === model.id),
			).toBe(true);
			await session[method](model);
			expect(session.model?.id).toBe(model.id);
			expect(session.model?.provider).toBe(provider);
		} finally {
			setAgentDir(previousAgentDir);
		}
	},
);

it("cycles available and role models using the active registration after the selected profile logs out", async () => {
	const previousAgentDir = getAgentDir();
	setAgentDir(h.dir.path());
	try {
		const provider = "openai-chatgpt";
		const target = getBundledModel(provider, "gpt-6.2-sol")!;
		const credential = {
			type: "oauth" as const,
			access: "access-a",
			refresh: "refresh-a",
			expires: Date.now() + 3_600_000,
			issuer: "https://auth.openai.com",
			subject: "account-a",
			clientId: "client-a",
		};
		const other = {
			...credential,
			access: "access-b",
			refresh: "refresh-b",
			subject: "account-b",
			clientId: "client-b",
		};
		await h.auth.credentials.set(provider, [credential, other]);
		await saveChatGPTRegistration(credential);
		await saveChatGPTRegistration(other);
		await selectChatGPTRegistration(credential);
		const { session, settings } = h.create({ providerSessionId: "cycle-pinned-session" });
		const account = h.auth.oauth.accounts(provider, session.sessionId)[0];
		expect(h.auth.sessions.pin(provider, session.sessionId, account.credentialId)).toBe(true);
		await selectChatGPTRegistration(other);
		await clearChatGPTRegistration(other);
		settings.setModelRole("slow", `${provider}/${target.id}`);
		expect(session.getRoleModelCycle(["slow"])?.models[0]?.model.id).toBe(target.id);
		await session.applyAgentModelChange({ kind: "task", patterns: [`${provider}/${target.id}`] });
		expect(session.model?.id).toBe(target.id);
		const available = h.registry.getAvailable(undefined, session.sessionId);
		const current = available.findIndex(
			candidate => candidate.provider === session.model?.provider && candidate.id === session.model?.id,
		);
		const targetIndex = available.findIndex(
			candidate => candidate.provider === provider && candidate.id === target.id,
		);
		expect(targetIndex).toBeGreaterThanOrEqual(0);
		const previous = available[(targetIndex - 1 + available.length) % available.length]!;
		if (current !== (targetIndex - 1 + available.length) % available.length) await session.setModel(previous);
		expect((await session.cycleModel())?.model.id).toBe(target.id);
	} finally {
		setAgentDir(previousAgentDir);
	}
});
