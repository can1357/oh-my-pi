import { describe, expect, test } from "bun:test";
import {
	createMockModel,
	MOCK_API,
	type MockHandler,
	type MockModel,
	type MockResponse,
	streamMock,
} from "@oh-my-pi/pi-ai/providers/mock";
import type { AssistantMessage, Context, StreamOptions } from "@oh-my-pi/pi-ai/types";

const context = (...texts: string[]): Context => ({
	systemPrompt: [],
	messages: (texts.length ? texts : ["hi"]).map(content => ({ role: "user" as const, content, timestamp: 0 })),
});
const run = (mock: MockModel, ctx = context(), options?: StreamOptions) =>
	mock.stream(mock.model, ctx, options).result();
const text = (message: AssistantMessage) =>
	message.content.map(block => (block.type === "text" ? block.text : block.type));
/** Text of each of `count` consecutive calls. */
async function texts(mock: MockModel, count: number): Promise<string[]> {
	const out: string[] = [];
	for (let i = 0; i < count; i++) out.push(...text(await run(mock)));
	return out;
}
const toolCallId = (message: AssistantMessage) => message.content.find(block => block.type === "toolCall")?.id;
const readCall = (path: string): MockHandler => ({
	content: [{ type: "toolCall", name: "read", arguments: { path } }],
});

describe("mock provider", () => {
	test("emits a single text response with zero usage and stopReason 'stop'", async () => {
		const result = await run(createMockModel({ responses: [{ content: ["hello world"] }] }));
		expect(result.content).toEqual([{ type: "text", text: "hello world" }]);
		expect(result.stopReason).toBe("stop");
		expect(result.usage.totalTokens).toBe(0);
	});

	test("emits a toolcall block and defaults stopReason to 'toolUse'", async () => {
		const mock = createMockModel({ responses: [readCall("/x")] });
		const stream = mock.stream(mock.model, context());
		const ends = [];
		for await (const event of stream) if (event.type === "toolcall_end") ends.push(event.toolCall);
		expect(ends).toMatchObject([{ name: "read", arguments: { path: "/x" } }]);
		expect(ends[0]?.id).toMatch(/^mock-tc-\d+$/);
		expect((await stream.result()).stopReason).toBe("toolUse");
	});

	test("scripts a sequence, then falls back to the handler with the context and options", async () => {
		const mock = createMockModel({
			responses: [{ content: ["first"] }, { content: ["second"] }],
			handler: (ctx, opts) => ({ content: [`msgs=${ctx.messages.length} key=${opts?.apiKey ?? "none"}`] }),
		});
		expect(await texts(mock, 2)).toEqual(["first", "second"]);
		expect(mock.calls).toHaveLength(2);
		expect(text(await run(mock, context(), { apiKey: "k" }))).toEqual(["msgs=1 key=k"]);
	});

	test("response.throw produces a terminal error result", async () => {
		const result = await run(createMockModel({ responses: [{ throw: "boom" }] }));
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toBe("boom");
	});

	test("calling without a configured response rejects; push() appends to the script at runtime", async () => {
		const mock = createMockModel({});
		await expect(run(mock)).rejects.toThrow(/no response or handler is configured/);
		mock.push({ content: ["late binding"] });
		expect(text(await run(mock))).toEqual(["late binding"]);
	});

	test("reset() clears recorded calls and the extras queue but leaves the constructor source alone", async () => {
		const mock = createMockModel({ responses: [{ content: ["a"] }, { content: ["b"] }] });
		mock.push({ content: ["pushed-pre-reset"] });
		await run(mock);
		mock.reset();
		expect(mock.calls).toHaveLength(0);
		// The constructor source still has "b" pending; the pre-reset push() entry is gone.
		mock.push({ content: ["post-reset"] });
		expect(await texts(mock, 2)).toEqual(["b", "post-reset"]);
	});

	test("delayMs honors the AbortSignal and surfaces a terminal aborted result", async () => {
		const mock = createMockModel({ responses: [{ content: ["never"], delayMs: 1000 }] });
		const controller = new AbortController();
		const result = run(mock, context(), { signal: controller.signal });
		controller.abort();
		expect(await result).toMatchObject({ stopReason: "aborted", errorMessage: expect.stringMatching(/aborted/i) });
	});

	test("streamMock with a foreign model fails with a clear message", async () => {
		const foreign = { api: MOCK_API, id: "x" } as unknown as Parameters<typeof streamMock>[0];
		await expect(streamMock(foreign, context()).result()).rejects.toThrow(/not produced by createMockModel/);
	});
});

