import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { clearCustomApis, registerCustomApi } from "@oh-my-pi/pi-ai/api-registry";
import { stream, streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { createRequestDebugSession } from "@oh-my-pi/pi-ai/utils/request-debug";
import * as requestDebug from "@oh-my-pi/pi-ai/utils/request-debug";
import { lastDispatchOrigin, transportFetch } from "@oh-my-pi/pi-ai/utils/transport-fetch";
import { removeWithRetries } from "../../utils/src/temp";
import { assistantMessage, testModel } from "./helpers/uai2";

const enc = new TextEncoder();
const debugModel = testModel("req-debug-test", "test", "debug-model", {
	baseUrl: "https://provider.test",
	reasoning: false,
	contextWindow: 4096,
	maxTokens: 1024,
});
const HI = { messages: [{ role: "user" as const, content: "hi", timestamp: 0 }] };

let previousDebugFlag: string | undefined;
let previousCwd: string;
let tempDir: string;

beforeEach(async () => {
	previousDebugFlag = Bun.env.PI_REQ_DEBUG;
	Bun.env.PI_REQ_DEBUG = "1";
	previousCwd = process.cwd();
	tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-req-debug-"));
	process.chdir(tempDir);
});

afterEach(async () => {
	clearCustomApis();
	vi.restoreAllMocks();
	process.chdir(previousCwd);
	if (previousDebugFlag === undefined) delete Bun.env.PI_REQ_DEBUG;
	else Bun.env.PI_REQ_DEBUG = previousDebugFlag;
	await removeWithRetries(tempDir);
});

const debugFiles = async () => (await fs.readdir(tempDir)).filter(f => /^rr-session-\d+\.json$/.test(f));

/** The latest request dump (rr-session-N.json, parsed) and its response log (rr-session-N.res.log) split at the headers. */
async function latestDump(paths?: { requestPath: string; responsePath: string }) {
	if (!paths) {
		const files = await debugFiles();
		const id = Math.max(...files.map(f => Number(f.match(/\d+/)![0])));
		paths = {
			requestPath: path.join(tempDir, `rr-session-${id}.json`),
			responsePath: path.join(tempDir, `rr-session-${id}.res.log`),
		};
	}
	const raw = await fs.readFile(paths.requestPath, "utf8");
	const log = await fs.readFile(paths.responsePath);
	const separator = log.indexOf("\r\n\r\n");
	expect(separator).toBeGreaterThanOrEqual(0);
	return {
		raw: raw + log.toString(),
		request: JSON.parse(raw) as Record<string, unknown>,
		headers: log.subarray(0, separator).toString(),
		body: new Uint8Array(log.subarray(separator + 4)),
	};
}

const post = (fetchImpl: FetchImpl, url: string, init: RequestInit = {}) =>
	transportFetch(debugModel, fetchImpl)(url, { method: "POST", ...init });

/** Custom API whose only side effect is one POST through `options.fetch`. */
function registerDebugApi(): void {
	registerCustomApi("req-debug-test", (_model, _context, options) => {
		const events = new AssistantMessageEventStream();
		void (async () => {
			const response = await options!.fetch!("https://provider.test/custom", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ ok: true }),
			});
			await response.text();
			events.end(
				assistantMessage([{ type: "text", text: "done" }], {
					provider: "test",
					api: "req-debug-test",
					model: "debug-model",
					stopReason: "stop",
				}),
			);
		})().catch(error => events.fail(error));
		return events;
	});
}

