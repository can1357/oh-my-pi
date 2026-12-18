/**
 * Interactive startup binds startup-safe extensions after the composer accepts input (`deferredExtensionPaths`) and
 * gates the first request on them. Pins which sources may defer, and that a deferred source ends up as live as an
 * eagerly loaded one.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { loadExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import {
	partitionStartupExtensions,
	recordStartupVerdicts,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/startup-deferral";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

const logSessionStart = (logPath: string, label: string) =>
	`pi.on("session_start", () => { require("node:fs").appendFileSync(${JSON.stringify(logPath)}, "${label}\\n"); });`;
const DEFERRED_TOOL_EXTENSION = (logPath: string) => `
	pi.registerTool({
		name: "deferred_probe",
		label: "Deferred probe",
		description: "Registered by a startup-deferred extension.",
		parameters: pi.typebox.Type.Object({}),
		execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
	});
	${logSessionStart(logPath, "deferred")}`;

describe("startup-deferred extensions", () => {
	let kit: LeanSessionKit;
	/** Writes an extension whose factory body is `body` (with `pi` in scope); returns its path. */
	const extension = (name: string, body: string) => {
		const file = kit.dir.join(name);
		fs.writeFileSync(file, `export default function(pi) { ${body} }`);
		return file;
	};

	beforeEach(() => {
		kit = new LeanSessionKit("omp-deferred-ext-");
	});
	afterEach(async () => {
		AgentStorage.close();
		await kit[Symbol.asyncDispose]();
	});

	it("defers only sources whose recorded verdict matches their current file", async () => {
		const storage = await AgentStorage.open(kit.dir.join("agent.db"));
		const toolOnly = extension("tool-only.ts", DEFERRED_TOOL_EXTENSION(kit.dir.join("unused.log")));
		const withShortcut = extension("with-shortcut.ts", `pi.registerShortcut("ctrl+shift+y", { handler: () => {} });`);
		// The first frame replays the transcript with message and reply renderers, and link schemes reach the
		// markdown renderer at UI init: each alone keeps an extension eager.
		const drawing = [
			extension("link-scheme.ts", `pi.registerLinkScheme("demo-link");`),
			extension("message-renderer.ts", `pi.registerMessageRenderer("demo-message", () => undefined);`),
			extension("text-renderer.ts", `pi.registerAssistantTextRenderer(() => undefined);`),
			extension("thinking-renderer.ts", `pi.registerAssistantThinkingRenderer(() => undefined);`),
			extension("role-painter.ts", `pi.registerRolePainter("card", "demo.panel", () => ({ rows: [] }));`),
		];
		// A resumed session's list goes to the selected todo backend as soon as the session starts.
		const todoBackend = extension("todo-backend.ts", `pi.registerTodoBackend({ id: "demo", replace() {} });`);
		const neverLoaded = extension("never-loaded.ts", "");

		const loaded = await loadExtensions([toolOnly, withShortcut, ...drawing, todoBackend], kit.dir.path());
		expect(loaded.errors).toEqual([]);
		await recordStartupVerdicts(storage, loaded.extensions);

		const paths = [toolOnly, withShortcut, ...drawing, todoBackend, neverLoaded];
		const partition = (todoBackendId: string) =>
			partitionStartupExtensions(storage, paths, kit.dir.path(), todoBackendId);
		expect(await partition("native")).toEqual({
			eager: [withShortcut, ...drawing, neverLoaded],
			deferred: [toolOnly, todoBackend],
		});
		expect(await partition("demo")).toEqual({
			eager: [withShortcut, ...drawing, todoBackend, neverLoaded],
			deferred: [toolOnly],
		});

		// An edited source may now register something startup needs: load it eagerly again.
		fs.appendFileSync(toolOnly, "\n// edited\n");
		expect(await partition("native")).toEqual({
			eager: [toolOnly, withShortcut, ...drawing, neverLoaded],
			deferred: [todoBackend],
		});
	});

	it("binds a deferred extension into the live session and replays session_start to it alone", async () => {
		const logPath = kit.dir.join("session-start.log");
		const eagerPath = extension("eager.ts", logSessionStart(logPath, "eager"));
		const deferredPath = extension("deferred.ts", DEFERRED_TOOL_EXTENSION(logPath));
		const eventBus = new EventBus();
		const session = await kit.start({
			model: undefined,
			settings: Settings.isolated(),
			eventBus,
			disableExtensionDiscovery: undefined,
			preloadedExtensions: await loadExtensions([eagerPath], kit.dir.path(), eventBus),
			deferredExtensionPaths: [deferredPath],
			rules: [],
			preloadedCustomToolPaths: [],
			toolNames: ["read"],
		});

		await session.extensionRunner!.emit({ type: "session_start" });
		expect(session.getAllToolNames()).not.toContain("deferred_probe");

		await session.loadDeferredExtensions();
		expect(session.getAllToolNames()).toContain("deferred_probe");
		expect(session.getEnabledToolNames()).toContain("deferred_probe");
		expect(fs.readFileSync(logPath, "utf8")).toBe("eager\ndeferred\n");
		// Subagents and forks inherit the deferred source like an eager one.
		expect(session.extensionPaths).toContain(deferredPath);
	});
});
