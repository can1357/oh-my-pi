import { afterEach, describe, expect, it, mock, vi } from "bun:test";
import * as https from "node:https";
import {
	type Api,
	type FetchImpl,
	type Model,
	type ProviderRetry,
	type StreamOptions,
	stream,
	streamSimple,
} from "@oh-my-pi/pi-ai";
// A namespace import: a head without the test hook still loads this file, and only the drift check fails.
import * as streamModule from "@oh-my-pi/pi-ai/stream";
import {
	admitDispatch,
	admittedFetch,
	createDispatchRefusalFence,
	type DispatchRefusalFence,
	lastDispatchOrigin,
	rootDispatchOptions,
	transportFetch,
} from "@oh-my-pi/pi-ai/utils/transport-fetch";
import { createCodexTestToken, createSseTestModel } from "./helpers/tai5";
import { chatSse } from "./helpers/tai12";
import { modelFixture } from "./helpers/uai9";
import { refusingAdmission } from "./helpers/refusing-admission";
const TEST_KEY = "test-key";

function fixtureModel(id: string): Model<Api> {
	return modelFixture({
		id,
		api: "openai-completions",
		provider: `test-${id}`,
		baseUrl: `https://${id}.invalid/v1`,
	});
}

function transportFixture(id: string, onAdmit: () => void) {
	const model = fixtureModel(id);
	const send = mock(async () => new Response("retryable", { status: 429 }));
	const admit = mock(onAdmit);
	return { model, send, admit, fetch: transportFetch(model, send, admit) };
}

it("refuses a later attempt after closing the cost gate without recording a dispatch", async () => {
	let budget = 1;
	const { model, fetch, send } = transportFixture("cost-gate-attempt", () => {
		if (budget-- <= 0) throw new Error("cost cap reached");
	});
	await fetch("https://first.invalid/v1/chat/completions", { method: "POST" });
	await expect(fetch("https://second.invalid/v1/chat/completions", { method: "POST" })).rejects.toThrow(
		"cost cap reached",
	);
	expect(send).toHaveBeenCalledTimes(1);
	expect(lastDispatchOrigin(model)).toBe("https://first.invalid");
});

it.each(["init", "request"])("rejects an already-aborted %s signal before admission or dispatch", async source => {
	const { model, fetch, send, admit } = transportFixture(`aborted-${source}`, () => {});
	const url = `${model.baseUrl}/chat/completions`;
	const reason = new Error("caller cancelled");
	const signal = AbortSignal.abort(reason);
	const request = new Request(url, { method: "POST", signal });
	if (source === "request") {
		await expect(fetch(request)).rejects.toBe(reason);
		await expect(fetch(request, { signal: undefined })).rejects.toBe(reason);
	} else {
		await expect(fetch(url, { method: "POST", signal })).rejects.toBe(reason);
	}
	expect(send).not.toHaveBeenCalled();
	expect(admit).not.toHaveBeenCalled();
	expect(lastDispatchOrigin(model)).toBeUndefined();

	const live = new AbortController().signal;
	if (source === "request") {
		// An explicit init.signal replaces the Request's signal, even when null.
		await fetch(request, { signal: live });
		await fetch(request, { signal: null });
		expect(send).toHaveBeenCalledTimes(2);
	} else {
		await fetch(url, { method: "POST", signal: live });
		expect(send).toHaveBeenCalledTimes(1);
	}
});

it("honors a new refusal on a pre-stamped fetch and later sends the recovered payload", async () => {
	let withdrawn = true;
	const refusal = new RangeError("publication withdrawn");
	const { model, send, fetch } = transportFixture("stamped-new-admission", () => {});
	const guarded = transportFetch(model, fetch, () => {
		if (withdrawn) throw refusal;
	});
	const url = `${model.baseUrl}/chat/completions`;
	const failed = await guarded(url, { method: "POST", body: "WITHDRAWN MEMORY" }).catch(error => error);
	expect(send).not.toHaveBeenCalled();
	expect(failed).toBe(refusal);
	expect(lastDispatchOrigin(model)).toBeUndefined();
	withdrawn = false;
	await guarded(url, { method: "POST", body: "RECOVERED MEMORY" });
	expect(send).toHaveBeenCalledTimes(1);
	expect(send).toHaveBeenCalledWith(url, expect.objectContaining({ body: "RECOVERED MEMORY" }));
	expect(lastDispatchOrigin(model)).toBe(new URL(url).origin);
});