describe("PI_REQ_DEBUG request/response recording", () => {
	it.each(["publication", "cancellation"] as const)(
		"refuses HTTP %s withdrawn during awaited debug preparation before recording a dispatch",
		async reason => {
			const createSession = requestDebug.createFetchRequestDebugSession;
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			vi.spyOn(requestDebug, "createFetchRequestDebugSession").mockImplementation(async (...args) => {
				const session = await createSession(...args);
				entered.resolve();
				await release.promise;
				return session;
			});
			const controller = new AbortController();
			const refusal = new RangeError("publication withdrawn");
			let withdrawn = false;
			const bodies: unknown[] = [];
			const model = { ...debugModel, provider: `debug-refusal-${reason}` };
			const fetch = transportFetch(
				model,
				async (_input, init) => {
					bodies.push(init?.body);
					return new Response("accepted");
				},
				() => {
					if (withdrawn) throw refusal;
				},
			);
			const pending = fetch("https://provider.test/refused", {
				method: "POST",
				signal: controller.signal,
				body: "WITHDRAWN MEMORY",
			});
			try {
				await entered.promise;
				if (reason === "cancellation") controller.abort(refusal);
				else withdrawn = true;
				release.resolve();
				const outcome = await pending.catch(error => error);
				expect(bodies).toEqual([]);
				expect(outcome).toBe(refusal);
				expect(lastDispatchOrigin(model)).toBeUndefined();
				withdrawn = false;
				await (await fetch("https://provider.test/recovered", { method: "POST", body: "RECOVERED MEMORY" })).text();
				expect(bodies).toEqual(["RECOVERED MEMORY"]);
				expect(lastDispatchOrigin(model)).toBe("https://provider.test");
			} finally {
				release.resolve();
				await pending.catch(() => {});
			}
		},
	);

	it("writes nothing when the flag is disabled", async () => {
		delete Bun.env.PI_REQ_DEBUG;
		await (await post(async () => new Response("ok"), "https://provider.test/off")).text();
		expect(await fs.readdir(tempDir)).toEqual([]);
	});

	it("records every fetch while the env flag is enabled", async () => {
		let calls = 0;
		const fetchImpl: FetchImpl = async () => {
			calls += 1;
			return new Response(calls === 1 ? "first" : "second", { headers: { "x-call": String(calls) } });
		};
		for (const name of ["first", "second"]) {
			const init = { headers: { "content-type": "application/json" }, body: JSON.stringify({ [name]: true }) };
			await (await post(fetchImpl, `https://provider.test/${name}`, init)).text();
		}
		expect(await debugFiles()).toHaveLength(2);
		const dump = await latestDump();
		expect(dump.request).toMatchObject({
			protocol: "http",
			method: "POST",
			url: "https://provider.test/second",
			body: { second: true },
		});
		expect(dump.headers).toContain("x-call: 2");
		expect(new TextDecoder().decode(dump.body)).toBe("second");
	});

	it("records request JSON before fetch and raw response bytes after headers, redacting credentials", async () => {
		const responseBody = new Uint8Array([0x66, 0x69, 0x72, 0x73, 0x74, 0x00, 0xff, 0x0a]);
		const chunks = [responseBody.subarray(0, 5), responseBody.subarray(5)];
		const fetchImpl: FetchImpl = async () =>
			new Response(
				new ReadableStream<Uint8Array>({
					pull(controller) {
						const chunk = chunks.shift();
						if (chunk) controller.enqueue(chunk);
						else controller.close();
					},
				}),
				{
					status: 201,
					statusText: "Created",
					headers: {
						"x-request-id": "resp-1",
						"content-type": "text/plain",
						"set-cookie": "session=cookie-secret",
					},
				},
			);
		const body = { model: "debug-model", messages: [{ role: "user", content: "hi" }] };
		const response = await post(fetchImpl, "https://provider.test/v1/messages", {
			headers: {
				"content-type": "application/json",
				authorization: "Bearer request-secret",
				"x-goog-api-key": "goog-secret",
			},
			body: JSON.stringify(body),
		});
		expect(new Uint8Array(await response.arrayBuffer())).toEqual(responseBody);

		const dump = await latestDump();
		expect(dump.request).toMatchObject({
			protocol: "http",
			method: "POST",
			url: "https://provider.test/v1/messages",
			body,
		});
		expect(dump.request.headers).toMatchObject({
			authorization: "[redacted]",
			"x-goog-api-key": "[redacted]",
			"content-type": "application/json",
		});
		for (const line of [
			"HTTP 201 Created",
			"content-type: text/plain",
			"x-request-id: resp-1",
			"set-cookie: [redacted]",
		]) {
			expect(dump.headers).toContain(line);
		}
		expect(dump.body).toEqual(responseBody);
		for (const secret of ["request-secret", "goog-secret", "cookie-secret"]) expect(dump.raw).not.toContain(secret);
	});

	it("redacts credential headers given as a record, as socket transports pass them", async () => {
		const session = await createRequestDebugSession({
			protocol: "websocket",
			method: "POST",
			url: "wss://provider.test/v1/responses",
			headers: { Authorization: "Bearer request-secret", "OpenAI-Beta": "responses=v1" },
		});
		const log = await session.openResponseLog("WebSocket 101 Switching Protocols", {
			"Set-Cookie": ["a=cookie-secret", "b=cookie-secret"],
			"x-request-id": "resp-3",
		});
		await log.close();
		const dump = await latestDump(session);
		expect(dump.raw).not.toContain("request-secret");
		expect(dump.raw).not.toContain("cookie-secret");
		expect(dump.request.headers).toEqual({ Authorization: "[redacted]", "OpenAI-Beta": "responses=v1" });
		expect(dump.headers).toContain("Set-Cookie: [redacted]");
	});

	it("keeps the partial response log when the response body is cancelled", async () => {
		const firstChunk = enc.encode("partial");
		let sent = false;
		const fetchImpl: FetchImpl = async () =>
			new Response(
				new ReadableStream<Uint8Array>({
					pull(controller) {
						if (sent) return;
						sent = true;
						controller.enqueue(firstChunk);
					},
				}),
				{ status: 201, statusText: "Created", headers: { "content-type": "text/plain" } },
			);
		const reader = (await post(fetchImpl, "https://provider.test/stream")).body!.getReader();
		expect((await reader.read()).value).toEqual(firstChunk);
		await reader.cancel("turn aborted");
		const dump = await latestDump();
		expect(dump.headers).toContain("HTTP 201 Created");
		expect(dump.body).toEqual(firstChunk);
	});

	it("wraps provider fetch options with request debug recording", async () => {
		registerDebugApi();
		const fetchMock: FetchImpl = async () => new Response("ok", { headers: { "x-debug": "yes" } });
		await stream(debugModel, HI, { apiKey: "key", fetch: fetchMock }).result();
		const dump = await latestDump();
		expect(dump.request).toMatchObject({ url: "https://provider.test/custom", body: { ok: true } });
		expect(dump.headers).toContain("x-debug: yes");
		expect(new TextDecoder().decode(dump.body)).toBe("ok");
	});

	it("records one dump per request when streamSimple re-enters the request path for auth retry", async () => {
		registerDebugApi();
		let calls = 0;
		const fetchMock: FetchImpl = async () => {
			calls += 1;
			return new Response("ok");
		};
		// A resolver-form apiKey routes streamSimpleRequest through its retry wrapper, which calls it again.
		await streamSimple(debugModel, HI, { apiKey: async () => "key", fetch: fetchMock }).result();
		expect(calls).toBe(1);
		expect(await debugFiles()).toHaveLength(1);
	});
});