describe("AssistantMessage shape", () => {
	test.each<[MockResponse["usage"], (usage: AssistantMessage["usage"]) => number, number]>([
		[{ input: 5, output: 2 }, usage => usage.totalTokens, 7],
		[{ input: 5, output: 2, totalTokens: 999 }, usage => usage.totalTokens, 999],
		[
			{ input: 5, output: 2, cost: { input: 0.5, output: 0.25, cacheRead: 0, cacheWrite: 0 } },
			usage => usage.cost.total,
			0.75,
		],
	])("partial usage %p fills totals from components unless given", async (usage, read, expected) => {
		const result = await run(createMockModel({ responses: [{ content: ["x"], usage }] }));
		expect(read(result.usage)).toBeCloseTo(expected, 10);
	});

	test("tool-call ID counter is scoped per mock instance and resets with reset()", async () => {
		const [a, b] = [0, 1].map(() => createMockModel({ responses: [readCall("/x"), readCall("/y")] }));
		const ids = [];
		for (const mock of [a!, b!]) for (let i = 0; i < 2; i++) ids.push(toolCallId(await run(mock)));
		expect(ids).toEqual(["mock-tc-1", "mock-tc-2", "mock-tc-1", "mock-tc-2"]);
		a!.reset();
		a!.push(readCall("/z"));
		expect(toolCallId(await run(a!))).toBe("mock-tc-1");
	});
});

describe("mock provider — iterable response sources", () => {
	test("consumes async generators and synchronous iterables one call at a time", async () => {
		const generated = createMockModel({
			responses: (async function* () {
				yield { content: ["a"] };
				yield { content: ["b"] };
			})(),
		});
		expect(await texts(generated, 2)).toEqual(["a", "b"]);
		const fromSet = createMockModel({ responses: new Set<MockHandler>([{ content: ["x"] }, { content: ["y"] }]) });
		expect(await texts(fromSet, 2)).toEqual(["x", "y"]);
	});

	test("generator can await external coordination between yields", async () => {
		const gate = Promise.withResolvers<void>();
		const mock = createMockModel({
			responses: (async function* () {
				yield { content: ["before"] };
				await gate.promise;
				yield { content: ["after"] };
			})(),
		});
		expect(await texts(mock, 1)).toEqual(["before"]);
		const second = run(mock);
		let resolved = false;
		void second.then(() => {
			resolved = true;
		});
		await Promise.resolve();
		await Promise.resolve();
		expect(resolved).toBe(false);
		gate.resolve();
		expect(text(await second)).toEqual(["after"]);
	});

	test("generator can react to call state via the shared handle", async () => {
		const gen = async function* () {
			yield { content: ["turn 0"] };
			yield { content: [`saw ${handle.calls.at(-1)!.context.messages.length} message(s)`] };
		};
		const handle = createMockModel({ responses: gen() });
		expect(await texts(handle, 1)).toEqual(["turn 0"]);
		expect(text(await run(handle, context("a", "b")))).toEqual(["saw 2 message(s)"]);
	});

	test("push() handlers run after the iterable but before the fallback", async () => {
		const mock = createMockModel({
			responses: (async function* () {
				yield { content: ["scripted"] };
			})(),
			handler: () => ({ content: ["fallback"] }),
		});
		mock.push({ content: ["pushed"] });
		expect(await texts(mock, 4)).toEqual(["scripted", "pushed", "fallback", "fallback"]);
	});

	test("generator errors propagate to the stream", async () => {
		const mock = createMockModel({
			responses: (async function* () {
				yield { content: ["ok"] };
				throw new Error("script crashed");
			})(),
		});
		await run(mock);
		await expect(run(mock)).rejects.toThrow("script crashed");
	});
});
