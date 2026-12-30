import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createContext, runInContext } from "node:vm";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { SecretSourceRequest } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { createBrowserPrelude } from "@oh-my-pi/pi-coding-agent/tools/browser";
import {
	expectSecretTarget,
	planSecretFill,
	runSecretFill,
	scrubSecretFromError,
	scrubSecretFromValue,
	type SecretFillRunRequest,
} from "@oh-my-pi/pi-coding-agent/tools/browser/secret-fill";
import { releaseAllTabs } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";
import { ToolError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import { chromiumAvailable } from "./chromium-probe";

function makeSession(
	resolveSecret?: ToolSession["resolveSecret"],
	hasSecretSource?: ToolSession["hasSecretSource"],
): ToolSession {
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
		...(hasSecretSource ? { hasSecretSource } : {}),
	};
}

const fillChain = [
	{ method: "fillSecret", args: ["#password", { name: "github", field: "password", reason: "log in" }] },
];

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

describe("planSecretFill", () => {
	it("returns null for ordinary chains and parses tab and element-handle targets", () => {
		const ordinary = [{ method: "click", args: ["#go"] }];
		expect(planSecretFill(ordinary)).toBeNull();
		expect(planSecretFill(fillChain)).toEqual({
			source: "ai-vault",
			name: "github",
			field: "password",
			reason: "log in",
			target: { kind: "selector", selector: "#password" },
		});
		const element = planSecretFill([
			{ method: "id", args: [7] },
			{ method: "fillSecret", args: [{ name: "github", source: "other" }] },
		]);
		expect(element).toEqual({
			source: "other",
			name: "github",
			target: { kind: "handle", handle: { method: "id", args: [7] } },
		});
	});

	it("rejects unknown options, a non-CSS selector shape and frame handles", () => {
		expect(() =>
			planSecretFill([{ method: "fillSecret", args: ["#password", { name: "github", bogus: true }] }]),
		).toThrow('has no option "bogus"');
		expect(() => planSecretFill([{ method: "fillSecret", args: ["", { name: "github" }] }])).toThrow(
			"non-empty CSS selector",
		);
		expect(() =>
			planSecretFill([
				{ method: "frame", args: ["#frame"] },
				{ method: "fillSecret", args: [{ name: "github" }] },
			]),
		).toThrow("supported on the tab or on tab.id(n)/tab.ref(id) only");
	});
});

describe("expectSecretTarget", () => {
	it("accepts HTTPS and loopback HTTP origins, and rejects insecure or changed origins with fixed messages", () => {
		expect(expectSecretTarget({ ok: true, url: "https://github.test/login", origin: "https://github.test" })).toEqual(
			{
				url: "https://github.test/login",
				origin: "https://github.test",
			},
		);
		expect(expectSecretTarget({ ok: true, url: "http://127.0.0.1:8080/", origin: "http://127.0.0.1:8080" })).toEqual({
			url: "http://127.0.0.1:8080/",
			origin: "http://127.0.0.1:8080",
		});
		expect(() =>
			expectSecretTarget({
				ok: false,
				code: "insecure",
				url: "http://example.test/",
				origin: "http://example.test",
			}),
		).toThrow("requires an HTTPS page");
		expect(() => expectSecretTarget({ ok: false, code: "origin" })).toThrow(
			"origin changed while the secret was pending",
		);
		for (const code of ["missing", "password", "top-level", "editable", "visible"]) {
			expect(() => expectSecretTarget({ ok: false, code })).toThrow("visible, editable, top-level password input");
		}
		expect(() => expectSecretTarget({ ok: false, code: "selector" })).toThrow("must be a CSS selector");
		expect(() => expectSecretTarget("not a result")).toThrow("visible, editable, top-level password input");
	});
});