it("reuses stamped admissions without spending two permits on one payload", async () => {
	let firstPermits = 1;
	let secondPermits = 1;
	const first = () => {
		if (firstPermits-- <= 0) throw new Error("first permit spent");
	};
	const second = () => {
		if (secondPermits-- <= 0) throw new Error("second permit spent");
	};
	const { model, send } = transportFixture("stamped-same-admission", () => {});
	const firstFetch = transportFetch(model, send, first);
	const both = transportFetch(model, transportFetch(model, firstFetch, first), second);
	const reused = transportFetch(model, transportFetch(model, both, first), second);
	const url = `${model.baseUrl}/chat/completions`;
	await reused(url, { method: "POST", body: "one admitted payload" });
	expect(send).toHaveBeenCalledTimes(1);
	expect(send).toHaveBeenCalledWith(url, expect.objectContaining({ body: "one admitted payload" }));
	await expect(reused(url, { method: "POST", body: "no permit" })).rejects.toThrow("first permit spent");
	expect(send).toHaveBeenCalledTimes(1);
});

it("preserves the caller refusal when a refusal observer throws, without sending a payload", async () => {
	let withdrawn = true;
	const refusal = new RangeError("publication withdrawn");
	const { model, send } = transportFixture("refusal-observer-error", () => {});
	const admit = () => {
		if (withdrawn) throw refusal;
	};
	const observe = () => {
		throw new Error("observer failed");
	};
	const fetch = transportFetch(model, transportFetch(model, send, admit, observe), admit, observe);
	const url = `${model.baseUrl}/chat/completions`;
	const outcome = await fetch(url, { method: "POST", body: "WITHDRAWN MEMORY" }).catch(error => error);
	expect(send).not.toHaveBeenCalled();
	expect(outcome).toBe(refusal);
	withdrawn = false;
	await fetch(url, { method: "POST", body: "RECOVERED MEMORY" });
	expect(send).toHaveBeenCalledTimes(1);
	expect(send).toHaveBeenCalledWith(url, expect.objectContaining({ body: "RECOVERED MEMORY" }));
});

// Failure mode: a stream admitted only at provider entry sends a payload whose admission was withdrawn while the
// provider built or retried it, and a refusal raised inside the retry loop is retried as a network error.
it("admits each HTTP send attempt of a stream once, at the send, and never retries a refusal", async () => {
	const model = modelFixture({
		id: "stream-send-admission",
		api: "openai-completions",
		provider: "test-stream-send-admission",
		baseUrl: "https://stream-send-admission.invalid/v1",
	});
	let withdrawn = false;
	const send = mock(async () => {
		if (send.mock.calls.length > 1) return chatSse();
		// The admission is withdrawn while the throttled first attempt waits for its retry.
		withdrawn = true;
		return new Response("throttled", { status: 429, headers: { "retry-after": "0" } });
	});
	const refusal = new RangeError("publication withdrawn");
	const beforeDispatch = mock(() => {
		if (withdrawn) throw refusal;
	});
	const context = { messages: [{ role: "user" as const, content: "hello", timestamp: 1 }] };
	const options = { apiKey: TEST_KEY, fetch: send, beforeDispatch };
	const outcome = await streamSimple(model, context, options)
		.result()
		.catch(error => error);
	expect(send).toHaveBeenCalledTimes(1);
	expect(outcome).toBe(refusal);
	// The sent attempt and its refused retry, each admitted once; no entry admission and no retry of the refusal.
	expect(beforeDispatch).toHaveBeenCalledTimes(2);
	withdrawn = false;
	const recovered = await streamSimple(model, context, options).result();
	expect(recovered.stopReason).toBe("stop");
	expect(send).toHaveBeenCalledTimes(2);
	expect(beforeDispatch).toHaveBeenCalledTimes(3);
});

// Failure mode: a caller whose fetch already carries its admission has it run twice per POST, so a one-permit
// admission refuses its own single payload.
it("admits a stream whose fetch already carries the same admission once per POST", async () => {
	const model = modelFixture({
		id: "prebuilt-admission",
		api: "openai-completions",
		provider: "test-prebuilt-admission",
		baseUrl: "https://prebuilt-admission.invalid/v1",
	});
	let permits = 1;
	const admit = mock(() => {
		if (permits-- <= 0) throw new RangeError("one payload spent its admission twice");
	});
	const send = mock(async () => chatSse());
	const context = { messages: [{ role: "user" as const, content: "hello", timestamp: 1 }] };
	const result = await stream(model, context, {
		apiKey: TEST_KEY,
		fetch: transportFetch(model, send, admit),
		beforeDispatch: admit,
		// Bounds a transport that admits twice and retries its own refusal, so the assertions below report it.
		signal: AbortSignal.timeout(2_000),
	})
		.result()
		.catch(error => error);
	expect(admit).toHaveBeenCalledTimes(1);
	expect(send).toHaveBeenCalledTimes(1);
	expect(result.stopReason).toBe("stop");
});

