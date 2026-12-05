/**
 * W3C trace-context propagation on the shared inference transport: what an
 * installed injector writes lands on the dispatched request; nothing is stamped
 * when no injector is installed, the request already carries `traceparent`, or
 * the injector fails.
 */
import { afterEach, describe, expect, it } from "bun:test";
import type { Api, FetchImpl, Model } from "@oh-my-pi/pi-ai";
import { transportFetch } from "@oh-my-pi/pi-ai/utils/transport-fetch";
import {
	type TracePropagationInjector,
	setTracePropagationInjector,
	withTraceContext,
} from "@oh-my-pi/pi-ai/utils/trace-propagation";

const model = {
	id: "trace-model",
	name: "trace-model",
	api: "openai-completions" as Api,
	provider: "trace-test",
	baseUrl: "https://trace-test.invalid/v1",
} as Model<Api>;

const URL_ = "https://trace-test.invalid/v1/chat/completions";

interface Dispatched {
	headers: Record<string, string>;
}

function captureFetch(): { fetch: FetchImpl; dispatched: () => Dispatched } {
	let captured: Dispatched = { headers: {} };
	const fetch: FetchImpl = async (_input, init) => {
		const headers: Record<string, string> = {};
		const source = init?.headers;
		if (source instanceof Headers) for (const [k, v] of source) headers[k] = v;
		else if (source) Object.assign(headers, source);
		captured = { headers };
		return new Response("ok");
	};
	return { fetch, dispatched: () => captured };
}

afterEach(() => {
	setTracePropagationInjector(undefined);
});

