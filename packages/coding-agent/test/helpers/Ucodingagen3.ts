import { spyOn } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createBrowserPrelude } from "@oh-my-pi/pi-coding-agent/tools/browser";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools/index";
import { CmuxSocketClient } from "@oh-my-pi/pi-coding-agent/tools/browser/cmux/socket-client";
import { getTabsMapForTest, releaseTab } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";

type Reply = Record<string, unknown>;
type RequestHandler = (
	method: string,
	params: Record<string, unknown>,
) => Reply | undefined | Promise<Reply | undefined>;

export function mockCmux(
	options: {
		request?: RequestHandler;
		connect?: () => Promise<void>;
		close?: () => void;
		surface?: string;
	} = {},
) {
	const connect = spyOn(CmuxSocketClient.prototype, "connect").mockImplementation(options.connect ?? (async () => {}));
	const close = spyOn(CmuxSocketClient.prototype, "close").mockImplementation(options.close ?? (() => {}));
	const request = spyOn(CmuxSocketClient.prototype, "request").mockImplementation(async (method, params) => {
		const reply = await options.request?.(method, params);
		if (reply !== undefined) return reply;
		switch (method) {
			case "browser.open_split":
				return { surface_id: options.surface ?? "surface-test", url: "about:blank" };
			case "browser.url.get":
				return { url: "about:blank" };
			case "browser.snapshot":
				return { page: { html: "" } };
			case "browser.eval":
				return { value: "" };
			default:
				return {};
		}
	});
	return { connect, close, request };
}

export async function releaseBrowserTestTabs(): Promise<void> {
	// oxlint-disable-next-line unicorn/no-useless-spread -- releases mutate the shared map
	for (const name of [...getTabsMapForTest().keys()]) await releaseTab(name, { kill: false });
}

function value<T>(result: { details?: unknown }): T {
	const { details } = result;
	if (!details || typeof details !== "object") throw new Error("Browser returned no details");
	return (details as { value?: T }).value as T;
}

export function chromiumHost(toolCallId: string, cwd = process.cwd()) {
	const session: ToolSession = {
		cwd,
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated({
			"browser.webkit": false,
			"browser.enabled": true,
			"browser.headless": true,
			"browser.cmux": false,
			"browser.tern": false,
			"tools.maxTimeout": 0,
		}),
	};
	const prelude = createBrowserPrelude(session);
	const invoke = (parameters: unknown, signal?: AbortSignal) =>
		prelude.invoke(parameters, { session, toolCallId, signal });
	return {
		invoke,
		tab(name: string) {
			const rawRun = (code: string, timeout?: number, signal?: AbortSignal) =>
				invoke({ action: "run", name, code, ...(timeout === undefined ? {} : { timeout }) }, signal);
			return {
				open: (url: string, options?: { timeout?: number; persist?: boolean; app?: string }) =>
					invoke({ action: "open", name, url, ...options }),
				close: (kill = false) => invoke({ action: "close", name, kill }),
				rawRun,
				run: async <T = unknown>(code: string, timeout?: number, signal?: AbortSignal) =>
					value<T>(await rawRun(code, timeout, signal)),
				call: async <T = unknown>(method: string, ...args: unknown[]) =>
					value<T>(await invoke({ action: "call", name, chain: [{ method, args }] })),
				chain: async <T = unknown>(...steps: [string, ...unknown[]][]) =>
					value<T>(
						await invoke({ action: "call", name, chain: steps.map(([method, ...args]) => ({ method, args })) }),
					),
			};
		},
		list: async <T = unknown>() => value<T>(await invoke({ action: "tabs" })),
	};
}