const REFUSALS = [
	["an Error", new RangeError("publication withdrawn")],
	["a string", "publication withdrawn"],
	["undefined", undefined],
] as const;

const NESTED_ROOT_CASES = [2, 3].flatMap(depth =>
	[true, false].flatMap(identical =>
		REFUSALS.map(
			([value, refusal]) => [depth, identical ? "identical" : "distinct", value, identical, refusal] as const,
		),
	),
);

function nestedRootRequest(
	depth: number,
	identical: boolean,
	refusal: unknown,
	order: "ancestor abort only" | "refusal before cancellation" | "cancellation before refusal",
) {
	const model = fixtureModel("nested-root-refusal");
	const context = { messages: [{ role: "user" as const, content: "hello", timestamp: 1 }] };
	const controller = new AbortController();
	const cancellation = new Error("external cancellation");
	const retained = mock(() => {
		if (retained.mock.calls.length !== 1) return;
		// Admission is synchronous: this fixes the order without a timer or an asynchronous rejection.
		if (order === "cancellation before refusal") controller.abort(cancellation);
		throw refusal;
	});
	const own = mock(() => {});
	const send = mock(async () => chatSse());
	const throwingNotices: unknown[] = [];
	const keptNotices: unknown[] = [];
	const rootNotices: unknown[][] = Array.from({ length: depth }, () => []);
	const retries: ProviderRetry[] = [];
	const fetch = transportFetch(
		model,
		transportFetch(model, send, retained, error => {
			throwingNotices.push(error);
			throw new Error("retained observer failed");
		}),
		retained,
		error => keptNotices.push(error),
	);
	const base: StreamOptions = {
		apiKey: TEST_KEY,
		fetch,
		beforeDispatch: identical ? retained : own,
		onProviderRetry: retry => retries.push(retry),
	};
	const observe = (index: number) => (error: unknown) => {
		rootNotices[index].push(error);
		if (index === 0 && order === "refusal before cancellation") controller.abort(cancellation);
	};
	const roots: DispatchRefusalFence[] = [];
	let options: StreamOptions = { ...base, signal: controller.signal };
	// stream() constructs the last root, just as completion/compaction owners nest above it.
	for (let index = 0; index < depth - 1; index++) {
		const rooted = rootDispatchOptions({ ...options, onDispatchRefusal: observe(index) }, options.signal);
		const root = rooted.root!;
		roots.push(root);
		options = { ...rooted.options, signal: root.signal };
	}
	return {
		model,
		context,
		controller,
		cancellation,
		retained,
		own,
		send,
		throwingNotices,
		keptNotices,
		rootNotices,
		retries,
		roots,
		run: () =>
			stream(model, context, { ...options, onDispatchRefusal: observe(depth - 1) })
				.result()
				.then(
					message => ({ rejected: false, message, error: undefined }),
					(error: unknown) => ({ rejected: true, message: undefined, error }),
				),
		recover: () => stream(model, context, base).result(),
	};
}

// Failure mode: an ancestor accepts and aborts, but a descendant mistakes that abort for earlier cancellation.
// Exercise both its own wrapped admission and a distinct retained admission routed through the ancestor.
it.each(
	NESTED_ROOT_CASES.flatMap(([depth, admissions, value, identical, refusal]) =>
		(["ancestor abort only", "refusal before cancellation"] as const).map(
			order => [depth, admissions, value, order, identical, refusal] as const,
		),
	),
)(
	"restores accepted refusal across %i roots with %s retained admissions, %s, %s",
	async (depth, _admissions, _value, order, identical, refusal) => {
		const request = nestedRootRequest(depth, identical, refusal, order);
		const outcome = await request.run();
		expect({
			roots: request.rootNotices,
			throwing: request.throwingNotices,
			kept: request.keptNotices,
			rejected: outcome.rejected,
			error: outcome.error,
		}).toEqual({
			roots: Array.from({ length: depth }, () => [refusal]),
			throwing: [refusal],
			kept: [refusal],
			rejected: true,
			error: refusal,
		});
		for (const root of request.roots) {
			expect(root.refusal).toEqual({ error: refusal });
			expect(root.refusal?.error).toBe(refusal);
			expect(root.outcome(request.cancellation)).toBe(refusal);
			expect(root.refusalSignal.aborted).toBe(true);
			const replayed: unknown[] = [];
			let rejected = false;
			let restored: unknown;
			try {
				admitDispatch(root.beforeDispatch, error => replayed.push(error));
			} catch (error) {
				rejected = true;
				restored = error;
			}
			expect({ rejected, replayed }).toEqual({ rejected: true, replayed: [refusal] });
			expect(restored).toBe(refusal);
		}
		expect(outcome.error).toBe(refusal);
		expect(request.controller.signal.aborted).toBe(order === "refusal before cancellation");
		expect(request.retries).toEqual([]);
		expect(request.retained).toHaveBeenCalledTimes(1);
		expect(request.own).not.toHaveBeenCalled();
		expect(request.send).not.toHaveBeenCalled();
		// Fresh explicit work may ask the hold again; the refused request and its replay may not.
		expect((await request.recover()).stopReason).toBe("stop");
		expect(request.retained).toHaveBeenCalledTimes(2);
		expect(request.own).toHaveBeenCalledTimes(identical ? 0 : 1);
		expect(request.send).toHaveBeenCalledTimes(1);
		expect(request.retries).toEqual([]);
		expect(request.keptNotices).toEqual([refusal]);
	},
);

