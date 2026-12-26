/** The requests behind one review: which model gets them, and which one answers when a provider is slow or fails. */
import { expect, it, vi } from "bun:test";
import { AuthStorage, type TextContent } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockHandler, type MockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import type { Api, Model } from "@oh-my-pi/pi-catalog/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createGuardModel, type GuardModelDeps, reviewMessages } from "@oh-my-pi/pi-coding-agent/guard/model";

registerMockApi();

const overloaded: MockHandler = { stopReason: "error", errorMessage: "503 Service Unavailable" };

const nameOf = ({ provider, id }: MockModel) => `${provider}/${id}`;

/** Asks for a review by the models of `roles`, or by the session's own. */
async function reviewer(roles: Record<string, MockModel>, deps: Partial<GuardModelDeps> = {}) {
	const models = Object.values(roles);
	const auth = await AuthStorage.create(":memory:");
	for (const { provider } of models) auth.keys.setRuntime(provider, `${provider}-key`);
	const registry = new ModelRegistry(auth, "/nonexistent/guard-models.yml");
	vi.spyOn(registry, "getAvailable").mockReturnValue(models);
	const { session, ...set } = roles;
	const modelRoles = Object.fromEntries(Object.entries(set).map(([role, model]) => [role, nameOf(model)]));
	const guard = createGuardModel({
		settings: Settings.isolated({ modelRoles }),
		registry,
		sessionModel: () => session,
		sessionId: () => "session",
		usageLedger: () => undefined,
		...deps,
	});
	return (signal = new AbortController().signal) =>
		guard.complete({ system: "Judge.", history: ["The task.", "A step."], request: "An action." }, signal);
}

const says = (text: string, delayMs = 0) => ({ content: [text], delayMs });
const fails = (error: string): MockHandler => ({ throw: error, delayMs: 40 });

it("waits for a slow answer without asking again", async () => {
	const model = createMockModel({ responses: [says("one", 60), says("two")] });
	expect((await (await reviewer({ guard: model }))()).text).toBe("one");
	expect(model.calls).toHaveLength(1);
});

it.each<[string, MockHandler[], MockHandler[], string[]]>([
	["the same model again after a passing error", [overloaded, says("ok")], [], ["guard", "guard"]],
	["the session's model after a lasting one", [fails("400 bad request")], [says("ok")], ["guard", "session"]],
])("asks %s", async (_name, first, second, asked) => {
	const roles = {
		guard: createMockModel({ provider: "test-guard", responses: first }),
		session: createMockModel({ provider: "test-session", responses: second }),
	};
	expect((await (await reviewer(roles))()).text).toBe("ok");
	expect(Object.entries(roles).flatMap(([name, { calls }]) => calls.map(() => name))).toEqual(asked);
});

it("fails with the last error when every model fails", async () => {
	const ask = await reviewer({
		guard: createMockModel({ provider: "test-guard", responses: [fails("400 one")] }),
		session: createMockModel({ provider: "test-session", responses: [fails("400 two")] }),
	});
	await expect(ask()).rejects.toThrow("400 two");
});

it("cancels an unanswered request with the review, even when an answer still comes", async () => {
	const asked = Promise.withResolvers<void>();
	const late = Promise.withResolvers<{ content: string[] }>();
	const model = createMockModel({
		responses: [
			() => {
				asked.resolve();
				return late.promise;
			},
		],
	});
	const cancel = new AbortController();
	const reply = (await reviewer({ guard: model }))(cancel.signal);
	await asked.promise;
	cancel.abort(new Error("review cancelled"));
	expect(model.calls[0].options?.signal?.aborted).toBe(true);
	late.resolve({ content: ["allow"] });
	await expect(reply).rejects.toThrow("review cancelled");
	expect(model.calls).toHaveLength(1);
});

it.each([
	["guard", ["session", "judge", "guard"]],
	["judge", ["session", "judge"]],
	["session", ["session"]],
])("asks the %s model when the roles set are %p, with that provider's own credentials", async (expected, names) => {
	const model = (name: string) => createMockModel({ provider: `test-${name}`, responses: [says(name)] });
	const roles = Object.fromEntries(names.map(name => [name, model(name)]));
	const { provider, calls } = roles[expected];
	const ask = await reviewer(roles, { metadataResolver: provider => ({ provider }) });
	expect(await ask()).toEqual({ text: expected, model: nameOf(roles[expected]) });
	const messages = [["The task.", "A step."], ["An action."]].map(texts => ({
		role: "user",
		content: texts.map(text => ({ type: "text", text })),
	}));
	expect(calls[0].context).toMatchObject({ systemPrompt: ["Judge."], messages });
	const credentials = { apiKey: `${provider}-key`, sessionId: "session", metadata: { provider } };
	expect(calls[0].options).toMatchObject({ ...credentials, preferWebsockets: false });
});

it.each<[string, Api, string[][]]>([
	["Claude", "anthropic-messages", [["The task.", "A step."], ["An action."]]],
	["OpenAI", "openai-codex-responses", [["The task.", "A step."], ["An action."]]],
	["a local server", "openai-completions", [["The task.", "A step.", "An action."]]],
])("sends %s the history where its cache can reuse it", (_name, api, expected) => {
	const request = { system: "Judge.", history: ["The task.", "A step."], request: "An action." };
	const messages = reviewMessages({ api } as Model, request);
	expect(messages.map(({ content }) => (content as TextContent[]).map(({ text }) => text))).toEqual(expected);
});
