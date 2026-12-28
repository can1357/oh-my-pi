import { afterEach, beforeEach } from "bun:test";
import { createBrowserPrelude } from "@oh-my-pi/pi-coding-agent/tools/browser";
import { cleanUpBrowser as disposeBrowsers, managedChromiumSession as headlessChromiumSession } from "./ucodingagen7";

export { disposeBrowsers, headlessChromiumSession };

/** The `value` a browser action returned in its details. */
export function valueOf<T = unknown>(result: { details?: unknown }): T {
	return (result.details as { value?: T } | undefined)?.value as T;
}

/** The browser prelude over {@link headlessChromiumSession}, with shorthands for `run` and single-step `call`. */
export function browserHost(cwd?: string) {
	const session = headlessChromiumSession(cwd);
	const prelude = createBrowserPrelude(session);
	const invoke = (parameters: unknown) => prelude.invoke(parameters, { session, toolCallId: "browser-test" });
	return {
		session,
		invoke,
		run: async <T = unknown>(name: string, code: string, extra: object = {}) =>
			valueOf<T>(await invoke({ action: "run", name, code, ...extra })),
		call: async <T = unknown>(name: string, method: string, ...args: unknown[]) =>
			valueOf<T>(await invoke({ action: "call", name, chain: [{ method, args }] })),
	};
}

/** Serves `routes[pathname]` (or `routes["*"]`) as HTML on a free 127.0.0.1 port. */
export function serveHtml(routes: Record<string, string>, headers: Record<string, string> = {}) {
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: request =>
			new Response(routes[new URL(request.url).pathname] ?? routes["*"], {
				headers: { "content-type": "text/html", ...headers },
			}),
	});
	return { server, url: `http://127.0.0.1:${server.port}/` };
}

/** Clears `keys` from the environment before each test of the calling scope and restores them after. */
export function isolateEnv(keys: readonly string[]): void {
	let saved: (string | undefined)[] = [];
	beforeEach(() => {
		saved = keys.map(key => process.env[key]);
		for (const key of keys) delete process.env[key];
	});
	afterEach(() => {
		keys.forEach((key, i) => {
			const value = saved[i];
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		});
	});
}