it.each(NESTED_ROOT_CASES)(
	"records and notifies nothing across %i roots with %s retained admissions when cancellation precedes %s",
	async (depth, _admissions, _value, identical, refusal) => {
		const request = nestedRootRequest(depth, identical, refusal, "cancellation before refusal");
		const outcome = await request.run();
		expect({
			roots: request.rootNotices,
			throwing: request.throwingNotices,
			kept: request.keptNotices,
		}).toEqual({ roots: Array.from({ length: depth }, () => []), throwing: [], kept: [] });
		for (const root of request.roots) {
			expect(root.refusal).toBeUndefined();
			expect(root.refusalSignal.aborted).toBe(false);
			expect(root.outcome(request.cancellation)).toBe(request.cancellation);
		}
		expect(outcome.rejected).toBe(false);
		expect(outcome.message?.stopReason).toBe("aborted");
		expect(request.retained).toHaveBeenCalledTimes(1);
		expect(request.own).not.toHaveBeenCalled();
		expect(request.send).not.toHaveBeenCalled();
		expect(request.retries).toEqual([]);
		expect((await request.recover()).stopReason).toBe("stop");
		expect(request.retained).toHaveBeenCalledTimes(2);
		expect(request.send).toHaveBeenCalledTimes(1);
		expect(request.keptNotices).toEqual([]);
	},
);

type RetainedComposition = (
	model: Model<Api>,
	send: FetchImpl,
	retained: () => void,
	own: () => void,
) => Pick<StreamOptions, "fetch" | "beforeDispatch">;

/**
 * Where a request's transport holds an admission an earlier pass stamped on it (`retained`), beside the request's own
 * `beforeDispatch` (`own`) or with none, and how often `own` runs before `retained` at a send.
 */
const RETAINED_COMPOSITIONS: readonly (readonly [string, RetainedComposition, number])[] = [
	[
		"runs before the request's own admission",
		(model, send, retained, own) => ({ fetch: transportFetch(model, send, retained), beforeDispatch: own }),
		0,
	],
	[
		"runs after the request's own admission",
		(model, send, retained, own) => ({
			fetch: transportFetch(model, transportFetch(model, send, own), retained),
			beforeDispatch: own,
		}),
		1,
	],
	[
		"is the only admission, the call supplying no beforeDispatch",
		(model, send, retained) => ({ fetch: transportFetch(model, send, retained) }),
		0,
	],
];

// Failure mode: an admission the request's transport retained from an earlier pass refuses, but nothing tells the
// request's root, so `fetchWithRetry` retries the refusal as a network failure, asks the admission again and sends
// the payload once it admits.
it.each(
	RETAINED_COMPOSITIONS.flatMap(([composition, compose, ownFirst]) =>
		REFUSALS.map(([value, refusal]) => [composition, value, compose, ownFirst, refusal] as const),
	),
)(
	"ends a request whose retained transport admission, which %s, refused it with %s: unretried, unsent, told once",
	async (_composition, _value, compose, ownFirst, refusal) => {
		const model = fixtureModel("retained-admission");
		const send = mock(async () => chatSse());
		const retained = refusingAdmission(refusal);
		const own = mock(() => {});
		const told: unknown[] = [];
		const retries: ProviderRetry[] = [];
		const context = { messages: [{ role: "user" as const, content: "hello", timestamp: 1 }] };
		const options = {
			apiKey: TEST_KEY,
			...compose(model, send, retained.beforeDispatch, own),
			onDispatchRefusal: (error: unknown) => told.push(error),
			onProviderRetry: (retry: ProviderRetry) => retries.push(retry),
		};
		const outcome = await stream(model, context, options)
			.result()
			.then(
				() => ({ rejected: false, error: undefined }),
				(error: unknown) => ({ rejected: true, error }),
			);
		expect(retries).toEqual([]);
		expect(retained.calls()).toBe(1);
		expect(own).toHaveBeenCalledTimes(ownFirst);
		expect(send).not.toHaveBeenCalled();
		expect(outcome.rejected).toBe(true);
		expect(outcome.error).toBe(refusal);
		expect(told).toHaveLength(1);
		expect(told[0]).toBe(refusal);
		// A later explicit request is a new request: the retained admission admits it, and it sends.
		const recovered = await stream(model, context, options).result();
		expect(recovered.stopReason).toBe("stop");
		expect(send).toHaveBeenCalledTimes(1);
		expect(retained.calls()).toBe(2);
		expect(told).toHaveLength(1);
	},
);

