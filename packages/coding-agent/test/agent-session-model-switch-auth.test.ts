import { afterEach, expect, it, spyOn, vi } from "bun:test";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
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

it("rejects the switch synchronously when no credential is configured, without calling the resolver", async () => {
	const { session, getApiKey, hasAuth } = setup();
	hasAuth.mockReturnValue(false);
	await expect(session.setModel(to)).rejects.toThrow(/No API key/);
	expect(session.model?.id).toBe(sonnet().id);
	expect(getApiKey).not.toHaveBeenCalled();
});
