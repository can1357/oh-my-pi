import { expect, it, mock } from "bun:test";
import { lastDispatchOrigin, transportFetch } from "@oh-my-pi/pi-ai/utils/transport-fetch";
import { modelFixture } from "./helpers/uai9";

function transportFixture(id: string, onAdmit: () => void) {
	const model = modelFixture({
		id,
		api: "openai-completions",
		provider: `test-${id}`,
		baseUrl: `https://${id}.invalid/v1`,
	});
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