// Failure mode: a retained admission that throws once the caller cancelled is recorded as a refusal of the request:
// its caller is told a refusal, and the request ends as the admission's value instead of the cancellation.
it.each(RETAINED_COMPOSITIONS.filter(([, , ownFirst]) => ownFirst === 0))(
	"ends a request cancelled before its retained transport admission, which %s, throws as cancelled, telling no refusal",
	async (_composition, compose) => {
		const model = fixtureModel("retained-admission");
		const send = mock(async () => chatSse());
		const controller = new AbortController();
		const withdrawn = new RangeError("publication withdrawn");
		const retained = mock(() => {
			controller.abort(new Error("caller cancelled"));
			throw withdrawn;
		});
		const told: unknown[] = [];
		const retries: ProviderRetry[] = [];
		const context = { messages: [{ role: "user" as const, content: "hello", timestamp: 1 }] };
		const outcome = await stream(model, context, {
			apiKey: TEST_KEY,
			...compose(model, send, retained, () => {}),
			signal: controller.signal,
			onDispatchRefusal: error => told.push(error),
			onProviderRetry: retry => retries.push(retry),
		})
			.result()
			.then(
				message => ({ message, error: undefined }),
				(error: unknown) => ({ message: undefined, error }),
			);
		expect(told).toEqual([]);
		expect(retries).toEqual([]);
		expect(retained).toHaveBeenCalledTimes(1);
		expect(send).not.toHaveBeenCalled();
		expect(outcome.error).not.toBe(withdrawn);
		expect(outcome.message?.stopReason).toBe("aborted");
	},
);

// Failure mode: a request whose transport retains an admission stops retrying a genuine network failure, which it
// must still retry and recover from.
it.each(RETAINED_COMPOSITIONS.filter(([, , ownFirst]) => ownFirst === 0))(
	"still retries a genuine network failure of a send its retained admission, which %s, admitted",
	async (_composition, compose) => {
		const model = fixtureModel("retained-admission");
		let failures = 1;
		const send = mock(async () => {
			if (failures-- > 0) throw new TypeError("fetch failed");
			return chatSse();
		});
		const retained = mock(() => {});
		const told: unknown[] = [];
		const retries: ProviderRetry[] = [];
		const context = { messages: [{ role: "user" as const, content: "hello", timestamp: 1 }] };
		const result = await stream(model, context, {
			apiKey: TEST_KEY,
			...compose(model, send, retained, () => {}),
			onDispatchRefusal: error => told.push(error),
			onProviderRetry: retry => retries.push(retry),
		}).result();
		expect(result.stopReason).toBe("stop");
		expect(retries).toHaveLength(1);
		expect(send).toHaveBeenCalledTimes(2);
		expect(retained).toHaveBeenCalledTimes(2);
		expect(told).toEqual([]);
	},
);

// Failure mode: a request sent through `admittedFetch` with the fetch its caller holds, as remote and native compaction
// send, does not report the refusal of an admission that fetch retained, so its root's retry loop retries it.
it.each([
	["beside the request's own admission", true],
	["with no admission of the request's own", false],
] as const)(
	"reports a refusal by an admission the caller's fetch retained to the request root %s",
	async (_, owned) => {
		const model = fixtureModel("retained-admission");
		const refusal = new RangeError("publication withdrawn");
		const retained = refusingAdmission(refusal);
		const send = mock(async () => new Response("{}"));
		const callerFetch = transportFetch(model, send, retained.beforeDispatch);
		const told: unknown[] = [];
		const { root, options } = rootDispatchOptions(
			{
				fetch: callerFetch,
				beforeDispatch: owned ? () => {} : undefined,
				onDispatchRefusal: (error: unknown) => told.push(error),
			},
			undefined,
		);
		const sendThrough = admittedFetch(model, callerFetch, options.beforeDispatch, options.onDispatchRefusal);
		const outcome = await sendThrough(`${model.baseUrl}/responses/compact`, {
			method: "POST",
			body: "{}",
			signal: root?.signal,
		}).catch((error: unknown) => error);
		expect(outcome).toBe(refusal);
		expect(root?.refusal).toEqual({ error: refusal });
		expect(root?.signal.aborted).toBe(true);
		expect(told).toEqual([refusal]);
		expect(send).not.toHaveBeenCalled();
	},
);

