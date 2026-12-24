import { afterAll, describe, expect, it } from "bun:test";
import { createContext, runInContext } from "node:vm";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { SecretSourceRequest } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { createBrowserPrelude } from "@oh-my-pi/pi-coding-agent/tools/browser";
import { releaseAllTabs } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";
import {
	resolveSecretCall,
	scrubSecretFromError,
	scrubSecretFromValue,
} from "@oh-my-pi/pi-coding-agent/tools/browser/secret-fill";
import { ToolError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import { chromiumAvailable } from "./chromium-probe";

function makeSession(resolveSecret?: ToolSession["resolveSecret"]): ToolSession {
	return {
		cwd: process.cwd(),
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		settings: Settings.isolated({
			// Managed Chromium, whether or not omp's WebKit engine is installed on this machine.
			"browser.webkit": false,
			"browser.enabled": true,
			"browser.headless": true,
			"browser.cmux": false,
			"browser.tern": false,
			"tools.maxTimeout": 0,
		}),
		...(resolveSecret ? { resolveSecret } : {}),
	};
}

describe("browser fillSecret facade", () => {
	it("sends fillSecret with selector and options, and without selector on an element handle", async () => {
		const calls: unknown[] = [];
		const context = createContext({
			__omp_log__: () => {},
			__omp_prelude__: async (name: string, parameters: unknown) => {
				expect(name).toBe("browser");
				calls.push(parameters);
				return { text: "", details: { name: "login" } };
			},
		});
		runInContext(createBrowserPrelude(makeSession()).javascript, context);
		await runInContext(
			`(async () => {
				const tab = browser.tab("login");
				await tab.fillSecret("#password", { name: "github", field: "password", reason: "log in" });
				await tab.id(7).fillSecret({ name: "github" });
			})()`,
			context,
		);
		expect(calls).toEqual([
			{
				action: "call",
				name: "login",
				chain: [
					{
						method: "fillSecret",
						args: ["#password", { name: "github", field: "password", reason: "log in" }],
					},
				],
			},
			{
				action: "call",
				name: "login",
				chain: [
					{ method: "id", args: [7] },
					{ method: "fillSecret", args: [{ name: "github" }] },
				],
			},
		]);
	});
});

describe("resolveSecretCall", () => {
	it("rewrites tab.fillSecret to fill and passes the target to the secret source", async () => {
		const seen: { source: string; request: SecretSourceRequest }[] = [];
		const session = makeSession(async (source, request) => {
			seen.push({ source, request });
			return "hunter2";
		});
		const result = await resolveSecretCall(
			session,
			"login",
			[{ method: "fillSecret", args: ["#password", { name: "github", field: "password", reason: "log in" }] }],
			"https://github.test/login",
		);
		expect(seen).toEqual([
			{
				source: "ai-vault",
				request: {
					name: "github",
					field: "password",
					reason: "log in",
					tab: "login",
					url: "https://github.test/login",
					selector: "#password",
				},
			},
		]);
		expect(result.chain).toEqual([{ method: "fill", args: ["#password", "hunter2"] }]);
		expect(result.secret).toBe("hunter2");
	});

	it("rewrites an element-handle fillSecret without a selector", async () => {
		const seen: SecretSourceRequest[] = [];
		const session = makeSession(async (_source, request) => {
			seen.push(request);
			return "hunter2";
		});
		const result = await resolveSecretCall(
			session,
			"login",
			[
				{ method: "id", args: [7] },
				{ method: "fillSecret", args: [{ name: "github", source: "other" }] },
			],
			undefined,
		);
		expect(seen[0]?.selector).toBeUndefined();
		expect(seen[0]?.tab).toBe("login");
		expect(seen[0]?.url).toBeUndefined();
		expect(result.chain).toEqual([
			{ method: "id", args: [7] },
			{ method: "fill", args: ["hunter2"] },
		]);
	});

	it("leaves ordinary helper chains untouched", async () => {
		let called = false;
		const session = makeSession(async () => {
			called = true;
			return "x";
		});
		const chain = [{ method: "click", args: ["#go"] }];
		const result = await resolveSecretCall(session, "login", chain, undefined);
		expect(result.chain).toBe(chain);
		expect(result.secret).toBeUndefined();
		expect(called).toBe(false);
	});

	it("reports a missing source, an empty value, and unknown options", async () => {
		const chain = [{ method: "fillSecret", args: ["#password", { name: "github" }] }];
		await expect(resolveSecretCall(makeSession(), "login", chain, undefined)).rejects.toMatchObject({
			message: expect.stringContaining('No secret source "ai-vault"'),
		});
		await expect(
			resolveSecretCall(
				makeSession(async () => undefined),
				"login",
				chain,
				undefined,
			),
		).rejects.toMatchObject({ message: expect.stringContaining('returned no value for "github"') });
		await expect(
			resolveSecretCall(
				makeSession(async () => "x"),
				"login",
				[{ method: "fillSecret", args: ["#password", { name: "github", bogus: true }] }],
				undefined,
			),
		).rejects.toMatchObject({ message: expect.stringContaining('has no option "bogus"') });
	});

	it("scrubs the resolved secret from an error raised by the fill", () => {
		const error = new ToolError("typing s3cret-value failed on #password");
		const cleaned = scrubSecretFromError(error, "s3cret-value");
		expect(cleaned).toBeInstanceOf(ToolError);
		expect((cleaned as Error).message).toBe("typing [secret] failed on #password");
	});

	it("scrubs the resolved secret from a fill warning or richer return value", () => {
		expect(scrubSecretFromValue("the field shows s3cret; set s3cret", "s3cret")).toBe(
			"the field shows [secret]; set [secret]",
		);
		expect(scrubSecretFromValue({ note: "got s3cret", ok: true }, "s3cret")).toEqual({
			note: "got [secret]",
			ok: true,
		});
		expect(scrubSecretFromValue({ ok: true }, "s3cret")).toEqual({ ok: true });
	});
});

const CHROMIUM_AVAILABLE = await chromiumAvailable();

describe.skipIf(!CHROMIUM_AVAILABLE)("browser fillSecret end to end", () => {
	afterAll(async () => {
		await releaseAllTabs({ kill: true });
	});

	it("fills a page field with the resolved secret and returns no trace of it", async () => {
		const requests: SecretSourceRequest[] = [];
		const session = makeSession(async (_source, request) => {
			requests.push(request);
			return "hunter2";
		});
		const prelude = createBrowserPrelude(session);
		const name = `secret-${crypto.randomUUID()}`;
		const context = { session, toolCallId: `secret-${crypto.randomUUID()}` };
		const invoke = (parameters: Record<string, unknown>) => prelude.invoke!({ name, ...parameters }, context);
		const url = `data:text/html,${encodeURIComponent('<input id="password" type="password">')}`;
		await invoke({ action: "open", url });
		try {
			const result = await invoke({
				action: "call",
				chain: [
					{ method: "fillSecret", args: ["#password", { name: "github", field: "password", reason: "test" }] },
				],
			});
			expect(requests).toHaveLength(1);
			expect(requests[0]).toMatchObject({
				name: "github",
				field: "password",
				reason: "test",
				tab: name,
				selector: "#password",
			});
			expect(requests[0]?.url?.startsWith("data:text/html")).toBe(true);
			expect(JSON.stringify(result.details)).not.toContain("hunter2");
			const value = await invoke({
				action: "run",
				code: 'return await tab.evaluate(() => document.querySelector("#password").value)',
			});
			expect((value.details as { value?: unknown } | undefined)?.value).toBe("hunter2");
		} finally {
			await invoke({ action: "close", kill: true }).catch(() => undefined);
		}
	});
});