describe("transport traceparent propagation", () => {
	it("stamps the injector's fields on the dispatched request", async () => {
		const { fetch, dispatched } = captureFetch();
		setTracePropagationInjector(set => {
			set("traceparent", "00-11111111111111111111111111111111-2222222222222222-01");
			set("tracestate", "congo=t61rcWkgMzE");
		});
		const sender = transportFetch(model, fetch);
		await sender(URL_, { method: "POST", body: "{}" });
		expect(dispatched().headers).toMatchObject({
			traceparent: "00-11111111111111111111111111111111-2222222222222222-01",
			tracestate: "congo=t61rcWkgMzE",
		});
	});

	it("keeps plain-object headers a plain object the caller can index", async () => {
		const { fetch, dispatched } = captureFetch();
		setTracePropagationInjector(set => set("traceparent", "00-33333333333333333333333333333333-4444444444444444-01"));
		const init = withTraceContext(URL_, { method: "POST", headers: { "X-Test": "keep" } });
		expect(init!.headers).toBeInstanceOf(Object);
		expect(init!.headers).not.toBeInstanceOf(Headers);
		await transportFetch(model, fetch)(URL_, init);
		expect(dispatched().headers).toMatchObject({
			"X-Test": "keep",
			traceparent: "00-33333333333333333333333333333333-4444444444444444-01",
		});
	});

	it("never overwrites a traceparent the request already carries, any casing", async () => {
		const { fetch, dispatched } = captureFetch();
		setTracePropagationInjector(set => set("traceparent", "00-55555555555555555555555555555555-6666666666666666-01"));
		await transportFetch(model, fetch)(URL_, {
			method: "POST",
			headers: { TraceParent: "00-77777777777777777777777777777777-8888888888888888-01" },
		});
		expect(dispatched().headers.traceparent).toBeUndefined();
		expect(dispatched().headers.TraceParent).toBe("00-77777777777777777777777777777777-8888888888888888-01");
	});

	it("adds no tracestate next to a traceparent the caller set", async () => {
		// A per-key guard would pair the caller's trace id with omp's trace state.
		const { fetch, dispatched } = captureFetch();
		setTracePropagationInjector(set => {
			set("traceparent", "00-55555555555555555555555555555555-6666666666666666-01");
			set("tracestate", "congo=t61rcWkgMzE");
		});
		await transportFetch(model, fetch)(URL_, {
			method: "POST",
			headers: { TraceParent: "00-77777777777777777777777777777777-8888888888888888-01" },
		});
		expect(dispatched().headers).toMatchObject({
			TraceParent: "00-77777777777777777777777777777777-8888888888888888-01",
		});
		expect(dispatched().headers.traceparent).toBeUndefined();
		expect(dispatched().headers.tracestate).toBeUndefined();
	});

	it("adds no traceparent next to a tracestate the caller set", async () => {
		// The inverse pairing: a lone caller-owned state is invalid on its own, so
		// a parent stamped beside it would be read as that trace's vendor state.
		const { fetch, dispatched } = captureFetch();
		setTracePropagationInjector(set => {
			set("traceparent", "00-55555555555555555555555555555555-6666666666666666-01");
			set("tracestate", "congo=t61rcWkgMzE");
		});
		await transportFetch(model, fetch)(URL_, {
			method: "POST",
			headers: { TraceState: "othervendor=abc" },
		});
		expect(dispatched().headers).toMatchObject({ TraceState: "othervendor=abc" });
		expect(dispatched().headers.traceparent).toBeUndefined();
		expect(dispatched().headers.tracestate).toBeUndefined();
	});

	it("forwards no propagator output beyond the two trace fields", async () => {
		// NodeSDK's default propagator set injects baggage (tenant/user ids) next
		// to the trace headers; a host's baggage must not reach a provider.
		const { fetch, dispatched } = captureFetch();
		setTracePropagationInjector(set => {
			set("traceparent", "00-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb-cccccccccccccccc-01");
			set("baggage", "tenant=acme,user-id=42");
		});
		await transportFetch(model, fetch)(URL_, { method: "POST", body: "{}" });
		expect(dispatched().headers.baggage).toBeUndefined();
		expect(dispatched().headers.traceparent).toBe("00-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb-cccccccccccccccc-01");
	});

	it("preserves every header of an entries-array header set", async () => {
		// Spreading an array into an object yields {"0": [k,v]}: the request
		// would ship no usable header at all.
		const { fetch, dispatched } = captureFetch();
		setTracePropagationInjector(set => set("traceparent", "00-dddddddddddddddddddddddddddddddd-eeeeeeeeeeeeeeee-01"));
		await transportFetch(model, fetch)(URL_, {
			method: "POST",
			headers: [
				["X-Test", "keep"],
				["Authorization", "Bearer token"],
			],
		});
		expect(dispatched().headers).toMatchObject({
			"x-test": "keep",
			authorization: "Bearer token",
			traceparent: "00-dddddddddddddddddddddddddddddddd-eeeeeeeeeeeeeeee-01",
		});
	});

	it("keeps the request when the injector throws", async () => {
		const { fetch, dispatched } = captureFetch();
		const broken: TracePropagationInjector = () => {
			throw new Error("no context manager");
		};
		setTracePropagationInjector(broken);
		const response = await transportFetch(model, fetch)(URL_, { method: "POST", body: "{}" });
		expect(response.status).toBe(200);
		expect(dispatched().headers.traceparent).toBeUndefined();
	});

	it("stamps a Request-carried header set without mutating the caller's init", async () => {
		const { fetch, dispatched } = captureFetch();
		setTracePropagationInjector(set => set("traceparent", "00-99999999999999999999999999999999-aaaaaaaaaaaaaaaa-01"));
		const callerHeaders = { "X-Test": "keep" };
		const request = new Request(URL_, { method: "POST", headers: callerHeaders });
		await transportFetch(model, fetch)(request, { headers: request.headers });
		expect(dispatched().headers).toMatchObject({
			// A `Headers` instance normalizes field names to lower case.
			"x-test": "keep",
			traceparent: "00-99999999999999999999999999999999-aaaaaaaaaaaaaaaa-01",
		});
		expect(callerHeaders).toEqual({ "X-Test": "keep" });
	});
});