/** The APIs whose streams admit at the send, as `stream.ts` routes them (checked below). */
const SEND_ADMITTED_APIS = [
	"anthropic-messages",
	"openai-completions",
	"openrouter",
	"openai-responses",
	"azure-openai-responses",
	"openai-codex-responses",
	"google-generative-ai",
	"google-interactions",
	"ollama-chat",
] as const satisfies readonly Api[];

// Failure mode: an API admitted only at provider entry, or one that sends through its own client instead of the
// request's transport fetch, sends a payload whose admission was withdrawn while the provider built it.
it.each(SEND_ADMITTED_APIS)(
	"admits a %s stream once before its POST and fails one withdrawn during the build unsent",
	async api => {
		const model: Model<Api> =
			api === "openai-codex-responses"
				? createSseTestModel()
				: modelFixture({
						id: `send-${api}`,
						api,
						provider: `test-send-${api}`,
						baseUrl: `https://send-${api}.invalid/v1`,
					});
		const events: string[] = [];
		const fetch = async (input: string | URL | Request, init?: RequestInit) => {
			events.push(init?.method ?? (input instanceof Request ? input.method : "GET"));
			return Response.json({ error: { message: "rejected by test" } }, { status: 400 });
		};
		let withdrawn = false;
		const refusal = new RangeError("publication withdrawn");
		const beforeDispatch = () => {
			events.push("admit");
			if (withdrawn) throw refusal;
		};
		const apiKey = api === "openai-codex-responses" ? createCodexTestToken() : "test-key";
		const context = { messages: [{ role: "user" as const, content: "hello", timestamp: 1 }] };
		const options = { apiKey, fetch, beforeDispatch };
		// The admission is withdrawn after the provider entered, while it builds the payload.
		const withdrawing = {
			...options,
			onPayload: () => {
				withdrawn = true;
				return undefined;
			},
		};
		const outcome = await stream(model, context, withdrawing)
			.result()
			.catch(error => error);
		expect(events.filter(event => event === "POST")).toEqual([]);
		expect(outcome).toBe(refusal);
		events.length = 0;
		withdrawn = false;
		await stream(model, context, options)
			.result()
			.catch(() => undefined);
		expect(events.filter(event => event === "admit" || event === "POST")).toEqual(["admit", "POST"]);
	},
);

// Failure mode: an API added to (or dropped from) the send-admitted set in `stream.ts` goes untested by the
// per-API test above, whose list no longer matches the routing.
it("lists exactly the APIs whose streams admit at the send", () => {
	expect(streamModule.__sendAdmissionForTesting?.apis().toSorted()).toEqual([...SEND_ADMITTED_APIS].sort());
});

/** Where a request's transport keeps an observer an earlier pass stamped on it beside the admission it retained. */
const KEPT_OBSERVER_COMPOSITIONS: readonly (readonly [string, boolean])[] = [
	["beside the request's own admission", true],
	["as the request's only admission", false],
];

// Failure mode: an observer an earlier pass stamped on the request's transport is told a refusal when the admission
// it kept throws after the caller cancelled, though the request's root ended it as that cancellation.
it.each(KEPT_OBSERVER_COMPOSITIONS)(
	"tells an observer kept on the transport no refusal when its retained admission, %s, throws after the caller cancelled",
	async (_composition, owned) => {
		const model = fixtureModel("kept-observer");
		const send = mock(async () => chatSse());
		const controller = new AbortController();
		const withdrawn = new RangeError("publication withdrawn");
		const retained = mock(() => {
			controller.abort(new Error("caller cancelled"));
			throw withdrawn;
		});
		const kept: unknown[] = [];
		const told: unknown[] = [];
		const context = { messages: [{ role: "user" as const, content: "hello", timestamp: 1 }] };
		const outcome = await stream(model, context, {
			apiKey: TEST_KEY,
			fetch: transportFetch(model, send, retained, error => kept.push(error)),
			beforeDispatch: owned ? () => {} : undefined,
			signal: controller.signal,
			onDispatchRefusal: error => told.push(error),
		})
			.result()
			.then(
				message => ({ message, error: undefined }),
				(error: unknown) => ({ message: undefined, error }),
			);
		expect({ kept, told }).toEqual({ kept: [], told: [] });
		expect(retained).toHaveBeenCalledTimes(1);
		expect(send).not.toHaveBeenCalled();
		expect(outcome.error).not.toBe(withdrawn);
		expect(outcome.message?.stopReason).toBe("aborted");
	},
);

