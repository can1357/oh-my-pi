/** The requests behind one review: which model gets them, and which one answers when a provider is slow, hangs or fails. */
import { expect, it, vi } from "bun:test";
import { AuthStorage } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockHandler, type MockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createGuardModel, type GuardModelDeps } from "@oh-my-pi/pi-coding-agent/guard/model";

registerMockApi();

const HANGS = 60_000;
const overloaded: MockHandler = { stopReason: "error", errorMessage: "503 Service Unavailable" };

const nameOf = ({ provider, id }: MockModel) => `${provider}/${id}`;

/** Asks for a review by the models of `roles`, or by the session's own. A second request goes out after a sixth of the time. */
async function reviewer(roles: Record<string, MockModel>, deps: Partial<GuardModelDeps> = {}, timeoutMs = 120) {
	const models = Object.values(roles);
	const auth = await AuthStorage.create(":memory:");
	for (const { provider } of models) auth.keys.setRuntime(provider, `${provider}-key`);
	const registry = new ModelRegistry(auth, "/nonexistent/guard-models.yml");
	vi.spyOn(registry, "getAvailable").mockReturnValue(models);
	const { session, ...set } = roles;
	const modelRoles = Object.fromEntries(Object.entries(set).map(([role, model]) => [role, nameOf(model)]));
	const guard = createGuardModel({
		settings: Settings.isolated({ modelRoles, "guard.timeoutMs": timeoutMs }),
		registry,
		sessionModel: () => session,
		sessionId: () => "session",
		usageLedger: () => undefined,
		...deps,
	});
	return (signal = new AbortController().signal) =>
		guard.complete({ system: "Judge.", context: "An action." }, signal);
}

const says = (text: string, delayMs = 0) => ({ content: [text], delayMs });
const fails = (error: string): MockHandler => ({ throw: error, delayMs: 40 });

it.each<[string, string, string[], MockHandler[], number?]>([
	["the first answer when it is in time", "one", ["session"], [says("one")]],
	["a second request, on a new session, when one hangs", "two", ["session", "new"], [says("one", HANGS), says("two")]],
	["the first answer when it is late but faster", "one", ["session", "new"], [says("one", 60), says("two", HANGS)]],
	["the second answer when the first request fails", "two", ["session", "new"], [fails("400 one"), says("two", 60)]],
	["a retry's answer after a passing error", "two", ["session", "session"], [overloaded, says("two")], HANGS],
])("settles on %s", async (_name, expected, sessions, responses, timeoutMs = 120) => {
	const model = createMockModel({ responses });
	const ask = await reviewer({ guard: model }, {}, timeoutMs);
	expect((await ask()).text).toBe(expected);
	expect(model.calls.map(({ options }) => options?.sessionId?.replace(/^[\da-f-]{36}$/, "new"))).toEqual(sessions);
	expect(model.calls.every(({ options }) => options?.signal?.aborted)).toBe(true);
});

it("fails with the first error when both requests fail", async () => {
	const model = createMockModel({ responses: [fails("400 one"), fails("400 two")] });
	const ask = await reviewer({ guard: model });
	await expect(ask()).rejects.toThrow("400 one");
});

it("cancels both unanswered requests with the review, even when an answer still comes", async () => {
	const second = Promise.withResolvers<void>();
	const late = Promise.withResolvers<{ content: string[] }>();
	const answerLate = () => {
		if (model.calls.length === 2) second.resolve();
		return late.promise;
	};
	const model = createMockModel({ responses: [answerLate, answerLate] });
	const cancel = new AbortController();
	const reply = (await reviewer({ guard: model }))(cancel.signal);
	await second.promise;
	cancel.abort(new Error("review cancelled"));
	expect(model.calls.map(call => call.options?.signal?.aborted)).toEqual([true, true]);
	late.resolve({ content: ["allow"] });
	await expect(reply).rejects.toThrow("review cancelled");
	expect(model.calls).toHaveLength(2);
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
	const messages = [{ role: "user", content: "An action." }];
	expect(calls[0].context).toMatchObject({ systemPrompt: ["Judge."], messages });
	const credentials = { apiKey: `${provider}-key`, sessionId: "session", metadata: { provider } };
	expect(calls[0].options).toMatchObject({ ...credentials, preferWebsockets: false });
});