describe("runSecretFill", () => {
	it("checks the page before asking the source, excludes approval time from the fill budget, and scrubs the result", async () => {
		let clock = 0;
		const requests: SecretSourceRequest[] = [];
		const runs: SecretFillRunRequest[] = [];
		const notices: string[] = [];
		const session = makeSession(
			async (source, request) => {
				expect(source).toBe("ai-vault");
				requests.push(request);
				clock += 60_000; // an approval dialog the user ponders for a minute
				return "hunter2";
			},
			() => true,
		);
		const plan = planSecretFill(fillChain)!;
		const result = await runSecretFill({
			session,
			tab: "login",
			plan,
			timeoutMs: 5_000,
			onNotice: text => notices.push(text),
			now: () => clock,
			run: async request => {
				runs.push(request);
				if ("callChain" in request) {
					clock += 250;
					return {
						displays: [],
						returnValue: { ok: true, url: "https://github.test/login", origin: "https://github.test" },
					};
				}
				request.onNotice?.("value hunter2 submitted");
				return {
					displays: [{ type: "text", text: "typed hunter2" }],
					returnValue: "notice: hunter2",
				};
			},
		});
		expect(requests).toEqual([
			{
				name: "github",
				field: "password",
				reason: "log in",
				tab: "login",
				url: "https://github.test/login",
				selector: "#password",
			},
		]);
		expect(runs).toHaveLength(2);
		expect(runs[0]).toMatchObject({ timeoutMs: 5_000 });
		expect(runs[1]).toMatchObject({ timeoutMs: 4_750 });
		expect(notices).toEqual(["value [secret] submitted"]);
		expect(result.displays).toEqual([{ type: "text", text: "typed [secret]" }]);
		expect(result.returnValue).toBe("notice: [secret]");
	});

	it("distinguishes an unregistered source from an empty value", async () => {
		const plan = planSecretFill(fillChain)!;
		const run = async (): Promise<{ displays: unknown; returnValue: unknown }> => {
			throw new Error("must not run");
		};
		await expect(
			runSecretFill({
				session: makeSession(
					async () => "x",
					() => false,
				),
				tab: "login",
				plan,
				timeoutMs: 1_000,
				run,
			}),
		).rejects.toMatchObject({ message: expect.stringContaining('No secret source "ai-vault" is registered') });
		await expect(
			runSecretFill({ session: makeSession(), tab: "login", plan, timeoutMs: 1_000, run }),
		).rejects.toMatchObject({ message: expect.stringContaining('No secret source "ai-vault" is registered') });
		await expect(
			runSecretFill({
				session: makeSession(
					async () => undefined,
					() => true,
				),
				tab: "login",
				plan,
				timeoutMs: 1_000,
				run: async () => ({
					displays: [],
					returnValue: { ok: true, url: "https://github.test/", origin: "https://github.test" },
				}),
			}),
		).rejects.toMatchObject({ message: expect.stringContaining('returned no value for "github"') });
	});

	it("replaces resolver diagnostics with a fixed error", async () => {
		const secret = "s3cret-value-123";
		let ran = false;
		const caught = await runSecretFill({
			session: makeSession(
				async () => {
					throw new Error(`CLI failed with ${secret}`);
				},
				() => true,
			),
			tab: "login",
			plan: planSecretFill(fillChain)!,
			timeoutMs: 1_000,
			run: async () => {
				ran = true;
				return {
					displays: [],
					returnValue: { ok: true, url: "https://github.test/", origin: "https://github.test" },
				};
			},
		}).then(
			() => undefined,
			(error: unknown) => error,
		);
		expect(caught).toBeInstanceOf(ToolError);
		expect((caught as Error).message).toBe('Secret source "ai-vault" failed to provide "github".');
		expect((caught as Error).message).not.toContain(secret);
		expect((caught as Error).message).not.toContain("CLI failed");
		expect(ran).toBe(true);
	});

	it("refuses an ineligible page before asking the source", async () => {
		let asked = false;
		await expect(
			runSecretFill({
				session: makeSession(
					async () => {
						asked = true;
						return "hunter2";
					},
					() => true,
				),
				tab: "login",
				plan: planSecretFill(fillChain)!,
				timeoutMs: 1_000,
				run: async () => ({ displays: [], returnValue: { ok: false, code: "insecure" } }),
			}),
		).rejects.toMatchObject({ message: expect.stringContaining("requires an HTTPS page") });
		expect(asked).toBe(false);
	});

	it("maps a post-approval origin refusal and scrubs fill errors", async () => {
		const session = makeSession(
			async () => "hunter2",
			() => true,
		);
		const plan = planSecretFill(fillChain)!;
		let calls = 0;
		await expect(
			runSecretFill({
				session,
				tab: "login",
				plan,
				timeoutMs: 1_000,
				run: async () => {
					calls++;
					if (calls === 1) {
						return {
							displays: [],
							returnValue: { ok: true, url: "https://github.test/", origin: "https://github.test" },
						};
					}
					return { displays: [], returnValue: { __ompSecretFillRefusal: "origin" } };
				},
			}),
		).rejects.toMatchObject({ message: expect.stringContaining("origin changed while the secret was pending") });
		calls = 0;
		await expect(
			runSecretFill({
				session,
				tab: "login",
				plan,
				timeoutMs: 1_000,
				run: async () => {
					calls++;
					if (calls === 1) {
						return {
							displays: [],
							returnValue: { ok: true, url: "https://github.test/", origin: "https://github.test" },
						};
					}
					throw new Error("typing hunter2 failed on #password");
				},
			}),
		).rejects.toMatchObject({ message: "typing [secret] failed on #password" });
	});

	it("scrubs the resolved secret from errors and values", () => {
		const error = new ToolError("typing s3cret-value failed on #password");
		const cleaned = scrubSecretFromError(error, "s3cret-value");
		expect(cleaned).toBeInstanceOf(ToolError);
		expect((cleaned as Error).message).toBe("typing [secret] failed on #password");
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
	let server: ReturnType<typeof Bun.serve>;
	let other: ReturnType<typeof Bun.serve>;
	let base: string;
	let otherBase: string;

	beforeAll(() => {
		server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request) {
				const { pathname } = new URL(request.url);
				if (pathname === "/hidden") {
					return new Response('<input id="password" type="password" style="display:none">', {
						headers: { "content-type": "text/html" },
					});
				}
				if (pathname === "/fields") {
					return new Response(
						'<input id="main" type="password"><input id="readonly" type="password" readonly><input id="disabled" type="password" disabled><input id="text" type="text"><iframe src="/password"></iframe>',
						{ headers: { "content-type": "text/html" } },
					);
				}
				return new Response('<input id="password" type="password">', {
					headers: { "content-type": "text/html" },
				});
			},
		});
		other = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () =>
				new Response('<input id="password" type="password">', { headers: { "content-type": "text/html" } }),
		});
		base = `http://127.0.0.1:${server.port}`;
		otherBase = `http://127.0.0.1:${other.port}`;
	});

	afterAll(async () => {
		server?.stop(true);
		other?.stop(true);
		await releaseAllTabs({ kill: true });
	});

	function harness(resolve: ToolSession["resolveSecret"], has?: ToolSession["hasSecretSource"]) {
		const session = makeSession(resolve, has ?? (() => true));
		const prelude = createBrowserPrelude(session);
		const name = `secret-${crypto.randomUUID()}`;
		const context = { session, toolCallId: `secret-${crypto.randomUUID()}` };
		const invoke = (parameters: Record<string, unknown>) => prelude.invoke!({ name, ...parameters }, context);
		return { name, invoke };
	}

	it("fills a password field, leaves no trace in the result, and refuses ineligible targets", async () => {
		const requests: SecretSourceRequest[] = [];
		const { invoke } = harness(async (_source, request) => {
			requests.push(request);
			return "hunter2";
		});
		await invoke({ action: "open", url: `${base}/password` });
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
				url: `${base}/password`,
				selector: "#password",
			});
			expect(JSON.stringify(result.details)).not.toContain("hunter2");
			const value = await invoke({
				action: "run",
				code: 'return await tab.evaluate(() => document.querySelector("#password").value)',
			});
			expect((value.details as { value?: unknown } | undefined)?.value).toBe("hunter2");

			// A second fill must refuse without asking the source again: none of these is a visible,
			// editable, top-level password input.
			await invoke({ action: "call", chain: [{ method: "goto", args: [`${base}/fields`] }] });
			for (const selector of ["#password", "#readonly", "#disabled", "#text", "#missing"]) {
				await expect(
					invoke({
						action: "call",
						chain: [{ method: "fillSecret", args: [selector, { name: "github" }] }],
					}),
				).rejects.toThrow(/visible, editable, top-level password input|no element matched/);
			}
			expect(requests).toHaveLength(1);
			await invoke({ action: "call", chain: [{ method: "goto", args: [`${base}/hidden`] }] });
			await expect(
				invoke({
					action: "call",
					chain: [{ method: "fillSecret", args: ["#password", { name: "github" }] }],
				}),
			).rejects.toThrow("hidden");
			expect(requests).toHaveLength(1);

			// data: URLs are not a secure origin.
			await invoke({
				action: "call",
				chain: [{ method: "goto", args: ["data:text/html,<input id=password type=password>"] }],
			});
			await expect(
				invoke({
					action: "call",
					chain: [{ method: "fillSecret", args: ["#password", { name: "github" }] }],
				}),
			).rejects.toThrow("requires an HTTPS page");
			expect(requests).toHaveLength(1);
		} finally {
			await invoke({ action: "close", kill: true }).catch(() => undefined);
		}
	});

	it("fills through an observed element handle", async () => {
		const { invoke } = harness(async () => "hunter2");
		await invoke({ action: "open", url: `${base}/password` });
		try {
			const observed = await invoke({ action: "call", chain: [{ method: "observe", args: [] }] });
			const elements = (observed.details as { value?: { elements?: Array<{ id: number }> } }).value?.elements;
			const field = elements?.[0];
			expect(field).toBeDefined();
			await invoke({
				action: "call",
				chain: [
					{ method: "id", args: [field!.id] },
					{ method: "fillSecret", args: [{ name: "github" }] },
				],
			});
			const value = await invoke({
				action: "run",
				code: 'return await tab.evaluate(() => document.querySelector("#password").value)',
			});
			expect((value.details as { value?: unknown } | undefined)?.value).toBe("hunter2");
		} finally {
			await invoke({ action: "close", kill: true }).catch(() => undefined);
		}
	});

	it("refuses when the page origin changes while the source waits for approval", async () => {
		const requests: SecretSourceRequest[] = [];
		const holder: { invoke?: (parameters: Record<string, unknown>) => Promise<{ details?: unknown }> } = {};
		const { invoke } = harness(async (_source, request) => {
			requests.push(request);
			await holder.invoke!({
				action: "call",
				chain: [{ method: "goto", args: [`${otherBase}/password`] }],
			});
			return "hunter2";
		});
		holder.invoke = invoke;
		await invoke({ action: "open", url: `${base}/password` });
		try {
			await expect(
				invoke({
					action: "call",
					chain: [{ method: "fillSecret", args: ["#password", { name: "github" }] }],
				}),
			).rejects.toThrow("origin changed while the secret was pending");
			expect(requests).toHaveLength(1);
			const value = await invoke({
				action: "run",
				code: 'return await tab.evaluate(() => document.querySelector("#password").value)',
			});
			expect((value.details as { value?: unknown } | undefined)?.value).toBe("");
		} finally {
			await invoke({ action: "close", kill: true }).catch(() => undefined);
		}
	});
});