// Failure mode: a frame admission run through `admitDispatch` with a request root's admission tells its observer a
// refusal when the root's admission throws after the caller cancelled, which the root ended as that cancellation.
it("tells a frame admission's observer no refusal when the root's admission throws after the caller cancelled", () => {
	const controller = new AbortController();
	const cancellation = new Error("caller cancelled");
	const told: unknown[] = [];
	const kept: unknown[] = [];
	const root = createDispatchRefusalFence(
		() => {
			controller.abort(cancellation);
			throw new RangeError("publication withdrawn");
		},
		controller.signal,
		error => told.push(error),
	);
	let outcome: unknown;
	try {
		admitDispatch(root.beforeDispatch, error => kept.push(error));
	} catch (error) {
		outcome = error;
	}
	expect({ kept, told }).toEqual({ kept: [], told: [] });
	expect(outcome).toBe(cancellation);
	expect(root.refusal).toBeUndefined();
});

// Failure mode: the observer kept on the transport stops hearing a refusal its root accepted, or hears it twice, or
// hears it converted, so its owner keeps the request's input eligible or records the wrong value.
it.each(
	KEPT_OBSERVER_COMPOSITIONS.flatMap(([composition, owned]) =>
		REFUSALS.map(([value, refusal]) => [composition, value, owned, refusal] as const),
	),
)(
	"tells the observer kept on the transport, %s, and the request's own a refusal the root accepted, %s, once",
	async (_composition, _value, owned, refusal) => {
		const model = fixtureModel("kept-observer");
		const send = mock(async () => chatSse());
		const kept: unknown[] = [];
		const told: unknown[] = [];
		const context = { messages: [{ role: "user" as const, content: "hello", timestamp: 1 }] };
		const outcome = await stream(model, context, {
			apiKey: TEST_KEY,
			fetch: transportFetch(model, send, refusingAdmission(refusal).beforeDispatch, error => kept.push(error)),
			beforeDispatch: owned ? () => {} : undefined,
			onDispatchRefusal: error => told.push(error),
		})
			.result()
			.then(
				() => ({ rejected: false, error: undefined }),
				(error: unknown) => ({ rejected: true, error }),
			);
		expect({ kept: kept.length, told: told.length, rejected: outcome.rejected }).toEqual({
			kept: 1,
			told: 1,
			rejected: true,
		});
		expect(kept[0]).toBe(refusal);
		expect(told[0]).toBe(refusal);
		expect(outcome.error).toBe(refusal);
		expect(send).not.toHaveBeenCalled();
	},
);

// Failure mode: a throwing observer kept on the transport stops the next kept observer or the request's own from
// hearing the refusal, or replaces the refusal as the request's outcome.
it("tells every other owner a refusal the root accepted when one kept observer throws", async () => {
	const model = fixtureModel("kept-observer");
	const send = mock(async () => chatSse());
	const refusal = new RangeError("publication withdrawn");
	const second: unknown[] = [];
	const told: unknown[] = [];
	const throwing = transportFetch(model, send, refusingAdmission(refusal).beforeDispatch, () => {
		throw new Error("observer failed");
	});
	const context = { messages: [{ role: "user" as const, content: "hello", timestamp: 1 }] };
	const outcome = await stream(model, context, {
		apiKey: TEST_KEY,
		fetch: transportFetch(model, throwing, undefined, error => second.push(error)),
		onDispatchRefusal: error => told.push(error),
	})
		.result()
		.catch((error: unknown) => error);
	expect({ second, told }).toEqual({ second: [refusal], told: [refusal] });
	expect(outcome).toBe(refusal);
	expect(send).not.toHaveBeenCalled();
});

// Failure mode: a genuine provider failure of a send every admission admitted is told to an observer as a refusal.
it("tells no observer of a genuine provider failure of an admitted send", async () => {
	const model = fixtureModel("kept-observer");
	const send = mock(async () => Response.json({ error: { message: "rejected by test" } }, { status: 400 }));
	const kept: unknown[] = [];
	const told: unknown[] = [];
	const context = { messages: [{ role: "user" as const, content: "hello", timestamp: 1 }] };
	const result = await stream(model, context, {
		apiKey: TEST_KEY,
		fetch: transportFetch(
			model,
			send,
			() => {},
			error => kept.push(error),
		),
		beforeDispatch: () => {},
		onDispatchRefusal: error => told.push(error),
	}).result();
	expect(result.stopReason).toBe("error");
	expect({ kept, told }).toEqual({ kept: [], told: [] });
	expect(send).toHaveBeenCalledTimes(1);
});

