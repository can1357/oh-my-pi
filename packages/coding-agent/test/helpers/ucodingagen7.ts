import * as fs from "node:fs/promises";
import * as os from "node:os";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { AuthStorage, FetchImpl } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExecutorBackendResult } from "@oh-my-pi/pi-coding-agent/eval/backend";
import { disposeAllVmContexts } from "@oh-my-pi/pi-coding-agent/eval/js/context-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { createBrowserPrelude } from "@oh-my-pi/pi-coding-agent/tools/browser";
import { releaseAllTabs } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";

export function toolSession(cwd: string, overrides: Partial<ToolSession> = {}): ToolSession {
	return {
		cwd,
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		settings: overrides.settings ?? Settings.isolated(),
		...overrides,
	};
}

export function headlessToolSession(overrides: Partial<ToolSession> = {}): ToolSession {
	return toolSession(os.tmpdir(), {
		getSessionSpawns: () => "*",
		skipPythonPreflight: true,
		...overrides,
	});
}

export function managedChromiumSession(
	cwd = process.cwd(),
	overrides: Partial<ToolSession> = {},
	settings: Record<string, unknown> = {},
): ToolSession {
	return toolSession(cwd, {
		getSessionSpawns: () => "*",
		settings: Settings.isolated({
			"browser.webkit": false,
			"browser.enabled": true,
			"browser.headless": true,
			"browser.cmux": false,
			"browser.tern": false,
			"tools.maxTimeout": 0,
			...settings,
		}),
		...overrides,
	});
}

export function browserInvoker(session: ToolSession, prefix: string) {
	const prelude = createBrowserPrelude(session);
	return (parameters: unknown, signal?: AbortSignal) =>
		prelude.invoke(parameters, { session, toolCallId: `${prefix}-${crypto.randomUUID()}`, signal });
}

export async function cleanUpBrowser() {
	await releaseAllTabs({ kill: true });
	await disposeAllVmContexts();
}

export function browserValue<T>(result: { details?: unknown }): T {
	const details = result.details;
	if (!details || typeof details !== "object" || !("value" in details)) {
		throw new Error("Browser result did not include a value");
	}
	return details.value as T;
}

interface ResultBlocks {
	content: ReadonlyArray<{ type: string; text?: string }>;
}

export function resultText(result: ResultBlocks): string {
	return result.content
		.filter(block => block.type === "text" && typeof block.text === "string")
		.map(block => block.text)
		.join("\n");
}

export function searchFixture(provider: string, authStorage: AuthStorage) {
	const modelRegistry = new ModelRegistry(authStorage, undefined, { cacheDbPath: ":memory:" });
	const model = modelRegistry.find("web", provider);
	if (!model) throw new Error(`Expected bundled web/${provider} model`);
	return (query: string) => ({ query, authStorage, model, modelRegistry, systemPrompt: `${provider} test prompt` });
}

export interface SearchRequest {
	url: string;
	headers: Headers;
	body: Record<string, unknown>;
}

export function captureJson(captured: SearchRequest[], reply: () => Response): FetchImpl {
	return async (input, init) => {
		captured.push({
			url: input instanceof Request ? input.url : String(input),
			headers: new Headers(init?.headers),
			body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
		});
		return reply();
	};
}

export function evalResult(output = "", overrides: Partial<ExecutorBackendResult> = {}): ExecutorBackendResult {
	const lines = output ? output.trimEnd().split("\n").length : 0;
	const bytes = Buffer.byteLength(output);
	return {
		output,
		exitCode: 0,
		cancelled: false,
		truncated: false,
		artifactId: undefined,
		totalLines: lines,
		totalBytes: bytes,
		outputLines: lines,
		outputBytes: bytes,
		displayOutputs: [],
		...overrides,
	};
}

interface UploadTab extends AsyncDisposable {
	run<T>(code: string): Promise<T>;
}

export interface UploadSite {
	open(): Promise<UploadTab>;
	close(): Promise<void>;
}

export async function uploadSite(html: string, withLockedFile = false): Promise<UploadSite> {
	const dir = await TempDir.create("omp-browser-upload-");
	try {
		for (const name of ["alpha", "beta"]) await Bun.write(dir.join(`${name}.txt`), name);
		if (withLockedFile) {
			const locked = dir.join("locked.txt");
			await Bun.write(locked, "locked");
			await fs.chmod(locked, 0o000);
		}
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () => new Response(html, { headers: { "content-type": "text/html" } }),
		});
		const url = server.url.href;
		const open = async () => {
			const invoke = browserInvoker(managedChromiumSession(dir.path()), "browser-upload");
			const name = `upload-${crypto.randomUUID()}`;
			await invoke({ action: "open", name, url });
			return {
				async run<T>(code: string): Promise<T> {
					return browserValue(await invoke({ action: "run", name, timeout: 15, code }));
				},
				async [Symbol.asyncDispose]() {
					await invoke({ action: "close", name, kill: true }).catch(() => undefined);
				},
			};
		};
		return {
			open,
			async close() {
				try {
					await cleanUpBrowser();
				} finally {
					server.stop(true);
					await dir.remove();
				}
			},
		};
	} catch (error) {
		await dir.remove();
		throw error;
	}
}
