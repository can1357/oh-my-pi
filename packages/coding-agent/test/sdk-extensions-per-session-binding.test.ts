/**
 * Regression guards for PR review feedback on #2190 / #2193. Subagents inherit the parent's extension and custom-tool
 * source *paths*, but each session MUST rebuild its own instances so factories see that session's API (cwd, exec,
 * eventBus, runtime, UI, pending actions). The CLI's own session reuses its early-loaded `preloadedExtensions`, which
 * `createAgentSession()` must not grow with session-local wrappers.
 */
import { afterAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { type CustomToolAPI, loadCustomTools } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools";
import { loadExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import type { LoadExtensionsResult } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { createNoOpUIContext } from "../src/extensibility/utils";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

type BindingProbe = typeof globalThis & { __bindings?: EventBus[]; __retries?: unknown[] };

describe("per-session extension and custom-tool binding (#2190)", () => {
	const kit = new LeanSessionKit("pi-ext-binding-");
	afterAll(async () => {
		await kit[Symbol.asyncDispose]();
		delete (globalThis as BindingProbe).__bindings;
		delete (globalThis as BindingProbe).__retries;
	});

	it("loadExtensions creates a distinct Extension and ExtensionAPI per call (fresh eventBus + runtime)", async () => {
		const extPath = kit.dir.join("record-events.ts");
		// The factory records the event bus it was bound to.
		await Bun.write(
			extPath,
			`export default api => {
				api.registerTool({
					name: "tag",
					description: "binding probe",
					parameters: api.typebox.Type.Object({}),
					async execute() { return { content: [{ type: "text", text: "" }] }; },
				});
				(globalThis.__bindings ??= []).push(api.events);
			};`,
		);
		const probe = globalThis as BindingProbe;
		probe.__bindings = [];
		const buses = [new EventBus(), new EventBus()];
		const parent = await loadExtensions([extPath], "/tmp/parent-cwd", buses[0]);
		const subagent = await loadExtensions([extPath], "/tmp/subagent-cwd", buses[1]);
		for (const loaded of [parent, subagent]) {
			expect(loaded.errors).toEqual([]);
			expect(loaded.extensions).toHaveLength(1);
		}
		expect(subagent.extensions[0]).not.toBe(parent.extensions[0]);
		// flagValues and pendingProviderRegistrations live on the runtime: sharing it bleeds them across sessions.
		expect(subagent.runtime).not.toBe(parent.runtime);
		expect(probe.__bindings).toHaveLength(2);
		// Each factory's bus reaches its own session's bus only.
		const received: string[] = [];
		buses.forEach((bus, index) => bus.on("probe", data => void received.push(`${index}:${data}`)));
		probe.__bindings.forEach((bus, index) => (bus as EventBus).emit("probe", index));
		expect(received).toEqual(["0:0", "1:1"]);
	});

	it("loadCustomTools binds each load to its own cwd, exec, UI and pending-action callback", async () => {
		const toolPath = kit.dir.join("echo-cwd.ts");
		// The factory exposes the API it was bound to.
		await Bun.write(
			toolPath,
			`export default api => ({
				name: "echo_cwd_" + api.cwd.replace(/[^a-z0-9]/gi, "_"),
				description: "returns the cwd the factory was bound to",
				parameters: api.typebox.Type.Object({}),
				async execute() { return { content: [{ type: "text", text: api.cwd }] }; },
				__boundApi: api,
			});`,
		);
		const load = async (name: string) => {
			const cwd = kit.dir.join(name);
			fs.mkdirSync(cwd);
			const log: string[] = [];
			const result = await loadCustomTools([{ path: toolPath }], cwd, [], action =>
				log.push(`${name}:${action.label}`),
			);
			expect(result.errors).toEqual([]);
			expect(result.tools).toHaveLength(1);
			const api = (result.tools[0]!.tool as unknown as { __boundApi: CustomToolAPI }).__boundApi;
			expect(api.cwd).toBe(cwd);
			return { result, api, log, name };
		};
		const parent = await load("parent");
		const child = await load("child");
		expect(child.api).not.toBe(parent.api);
		expect(child.result.tools[0]!.tool).not.toBe(parent.result.tools[0]!.tool);

		const parentUI = parent.api.ui;
		const childUI = createNoOpUIContext();
		childUI.getEditorText = () => "child";
		child.result.setUIContext(childUI, true);
		expect(child.api.hasUI).toBe(true);
		expect(child.api.ui.getEditorText()).toBe("child");
		expect(parent.api.ui).toBe(parentUI);
		expect(parent.api.hasUI).toBe(false);

		const command = ["-e", 'console.log(require("node:path").basename(process.cwd()))'];
		for (const { api, name } of [parent, child]) {
			expect((await api.exec(process.execPath, command)).stdout.trim()).toBe(name);
			api.pushPendingAction({ label: "ping", sourceToolName: "echo", apply: async () => ({ content: [] }) });
		}
		expect(parent.log).toEqual(["parent:ping"]);
		expect(child.log).toEqual(["child:ping"]);
	});

	it("tells a custom tool which retry each start and end belongs to", async () => {
		const toolPath = kit.dir.join("hear-retries.ts");
		await Bun.write(
			toolPath,
			`export default api => ({
				name: "hear_retries",
				description: "records the retry events it hears",
				parameters: api.typebox.Type.Object({}),
				async execute() { return { content: [] }; },
				onSession({ reason, saga }) {
					if (reason.startsWith("auto_retry_")) globalThis.__retries.push({ reason, saga });
				},
			});`,
		);
		const probe = globalThis as BindingProbe;
		probe.__retries = [];
		const session = await kit.start({ preloadedCustomToolPaths: [{ path: toolPath }] });
		const runner = session.extensionRunner!;
		await runner.emit({
			type: "auto_retry_start",
			saga: 2,
			attempt: 1,
			maxAttempts: 1,
			delayMs: 5,
			errorMessage: "503 service unavailable",
		});
		await runner.emit({ type: "auto_retry_end", saga: 1, success: true, attempt: 1 });
		expect(probe.__retries).toEqual([
			{ reason: "auto_retry_start", saga: 2 },
			{ reason: "auto_retry_end", saga: 1 },
		]);
	});

	it("createAgentSession does not mutate the caller's preloadedExtensions array", async () => {
		const extensions: LoadExtensionsResult["extensions"] = [];
		const preloaded = {
			extensions,
			errors: [],
			// The SDK accepts a minimal runtime when no extension hooks fire.
			runtime: { flagValues: new Map(), pendingProviderRegistrations: [] },
		} as unknown as LoadExtensionsResult;
		await kit.start({
			model: undefined,
			settings: Settings.isolated(),
			disableExtensionDiscovery: undefined,
			preloadedExtensions: preloaded,
			rules: [],
			preloadedCustomToolPaths: [],
			toolNames: ["read"],
		});
		expect(preloaded.extensions).toBe(extensions);
		expect(extensions).toHaveLength(0);
	});
});