// Failure mode: a cancellation that arrives after the root accepted a refusal replaces the refusal or reaches the
// kept observer in its place.
it("keeps a refusal the root accepted when the caller cancels right after it", async () => {
	const model = fixtureModel("kept-observer");
	const refusal = new RangeError("publication withdrawn");
	const send = mock(async () => new Response("{}"));
	const controller = new AbortController();
	const cancellation = new Error("caller cancelled after the refusal");
	const kept: unknown[] = [];
	const told: unknown[] = [];
	const { root, options } = rootDispatchOptions(
		{
			fetch: transportFetch(model, send, refusingAdmission(refusal).beforeDispatch, error => kept.push(error)),
			onDispatchRefusal: (error: unknown) => {
				told.push(error);
				controller.abort(cancellation);
			},
		},
		controller.signal,
	);
	const sendThrough = admittedFetch(model, options.fetch ?? send, root?.beforeDispatch, options.onDispatchRefusal);
	const outcome = await sendThrough(`${model.baseUrl}/responses/compact`, { method: "POST", body: "{}" }).catch(
		(error: unknown) => error,
	);
	expect({ kept, told, aborted: controller.signal.aborted }).toEqual({
		kept: [refusal],
		told: [refusal],
		aborted: true,
	});
	expect(outcome).toBe(refusal);
	expect(root?.outcome(cancellation)).toBe(refusal);
	expect(send).not.toHaveBeenCalled();
});

describe("default Anthropic transport", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	// Failure mode: the transport admits a request and then waits for its lazily loaded Cowork fetch, so a state change
	// scheduled right after the admission (a memory clear, a closed gate) lands before the request leaves.
	it("hands an admitted request to its lazily loaded transport with no wait after the admission", async () => {
		const model = modelFixture({
			id: "claude-cowork",
			api: "anthropic-messages",
			provider: "anthropic",
			baseUrl: "https://api.anthropic.com",
		});
		const events: string[] = [];
		let state = "as admitted";
		const handoff = (): never => {
			events.push(`handoff ${state}`);
			throw new Error("stub transport: no network");
		};
		// The Cowork transport hands the request to node:https, or to Bun's fetch when a proxy applies.
		const { preconnect } = globalThis.fetch;
		vi.spyOn(https, "request").mockImplementation(handoff);
		vi.spyOn(globalThis, "fetch").mockImplementation(Object.assign(() => handoff(), { preconnect }));
		const fetch = transportFetch(model, undefined, () => {
			events.push("admit");
			queueMicrotask(() => {
				state = "changed after admission";
				events.push("microtask");
			});
		});
		const outcome = await fetch("https://api.anthropic.com/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: "{}",
		}).catch((error: unknown) => error);
		expect(events).toEqual(["admit", "handoff as admitted", "microtask"]);
		expect(outcome).toMatchObject({ message: "stub transport: no network" });
	});
});

describe("unprintable refusal observer failures", () => {
	const failures = [
		["Error", new Error("observer failed")],
		["null-prototype", Object.create(null) as object],
		[
			"throwing-toString",
			{
				toString(): string {
					throw new Error("observer conversion failed");
				},
			},
		],
	] as const;

	it.each(failures)("keeps direct admission's refusal when its observer throws %s", (_label, failure) => {
		const refusal = new RangeError("direct admission refused");
		const observed: unknown[] = [];
		let outcome: unknown;
		try {
			admitDispatch(refusingAdmission(refusal).beforeDispatch, error => {
				observed.push(error);
				throw failure;
			});
		} catch (error) {
			outcome = error;
		}
		expect(outcome).toBe(refusal);
		expect(observed).toEqual([refusal]);
	});

	it.each(failures)(
		"keeps a request-root refusal and notifies every later owner after an observer throws %s",
		async (_label, failure) => {
			const model = fixtureModel("unprintable-observer");
			const refusal = new RangeError("request admission refused");
			const send = mock(async () => chatSse());
			const observed: unknown[][] = [[], [], []];
			const throwing = transportFetch(model, send, refusingAdmission(refusal).beforeDispatch, error => {
				observed[0].push(error);
				throw failure;
			});
			const { root, options } = rootDispatchOptions(
				{
					fetch: transportFetch(model, throwing, undefined, error => observed[1].push(error)),
					onDispatchRefusal: (error: unknown) => {
						observed[2].push(error);
						throw failure;
					},
				},
				undefined,
			);
			const sendThrough = admittedFetch(model, options.fetch, root?.beforeDispatch, options.onDispatchRefusal);
			const outcome = await sendThrough(`${model.baseUrl}/responses/compact`, { method: "POST" }).catch(
				(error: unknown) => error,
			);
			expect(outcome).toBe(refusal);
			expect(observed).toEqual([[refusal], [refusal], [refusal]]);
			expect(root?.outcome(new Error("later cleanup failed"))).toBe(refusal);
			expect(root?.signal.aborted).toBe(true);
			expect(send).not.toHaveBeenCalled();
		},
	);
});
