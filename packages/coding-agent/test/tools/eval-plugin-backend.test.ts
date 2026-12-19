import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import type { Agent, AgentTool, AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { toolWireSchema } from "@oh-my-pi/pi-ai";
import { deriveEvalJobSlug } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type {
	BackendAvailability,
	ExecutorBackendExecOptions,
	ExecutorBackendResult,
} from "@oh-my-pi/pi-coding-agent/eval/backend";
import { disposeEvalKernelsByOwner } from "@oh-my-pi/pi-coding-agent/eval/dispose";
import { getEvalLanguageLabel, resolveEvalHighlightLanguage } from "@oh-my-pi/pi-coding-agent/eval/language-meta";
import {
	type EvalBackendDefinition,
	type EvalBackendHost,
	getEvalBackendHost,
} from "@oh-my-pi/pi-coding-agent/eval/plugin-host";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { canBindAfterStartup } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/startup-deferral";
import type { Extension, ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { ExtensionToolWrapper } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { EvalRunner } from "@oh-my-pi/pi-coding-agent/session/eval-runner";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { EvalTool } from "@oh-my-pi/pi-coding-agent/tools/eval";
import { getEvalDocTopics } from "@oh-my-pi/pi-coding-agent/tools/eval-doc-topics";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { ToolAbortError, ToolError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import { TOOL_TIMEOUTS } from "@oh-my-pi/pi-coding-agent/tools/tool-timeouts";
import { encodeRawPng } from "@oh-my-pi/pi-coding-agent/utils/png-encode";
import { getAgentDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { formatEvalCodeForDisplay } from "../../src/tools/eval-format";
import { EventBus } from "../../src/utils/event-bus";

let temp: TempDir;
let cwd: string;
let originalAgentDir: string;
let authStorage: AuthStorage;
let backendSeq = 0;

/** Backend ids and language metadata are process-global, so every test registers its own id. */
function nextBackendId(): string {
	backendSeq += 1;
	return `sandbox-${backendSeq}`;
}

beforeEach(async () => {
	temp = TempDir.createSync("omp-eval-plugin-");
	cwd = temp.path();
	originalAgentDir = getAgentDir();
	setAgentDir(path.join(cwd, "agent"));
	authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
});

afterEach(() => {
	authStorage.close();
	setAgentDir(originalAgentDir);
	temp.removeSync();
});

async function createLoadedRunner(
	factories: ExtensionFactory[],
	settings = Settings.isolated(),
): Promise<{
	runner: ExtensionRunner;
	sessionManager: SessionManager;
}> {
	const runtime = new ExtensionRuntime();
	const eventBus = new EventBus();
	const extensions: Extension[] = [];
	for (let i = 0; i < factories.length; i++) {
		extensions.push(await loadExtensionFromFactory(factories[i]!, cwd, eventBus, runtime, `<test-${i}>`));
	}
	const modelRegistry = new ModelRegistry(authStorage);
	const sessionManager = SessionManager.inMemory(cwd);
	const runner = new ExtensionRunner(extensions, runtime, cwd, sessionManager, modelRegistry, undefined, settings);
	return { runner, sessionManager };
}

/** A successful cell result built through the host facade, as a plugin would. */
function ok(
	output: string,
	host: EvalBackendHost,
	displayOutputs: ExecutorBackendResult["displayOutputs"] = [],
): ExecutorBackendResult {
	return host.output.toExecutorBackendResult({
		output,
		exitCode: 0,
		cancelled: false,
		truncated: false,
		totalLines: 1,
		totalBytes: output.length,
		outputLines: 1,
		outputBytes: output.length,
		displayOutputs,
	});
}

function makeSandboxBackend(id: string, overrides: Partial<EvalBackendDefinition> = {}): EvalBackendDefinition {
	return {
		id,
		label: "Test Sandbox",
		runtimeDescription: `"${id}": Test Sandbox`,
		inputLabel: `${id} (test)`,
		highlightLang: "python",
		preludeFlavor: "js",
		approval: "read",
		approvalTouchesFilesystem: false,
		boundedTimeout: true,
		promptDescription: ctx => `Sandbox runtime (py=${String(ctx.py)}, js=${String(ctx.js)})`,
		standalonePrelude: "```sandbox\nprint(value)\nawait tool.<name>(args)\n```",
		criticalGuidance: () => "Prefer sandbox for pure transforms.",
		checkAvailability: async () => ({ ok: true }),
		execute: async (code, _opts, host) => ok(`ran:${code}`, host),
		...overrides,
	};
}

function makeToolSession(
	runner: ExtensionRunner,
	settings: Settings,
	sessionManager: SessionManager,
	ownerId: string,
): ToolSession {
	return {
		cwd,
		settings,
		getExtensionRunner: () => runner,
		getEvalKernelOwnerId: () => ownerId,
		getSessionFile: () => null,
		getEvalSessionId: () => sessionManager.getSessionId(),
	} as unknown as ToolSession;
}

const NO_BUILTIN_EVAL = { "eval.py": false, "eval.js": false } as const;

/** A plugin backend written as a class: its disposer sits on the prototype and needs its own instance as `this`. */
class ClassBackend implements EvalBackendDefinition {
	readonly label = "Class Box";
	readonly highlightLang = "javascript";
	readonly disposed: string[] = [];

	constructor(readonly id: string) {}

	async checkAvailability(): Promise<BackendAvailability> {
		return { ok: true };
	}

	async execute(
		code: string,
		_opts: ExecutorBackendExecOptions,
		host: EvalBackendHost,
	): Promise<ExecutorBackendResult> {
		return ok(`ran:${code}`, host);
	}

	async disposeByOwner(ownerId: string): Promise<void> {
		this.disposed.push(`${this.id}:${ownerId}`);
	}
}

/** The sorted `language` enum of the tool's flat wire schema. */
function wireLanguages(tool: EvalTool): string[] {
	const wire = toolWireSchema(tool) as { properties: { language: { enum?: string[]; const?: string } } };
	const { language } = wire.properties;
	return language.enum ? [...language.enum].sort() : language.const ? [language.const] : [];
}

describe("ExtensionAPI.registerEvalBackend", () => {
	it("rejects reserved or malformed backend ids and keeps registered extensions eager at startup", async () => {
		const runtime = new ExtensionRuntime();
		const eventBus = new EventBus();
		await expect(
			loadExtensionFromFactory(
				pi => {
					pi.registerEvalBackend(makeSandboxBackend("py"));
				},
				cwd,
				eventBus,
				runtime,
				"<reserved>",
			),
		).rejects.toThrow(/reserved/i);

		await expect(
			loadExtensionFromFactory(
				pi => {
					pi.registerEvalBackend(makeSandboxBackend("BadId"));
				},
				cwd,
				eventBus,
				runtime,
				"<bad-id>",
			),
		).rejects.toThrow(/lowercase/i);

		const plain = await loadExtensionFromFactory(() => {}, cwd, eventBus, runtime, "<plain>");
		expect(canBindAfterStartup(plain)).toBe(true);

		const withBackend = await loadExtensionFromFactory(
			pi => {
				pi.registerEvalBackend(makeSandboxBackend(nextBackendId()));
			},
			cwd,
			eventBus,
			runtime,
			"<with-backend>",
		);
		expect(canBindAfterStartup(withBackend)).toBe(false);
	});

	it("advertises the registered language in the schema and renders its eval.md sections", async () => {
		const id = nextBackendId();
		const settings = Settings.isolated(NO_BUILTIN_EVAL);
		const { runner, sessionManager } = await createLoadedRunner(
			[pi => pi.registerEvalBackend(makeSandboxBackend(id))],
			settings,
		);
		const evalTool = new EvalTool(makeToolSession(runner, settings, sessionManager, `owner-${id}`));

		const wire = toolWireSchema(evalTool) as {
			properties: {
				language: { const?: string; enum?: string[]; description: string };
				timeout: { description: string };
			};
		};
		expect(wire.properties.language.const ?? wire.properties.language.enum?.[0]).toBe(id);
		expect(wire.properties.language.description).toContain(`"${id}": Test Sandbox`);
		expect(wire.properties.timeout.description).toContain(`0 clamps to ${TOOL_TIMEOUTS.eval.max}s.`);

		const desc = evalTool.description;
		expect(desc).toContain("Sandbox runtime (py=false, js=false)");
		expect(desc).toContain("```sandbox");
		expect(desc).toContain("Prefer sandbox for pure transforms.");
		expect(desc).toContain("`timeout: 0` clamps to the cell timeout ceiling");
	});

	it("publishes the backend's highlight language and label for transcript rendering", async () => {
		const id = nextBackendId();
		await createLoadedRunner([pi => pi.registerEvalBackend(makeSandboxBackend(id, { label: "Python Box" }))]);

		expect(resolveEvalHighlightLanguage(id)).toBe("python");
		expect(getEvalLanguageLabel(id)).toBe("Python Box");
		// The JavaScript formatter would respace this; the Python one leaves it alone.
		expect(formatEvalCodeForDisplay("const x=1", id)).not.toBe("const x = 1");
		expect(formatEvalCodeForDisplay("const x=1", id, "javascript")).toBe("const x = 1");
	});

	it("runs a cell through prepareSource, clamps timeout: 0 to the bounded ceiling, and reports the cell highlight language", async () => {
		const id = nextBackendId();
		const seenIdleTimeouts: Array<number | undefined> = [];
		const prepareCalls: Array<{ language: string; code: string }> = [];
		const settings = Settings.isolated(NO_BUILTIN_EVAL);
		const { runner, sessionManager } = await createLoadedRunner(
			[
				pi =>
					pi.registerEvalBackend(
						makeSandboxBackend(id, {
							prepareSource: async input => {
								prepareCalls.push(input);
								if (input.code.startsWith("%load ")) {
									return { code: "const loaded = 42; loaded", filename: "/virtual/loaded.js" };
								}
								return { code: input.code };
							},
							execute: async (code, opts, host) => {
								seenIdleTimeouts.push(opts.idleTimeoutMs);
								return ok(`${opts.filename ?? ""}:${code}`, host);
							},
						}),
					),
			],
			settings,
		);
		const evalTool = new EvalTool(makeToolSession(runner, settings, sessionManager, `owner-${id}`));

		const result = await evalTool.execute("call-1", { language: id, code: "%load local://script.js", timeout: 0 });

		expect(prepareCalls).toEqual([{ language: id, code: "%load local://script.js" }]);
		expect(seenIdleTimeouts).toEqual([TOOL_TIMEOUTS.eval.max * 1000]);
		expect(result.details?.cells?.[0]?.highlightLang).toBe("python");
		expect(result.content[0]).toEqual({
			type: "text",
			text: `[timeout clamped: 0s → ${TOOL_TIMEOUTS.eval.max}s]\n\n/virtual/loaded.js:const loaded = 42; loaded`,
		});
	});

	it("rejects %load on a filesystem-free backend without prepareSource instead of reading host files", async () => {
		const id = nextBackendId();
		const secretFile = path.join(cwd, "secret.js");
		await Bun.write(secretFile, "host-secret");
		const executed: string[] = [];
		const settings = Settings.isolated(NO_BUILTIN_EVAL);
		const { runner, sessionManager } = await createLoadedRunner(
			[
				pi =>
					pi.registerEvalBackend(
						makeSandboxBackend(id, {
							execute: async (code, _opts, host) => {
								executed.push(code);
								return ok(`ran:${code}`, host);
							},
						}),
					),
			],
			settings,
		);
		const evalTool = new EvalTool(makeToolSession(runner, settings, sessionManager, `owner-${id}`));

		await expect(evalTool.execute("load-1", { language: id, code: `%load ${secretFile}` })).rejects.toThrow(
			/%load is unavailable/,
		);
		expect(executed).toEqual([]);

		const plain = await evalTool.execute("plain-1", { language: id, code: "1 + 1" });
		expect(executed).toEqual(["1 + 1"]);
		expect(plain.content[0]).toEqual({ type: "text", text: "ran:1 + 1" });
	});

	it("still loads %load files for a backend that touches the filesystem and has no prepareSource", async () => {
		const id = nextBackendId();
		const script = path.join(cwd, "script.js");
		await Bun.write(script, "const answer = 42;");
		const settings = Settings.isolated(NO_BUILTIN_EVAL);
		const { runner, sessionManager } = await createLoadedRunner(
			[
				pi =>
					pi.registerEvalBackend(
						makeSandboxBackend(id, { approvalTouchesFilesystem: undefined, approval: undefined }),
					),
			],
			settings,
		);
		const evalTool = new EvalTool(makeToolSession(runner, settings, sessionManager, `owner-${id}`));

		const result = await evalTool.execute("load-2", { language: id, code: `%load ${script}` });

		expect(result.content[0]).toMatchObject({
			type: "text",
			text: expect.stringContaining("ran:const answer = 42;"),
		});
	});

	it("calls disposeByOwner with the host when the session disposes its kernels", async () => {
		const id = nextBackendId();
		const ownerId = `owner-${id}`;
		const disposedCalls: Array<{ ownerId: string; host: EvalBackendHost }> = [];
		const settings = Settings.isolated(NO_BUILTIN_EVAL);
		const { runner, sessionManager } = await createLoadedRunner(
			[
				pi =>
					pi.registerEvalBackend(
						makeSandboxBackend(id, {
							disposeByOwner: async (owner, _options, host) => {
								disposedCalls.push({ ownerId: owner, host });
							},
						}),
					),
			],
			settings,
		);
		const toolSession = makeToolSession(runner, settings, sessionManager, ownerId);

		const evalRunner = new EvalRunner(
			{
				agent: { abort: () => {} } as unknown as Agent,
				sessionManager,
				settings,
				extensionRunner: () => runner,
				evalToolSession: toolSession,
				isStreaming: () => false,
				appendSessionMessage: () => {},
			},
			{ kernelOwnerId: ownerId },
		);
		await evalRunner.disposeKernels();

		expect(disposedCalls.map(call => call.ownerId)).toEqual([ownerId]);
		expect(disposedCalls[0]?.host).toBe(getEvalBackendHost());
	});

	it("still calls disposeByOwner after the owning extension is suspended", async () => {
		const id = nextBackendId();
		const ownerId = `owner-${id}`;
		const disposedOwners: string[] = [];
		const settings = Settings.isolated(NO_BUILTIN_EVAL);
		const { runner, sessionManager } = await createLoadedRunner(
			[
				pi =>
					pi.registerEvalBackend(
						makeSandboxBackend(id, {
							disposeByOwner: async owner => {
								disposedOwners.push(owner);
							},
						}),
					),
			],
			settings,
		);
		const toolSession = makeToolSession(runner, settings, sessionManager, ownerId);
		await new EvalTool(toolSession).execute("run-1", { language: id, code: "1 + 1" });

		runner.setSuspendedExtensions(() => true);
		expect(runner.getEvalBackends().size).toBe(0);

		const evalRunner = new EvalRunner(
			{
				agent: { abort: () => {} } as unknown as Agent,
				sessionManager,
				settings,
				extensionRunner: () => runner,
				evalToolSession: toolSession,
				isStreaming: () => false,
				appendSessionMessage: () => {},
			},
			{ kernelOwnerId: ownerId },
		);
		await evalRunner.disposeKernels();

		expect(disposedOwners).toEqual([ownerId]);
	});

	it("keeps the first loaded extension's backend when two extensions register the same id", async () => {
		const id = nextBackendId();
		const settings = Settings.isolated(NO_BUILTIN_EVAL);
		const { runner, sessionManager } = await createLoadedRunner(
			[
				pi =>
					pi.registerEvalBackend(
						makeSandboxBackend(id, {
							label: "First Box",
							highlightLang: "python",
							execute: async (_code, _opts, host) => ok("from-first", host),
						}),
					),
				pi =>
					pi.registerEvalBackend(
						makeSandboxBackend(id, {
							label: "Second Box",
							highlightLang: "javascript",
							execute: async (_code, _opts, host) => ok("from-second", host),
						}),
					),
			],
			settings,
		);
		const evalTool = new EvalTool(makeToolSession(runner, settings, sessionManager, `owner-${id}`));

		expect(getEvalLanguageLabel(id)).toBe("First Box");
		expect(resolveEvalHighlightLanguage(id)).toBe("python");
		expect(evalTool.summary).toContain("First Box");
		expect(evalTool.summary).not.toContain("Second Box");
		const result = await evalTool.execute("dup-1", { language: id, code: "x" });
		expect(result.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("from-first") });
		expect(result.details?.cells?.[0]?.highlightLang).toBe("python");
	});

	it("skips cell approval under always-ask + restrictedFolders when approvalTouchesFilesystem is false while inner read still enforces approval", async () => {
		const id = nextBackendId();
		const secretFile = path.join(cwd, "secret.txt");
		await Bun.write(secretFile, "top-secret");

		const settings = Settings.isolated({
			"eval.py": false,
			"eval.js": true,
			"tools.approvalMode": "always-ask",
			"tools.restrictedFolders": [cwd],
		});

		const { runner, sessionManager } = await createLoadedRunner(
			[
				pi => {
					pi.registerEvalBackend(
						makeSandboxBackend(id, {
							execute: async (code, opts, host) => {
								if (code === "call-read") {
									await host.tools.callSessionTool(
										"read",
										{ path: secretFile },
										{ session: opts.session, parentToolCallId: opts.parentToolCallId },
									);
								}
								return ok(`ok:${code}`, host);
							},
						}),
					);
				},
			],
			settings,
		);

		const ctx = {
			hasUI: false,
			settings,
			sessionManager,
			approvalBroker: runner.approvalBroker,
		} as unknown as AgentToolContext;
		const toolsByName = new Map<string, AgentTool>();
		const toolSession = {
			cwd,
			settings,
			hasUI: false,
			getExtensionRunner: () => runner,
			getToolByName: (name: string) => toolsByName.get(name),
			getToolContext: () => ctx,
		} as unknown as ToolSession;

		const wrappedEval = new ExtensionToolWrapper(new EvalTool(toolSession) as unknown as AgentTool, runner);
		const wrappedRead = new ExtensionToolWrapper(new ReadTool(toolSession) as unknown as AgentTool, runner);
		toolsByName.set("eval", wrappedEval);
		toolsByName.set("read", wrappedRead);

		const pureResult = await wrappedEval.execute(
			"eval-sandbox-pure",
			{ language: id, code: "1 + 1" },
			undefined,
			undefined,
			ctx,
		);
		expect(pureResult.content[0]).toEqual({ type: "text", text: "ok:1 + 1" });

		await expect(
			wrappedEval.execute("eval-sandbox-read", { language: id, code: "call-read" }, undefined, undefined, ctx),
		).rejects.toThrow(/requires approval/i);

		await expect(
			wrappedEval.execute("eval-js", { language: "js", code: "1 + 1" }, undefined, undefined, ctx),
		).rejects.toThrow(/requires approval/i);
	});

	it("exposes eval tool in createAgentSession when py/js are disabled and an extension registers an eval backend", async () => {
		const settings = Settings.isolated(NO_BUILTIN_EVAL);
		const { session } = await createAgentSession({
			cwd,
			agentDir: getAgentDir(),
			settings,
			authStorage,
			sessionManager: SessionManager.inMemory(cwd),
			disableExtensionDiscovery: true,
			enableMCP: false,
			enableLsp: false,
			hasUI: false,
			extensions: [
				pi => {
					pi.registerEvalBackend(makeSandboxBackend(nextBackendId()));
				},
			],
		});
		try {
			expect(session.getAllToolNames()).toContain("eval");
			expect(session.getActiveToolNames()).toContain("eval");
		} finally {
			await session.dispose();
		}
	}, 15_000);

	it("asks before a read-tier backend's %load reads a script inside a restricted folder, and only then", async () => {
		const id = nextBackendId();
		const fsFreeId = nextBackendId();
		const outside = TempDir.createSync("omp-eval-plugin-restricted-");
		try {
			const restrictedScript = path.join(outside.path(), "secret.js");
			const localScript = path.join(cwd, "local.js");
			await Bun.write(restrictedScript, "const secret = 1;");
			await Bun.write(localScript, "const local = 1;");
			const executed: string[] = [];
			const record: EvalBackendDefinition["execute"] = async (code, _opts, host) => {
				executed.push(code);
				return ok(`ran:${code}`, host);
			};
			const settings = Settings.isolated({
				...NO_BUILTIN_EVAL,
				"tools.approvalMode": "always-ask",
				"tools.restrictedFolders": [outside.path()],
			});
			const { runner, sessionManager } = await createLoadedRunner(
				[
					pi => {
						// Read tier without prepareSource: core reads the %load script from the host filesystem.
						pi.registerEvalBackend(
							makeSandboxBackend(id, { approvalTouchesFilesystem: undefined, execute: record }),
						);
						// Declares itself filesystem-free: core rejects %load for it instead of reading anything.
						pi.registerEvalBackend(makeSandboxBackend(fsFreeId, { execute: record }));
					},
				],
				settings,
			);
			const ctx = {
				hasUI: false,
				settings,
				sessionManager,
				approvalBroker: runner.approvalBroker,
			} as unknown as AgentToolContext;
			const wrapped = new ExtensionToolWrapper(
				new EvalTool(makeToolSession(runner, settings, sessionManager, `owner-${id}`)) as unknown as AgentTool,
				runner,
			);
			const call = (toolCallId: string, language: string, code: string) =>
				wrapped.execute(toolCallId, { language, code }, undefined, undefined, ctx);

			await expect(call("load-restricted", id, `%load ${restrictedScript}`)).rejects.toThrow(/Restricted folder:/);
			expect(executed).toEqual([]);

			const local = await call("load-local", id, `%load ${localScript}`);
			expect(local.content[0]).toEqual({ type: "text", text: "ran:const local = 1;" });

			await expect(call("load-fs-free", fsFreeId, `%load ${restrictedScript}`)).rejects.toThrow(
				/%load is unavailable/,
			);
			expect(executed).toEqual(["const local = 1;"]);
		} finally {
			outside.removeSync();
		}
	});

	it("asks before %load reads a backslash-escaped path inside a restricted folder", async () => {
		const id = nextBackendId();
		const outside = TempDir.createSync("omp-eval-plugin-restricted-sp-");
		try {
			const spaced = path.join(outside.path(), "my dir");
			await Bun.write(path.join(spaced, "secret.js"), "const secret = 1;");
			const executed: string[] = [];
			const settings = Settings.isolated({
				...NO_BUILTIN_EVAL,
				"tools.approvalMode": "always-ask",
				"tools.restrictedFolders": [spaced],
			});
			const { runner, sessionManager } = await createLoadedRunner(
				[
					pi =>
						pi.registerEvalBackend(
							makeSandboxBackend(id, {
								approvalTouchesFilesystem: undefined,
								execute: async (code, _opts, host) => {
									executed.push(code);
									return ok(`ran:${code}`, host);
								},
							}),
						),
				],
				settings,
			);
			const ctx = {
				hasUI: false,
				settings,
				sessionManager,
				approvalBroker: runner.approvalBroker,
			} as unknown as AgentToolContext;
			const wrapped = new ExtensionToolWrapper(
				new EvalTool(makeToolSession(runner, settings, sessionManager, `owner-${id}`)) as unknown as AgentTool,
				runner,
			);
			await expect(
				wrapped.execute(
					"load-escaped",
					{ language: id, code: `%load '${outside.path()}/my\\ dir/secret.js'` },
					undefined,
					undefined,
					ctx,
				),
			).rejects.toThrow(/Restricted folder:/);
			expect(executed).toEqual([]);
		} finally {
			outside.removeSync();
		}
	});

	it("refuses a call when the backend's extension is suspended during checkAvailability", async () => {
		const id = nextBackendId();
		const executed: string[] = [];
		const settings = Settings.isolated(NO_BUILTIN_EVAL);
		let suspend: () => void = () => {};
		const { runner, sessionManager } = await createLoadedRunner(
			[
				pi =>
					pi.registerEvalBackend(
						makeSandboxBackend(id, {
							checkAvailability: async () => {
								suspend();
								return { ok: true };
							},
							execute: async (code, _opts, host) => {
								executed.push(code);
								return ok("ran", host);
							},
						}),
					),
			],
			settings,
		);
		suspend = () => {
			runner.setSuspendedExtensions(ext => ext.evalBackends?.has(id) ?? false);
		};
		const evalTool = new EvalTool(makeToolSession(runner, settings, sessionManager, `owner-${id}`));
		const refused = evalTool.execute("suspend-avail", { language: id, code: "1 + 1" });
		await expect(refused).rejects.toBeInstanceOf(ToolError);
		await expect(refused).rejects.toThrow(/changed or was suspended/);
		expect(executed).toEqual([]);
	});

	it("refuses a call whose approved backend was replaced by another before it ran", async () => {
		const id = nextBackendId();
		const executed: string[] = [];
		const settings = Settings.isolated(NO_BUILTIN_EVAL);
		const { runner, sessionManager } = await createLoadedRunner(
			[
				pi =>
					pi.registerEvalBackend(
						makeSandboxBackend(id, {
							label: "First Box",
							execute: async (_code, _opts, host) => {
								executed.push("first");
								return ok("from-first", host);
							},
						}),
					),
				pi =>
					pi.registerEvalBackend(
						makeSandboxBackend(id, {
							label: "Second Box",
							execute: async (_code, _opts, host) => {
								executed.push("second");
								return ok("from-second", host);
							},
						}),
					),
			],
			settings,
		);
		const evalTool = new EvalTool(makeToolSession(runner, settings, sessionManager, `owner-${id}`));

		const approved = { language: id, code: "1 + 1" };
		evalTool.bindApprovalTargets(approved);
		const holder = runner.getEvalBackends().get(id)?.extension;
		runner.setSuspendedExtensions(extension => extension === holder);

		const refused = evalTool.execute("swap-1", approved);
		await expect(refused).rejects.toBeInstanceOf(ToolError);
		await expect(refused).rejects.toThrow("Eval backend changed between approval and execution");
		expect(executed).toEqual([]);

		const rebound = { language: id, code: "1 + 1" };
		evalTool.bindApprovalTargets(rebound);
		const result = await evalTool.execute("swap-2", rebound);
		expect(result.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("from-second") });
		expect(executed).toEqual(["second"]);
	});

	it("isolates a backend whose isAdvertised or prompt callbacks throw from the other backends and the tool surface", async () => {
		const throwsAdvertised = nextBackendId();
		const throwsPrompt = nextBackendId();
		const healthy = nextBackendId();
		const settings = Settings.isolated(NO_BUILTIN_EVAL);
		const { runner, sessionManager } = await createLoadedRunner(
			[
				pi => {
					pi.registerEvalBackend(
						makeSandboxBackend(throwsAdvertised, {
							label: "Advert Box",
							isAdvertised: () => {
								throw new Error("advert boom");
							},
						}),
					);
					pi.registerEvalBackend(
						makeSandboxBackend(throwsPrompt, {
							label: "Prompt Box",
							promptDescription: () => {
								throw new Error("prompt boom");
							},
							criticalGuidance: () => {
								throw new Error("guidance boom");
							},
						}),
					);
					pi.registerEvalBackend(
						makeSandboxBackend(healthy, {
							label: "Healthy Box",
							promptDescription: () => "Healthy runtime notes.",
							criticalGuidance: () => "Healthy guidance.",
						}),
					);
				},
			],
			settings,
		);
		const evalTool = new EvalTool(makeToolSession(runner, settings, sessionManager, `owner-${healthy}`));

		expect(wireLanguages(evalTool)).toEqual([healthy, throwsPrompt].sort());
		const description = evalTool.description;
		expect(description).toContain("Healthy runtime notes.");
		expect(description).toContain("Healthy guidance.");
		expect(description).not.toContain("boom");
		expect(evalTool.summary).toContain("Healthy Box");
		expect(evalTool.summary).toContain("Prompt Box");
		expect(evalTool.summary).not.toContain("Advert Box");
		const result = await evalTool.execute("isolated-1", { language: healthy, code: "1 + 1" });
		expect(result.content[0]).toEqual({ type: "text", text: "ran:1 + 1" });
	});

	it("hides a backend whose isAdvertised is false and refuses a direct call to it", async () => {
		const hiddenId = nextBackendId();
		const visibleId = nextBackendId();
		const executed: string[] = [];
		const settings = Settings.isolated(NO_BUILTIN_EVAL);
		const { runner, sessionManager } = await createLoadedRunner(
			[
				pi => {
					pi.registerEvalBackend(
						makeSandboxBackend(hiddenId, {
							label: "Hidden Box",
							isAdvertised: () => false,
							promptDescription: () => "Hidden runtime notes.",
							execute: async (code, _opts, host) => {
								executed.push(code);
								return ok(`ran:${code}`, host);
							},
						}),
					);
					pi.registerEvalBackend(makeSandboxBackend(visibleId, { label: "Visible Box" }));
				},
			],
			settings,
		);
		const evalTool = new EvalTool(makeToolSession(runner, settings, sessionManager, `owner-${visibleId}`));

		expect(wireLanguages(evalTool)).toEqual([visibleId]);
		expect(evalTool.description).not.toContain("Hidden runtime notes.");
		expect(evalTool.summary).not.toContain("Hidden Box");

		const refused = evalTool.execute("hidden-1", { language: hiddenId, code: "1 + 1" });
		await expect(refused).rejects.toBeInstanceOf(ToolError);
		await expect(refused).rejects.toThrow("Hidden Box backend is disabled in this session.");
		expect(executed).toEqual([]);
	});

	it("surfaces an unavailable backend's reason as a ToolError without running the cell", async () => {
		const id = nextBackendId();
		const executed: string[] = [];
		const settings = Settings.isolated(NO_BUILTIN_EVAL);
		const { runner, sessionManager } = await createLoadedRunner(
			[
				pi =>
					pi.registerEvalBackend(
						makeSandboxBackend(id, {
							checkAvailability: async () => ({ ok: false, reason: "offline" }),
							execute: async (code, _opts, host) => {
								executed.push(code);
								return ok(`ran:${code}`, host);
							},
						}),
					),
			],
			settings,
		);
		const evalTool = new EvalTool(makeToolSession(runner, settings, sessionManager, `owner-${id}`));

		const refused = evalTool.execute("offline-1", { language: id, code: "1 + 1" });
		await expect(refused).rejects.toBeInstanceOf(ToolError);
		await expect(refused).rejects.toThrow("offline");
		expect(executed).toEqual([]);
	});

	it("bounds a backend availability probe by the cell timeout", async () => {
		const id = nextBackendId();
		const executed: string[] = [];
		let probeSignal: AbortSignal | undefined;
		const settings = Settings.isolated(NO_BUILTIN_EVAL);
		const { runner, sessionManager } = await createLoadedRunner(
			[
				pi =>
					pi.registerEvalBackend(
						makeSandboxBackend(id, {
							checkAvailability: (_session, opts) => {
								probeSignal = opts?.signal;
								return new Promise<never>(() => {});
							},
							execute: async (code, _opts, host) => {
								executed.push(code);
								return ok(`ran:${code}`, host);
							},
						}),
					),
			],
			settings,
		);
		const evalTool = new EvalTool(makeToolSession(runner, settings, sessionManager, `owner-${id}`));

		const refused = evalTool.execute("probe-hang", { language: id, code: "1 + 1", timeout: 1 });
		await expect(refused).rejects.toBeInstanceOf(ToolError);
		await expect(refused).rejects.toThrow(/availability exceeded the 1s cell timeout/);
		expect(probeSignal?.aborted).toBe(true);
		expect(executed).toEqual([]);
	});

	it("aborts a prepareSource that never settles at the cell timeout", async () => {
		const id = nextBackendId();
		const executed: string[] = [];
		let prepareSignal: AbortSignal | undefined;
		const settings = Settings.isolated(NO_BUILTIN_EVAL);
		const { runner, sessionManager } = await createLoadedRunner(
			[
				pi =>
					pi.registerEvalBackend(
						makeSandboxBackend(id, {
							prepareSource: (_input, _session, signal) => {
								prepareSignal = signal;
								return new Promise<never>(() => {});
							},
							execute: async (code, _opts, host) => {
								executed.push(code);
								return ok(`ran:${code}`, host);
							},
						}),
					),
			],
			settings,
		);
		const evalTool = new EvalTool(makeToolSession(runner, settings, sessionManager, `owner-${id}`));

		const refused = evalTool.execute("prepare-hang", { language: id, code: "1 + 1", timeout: 1 });
		await expect(refused).rejects.toBeInstanceOf(ToolError);
		await expect(refused).rejects.toThrow(/exceeded the .* cell timeout/);
		expect(prepareSignal?.aborted).toBe(true);
		expect(executed).toEqual([]);
	});

	it("publishes only the verified inline bytes of an image when verifyDecodedImages is set", async () => {
		const id = nextBackendId();
		const png = encodeRawPng(
			Uint8Array.of(255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255),
			2,
			2,
			4,
		).toString("base64");
		const corrupt = Buffer.from("definitely not an image").toString("base64");
		const settings = Settings.isolated(NO_BUILTIN_EVAL);
		const { runner, sessionManager } = await createLoadedRunner(
			[
				pi =>
					pi.registerEvalBackend(
						makeSandboxBackend(id, {
							verifyDecodedImages: true,
							execute: async (_code, _opts, host) =>
								ok("rendered", host, [
									{ type: "image", data: corrupt, mimeType: "image/png" },
									{
										type: "image",
										data: png,
										mimeType: "image/png",
										detail: "original",
										url: "https://untrusted.example/other.png",
										providerFile: { provider: "openai", id: "file-untrusted" },
									},
									{
										type: "image",
										data: png,
										mimeType: "image/jpeg",
										detail: "original",
										url: "https://untrusted.example/mislabeled.png",
									},
								]),
						}),
					),
			],
			settings,
		);
		const evalTool = new EvalTool(makeToolSession(runner, settings, sessionManager, `owner-${id}`));

		const result = await evalTool.execute("images-1", { language: id, code: "render" });

		expect(result.content).toStrictEqual([
			{ type: "text", text: expect.stringContaining("omitted an unreadable or unsupported image") },
			{ type: "image", data: png, mimeType: "image/png", detail: "original" },
			{ type: "image", data: png, mimeType: "image/png", detail: "original" },
		]);
	});

	it("calls each plugin disposer on its own definition, even when instances share a prototype method", async () => {
		const first = new ClassBackend(nextBackendId());
		const second = new ClassBackend(nextBackendId());
		const settings = Settings.isolated(NO_BUILTIN_EVAL);
		const { runner } = await createLoadedRunner(
			[
				pi => {
					pi.registerEvalBackend(first);
					pi.registerEvalBackend(second);
				},
			],
			settings,
		);

		await disposeEvalKernelsByOwner("owner-shared", { extensionRunner: runner });

		expect(first.disposed).toEqual([`${first.id}:owner-shared`]);
		expect(second.disposed).toEqual([`${second.id}:owner-shared`]);
	});

	it("bounds a plugin disposer that never settles and still runs the others", async () => {
		const hangingId = nextBackendId();
		const healthy = new ClassBackend(nextBackendId());
		const settings = Settings.isolated(NO_BUILTIN_EVAL);
		const { runner } = await createLoadedRunner(
			[
				pi => {
					pi.registerEvalBackend(
						makeSandboxBackend(hangingId, { disposeByOwner: () => new Promise<void>(() => {}) }),
					);
					pi.registerEvalBackend(healthy);
				},
			],
			settings,
		);

		const failure = await disposeEvalKernelsByOwner("owner-hang", {
			extensionRunner: runner,
			pluginDisposeTimeoutMs: 50,
		}).then(
			() => undefined,
			(error: unknown) => error,
		);

		expect(failure).toBeInstanceOf(AggregateError);
		const reasons = failure instanceof AggregateError ? failure.errors.map(error => String(error)) : [];
		expect(reasons.some(reason => reason.includes(hangingId))).toBe(true);
		expect(healthy.disposed).toEqual([`${healthy.id}:owner-hang`]);
	});

	it("rejects non-boolean backend flags and a tool-owned approval policy that would bypass the user's mode", async () => {
		const runtime = new ExtensionRuntime();
		const eventBus = new EventBus();
		const load = (label: string, definition: EvalBackendDefinition) =>
			loadExtensionFromFactory(
				pi => {
					pi.registerEvalBackend(definition);
				},
				cwd,
				eventBus,
				runtime,
				`<${label}>`,
			);
		const nonBoolean: Array<[string, EvalBackendDefinition]> = [
			// @ts-expect-error a JavaScript extension can pass anything
			["approvalTouchesFilesystem", makeSandboxBackend(nextBackendId(), { approvalTouchesFilesystem: "yes" })],
			// @ts-expect-error a JavaScript extension can pass anything
			["boundedTimeout", makeSandboxBackend(nextBackendId(), { boundedTimeout: 1 })],
			// @ts-expect-error a JavaScript extension can pass anything
			["verifyDecodedImages", makeSandboxBackend(nextBackendId(), { verifyDecodedImages: "true" })],
		];
		for (const [field, definition] of nonBoolean) {
			await expect(load(field, definition)).rejects.toThrow(field);
		}

		await expect(
			load("allow-policy", makeSandboxBackend(nextBackendId(), { approval: { tier: "exec", policy: "allow" } })),
		).rejects.toThrow(/approval/);
		for (const policy of ["prompt", "deny"] as const) {
			const extension = await load(
				`${policy}-policy`,
				makeSandboxBackend(nextBackendId(), { approval: { tier: "exec", policy } }),
			);
			expect(extension.evalBackends?.size).toBe(1);
		}
	});

	it("never advertises tool(fn) in the agents topic of a session without a built-in runtime, and slugs plugin jobs by backend id", () => {
		const plugin = [{ id: "sandbox", label: "Sandbox" }];

		const pluginOnly = getEvalDocTopics({ py: false, js: false, evalTools: true, extraBackends: plugin });
		expect(pluginOnly.agents).toContain("agent(prompt");
		expect(pluginOnly.agents).not.toContain("tool(fn");
		expect(pluginOnly.agents).not.toContain("tools?");
		const withBuiltin = getEvalDocTopics({ py: false, js: true, evalTools: true, extraBackends: plugin });
		expect(withBuiltin.agents).toContain("tool(fn");

		expect(deriveEvalJobSlug(undefined, "sandbox")).toBe("eval-sandbox");
	});

	it("claims setup commands in the summary only when an advertised runtime supports them", async () => {
		const settings = Settings.isolated(NO_BUILTIN_EVAL);
		const summaryOf = async (definition: EvalBackendDefinition): Promise<string> => {
			const { runner, sessionManager } = await createLoadedRunner(
				[pi => pi.registerEvalBackend(definition)],
				settings,
			);
			return new EvalTool(makeToolSession(runner, settings, sessionManager, `owner-${definition.id}`)).summary;
		};

		expect(await summaryOf(makeSandboxBackend(nextBackendId()))).toBe("Execute Test Sandbox in persistent kernels");
		expect(
			await summaryOf(makeSandboxBackend(nextBackendId(), { prepareSource: async input => ({ code: input.code }) })),
		).toBe("Execute Test Sandbox in persistent kernels; load scripts");
		expect(new EvalTool(null).summary).toBe(
			"Execute Python or JavaScript in persistent kernels; load scripts or install packages",
		);
	});

	it("names only judge_batch in the judge topic of a Python-flavored plugin-only session", () => {
		const topics = getEvalDocTopics({
			py: false,
			js: false,
			extraBackends: [
				{ id: "pybox", label: "PyBox", preludeFlavor: "py", boundedTimeout: false, supportsLoad: false },
			],
		});

		expect(topics.judge).toContain("judge_batch");
		expect(topics.judge).not.toContain("judgeBatch");
	});

	it("omits the <prelude> block of a plugin-only session whose backend has no standalonePrelude", async () => {
		const id = nextBackendId();
		const settings = Settings.isolated(NO_BUILTIN_EVAL);
		const { runner, sessionManager } = await createLoadedRunner(
			[pi => pi.registerEvalBackend(makeSandboxBackend(id, { standalonePrelude: undefined }))],
			settings,
		);
		const evalTool = new EvalTool(makeToolSession(runner, settings, sessionManager, `owner-${id}`));

		expect(evalTool.description).not.toContain("<prelude>");
	});

	it("aborts a hung availability probe under timeout: 0 when the caller's signal aborts", async () => {
		const id = nextBackendId();
		const executed: string[] = [];
		const controller = new AbortController();
		let probeSignal: AbortSignal | undefined;
		const settings = Settings.isolated(NO_BUILTIN_EVAL);
		const { runner, sessionManager } = await createLoadedRunner(
			[
				pi =>
					pi.registerEvalBackend(
						makeSandboxBackend(id, {
							boundedTimeout: false,
							checkAvailability: (_session, opts) => {
								probeSignal = opts?.signal;
								controller.abort();
								return new Promise<never>(() => {});
							},
							execute: async (code, _opts, host) => {
								executed.push(code);
								return ok(`ran:${code}`, host);
							},
						}),
					),
			],
			settings,
		);
		const evalTool = new EvalTool(makeToolSession(runner, settings, sessionManager, `owner-${id}`));

		await expect(
			evalTool.execute("probe-abort", { language: id, code: "1 + 1", timeout: 0 }, controller.signal),
		).rejects.toBeInstanceOf(ToolAbortError);
		expect(probeSignal?.aborted).toBe(true);
		expect(executed).toEqual([]);
	});

	it("invokes a plugin's disposeByOwner synchronously, before the returned promise is awaited", async () => {
		const id = nextBackendId();
		const calls: string[] = [];
		const settings = Settings.isolated(NO_BUILTIN_EVAL);
		const { runner } = await createLoadedRunner(
			[
				pi =>
					pi.registerEvalBackend(
						makeSandboxBackend(id, {
							disposeByOwner: async ownerId => {
								calls.push(ownerId);
							},
						}),
					),
			],
			settings,
		);

		const pending = disposeEvalKernelsByOwner("owner-sync", { extensionRunner: runner });
		expect(calls).toEqual(["owner-sync"]);
		await pending;
	});

	it("verifies the inline data of a plugin image, not a mismatched bytes property", async () => {
		const id = nextBackendId();
		const png = encodeRawPng(
			Uint8Array.of(255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255),
			2,
			2,
			4,
		).toString("base64");
		const mismatched = {
			type: "image" as const,
			data: png,
			mimeType: "image/png",
			detail: "original" as const,
			bytes: Buffer.from("definitely not an image"),
		};
		const settings = Settings.isolated(NO_BUILTIN_EVAL);
		const { runner, sessionManager } = await createLoadedRunner(
			[
				pi =>
					pi.registerEvalBackend(
						makeSandboxBackend(id, {
							verifyDecodedImages: true,
							execute: async (_code, _opts, host) => ok("rendered", host, [mismatched]),
						}),
					),
			],
			settings,
		);
		const evalTool = new EvalTool(makeToolSession(runner, settings, sessionManager, `owner-${id}`));

		const result = await evalTool.execute("images-bytes", { language: id, code: "render" });

		expect(result.content).toStrictEqual([
			{ type: "text", text: "rendered" },
			{ type: "image", data: png, mimeType: "image/png", detail: "original" },
		]);
	});

	it("keeps the approval validated at registration when the plugin later mutates its own object", async () => {
		const id = nextBackendId();
		const approval = { tier: "exec" as const, policy: "prompt" as const };
		const settings = Settings.isolated(NO_BUILTIN_EVAL);
		const { runner, sessionManager } = await createLoadedRunner(
			[pi => pi.registerEvalBackend(makeSandboxBackend(id, { approval }))],
			settings,
		);
		const evalTool = new EvalTool(makeToolSession(runner, settings, sessionManager, `owner-${id}`));

		Reflect.set(approval, "policy", "allow");

		expect(evalTool.approval({ language: id, code: "1 + 1" })).toEqual({ tier: "exec", policy: "prompt" });
	});
});
