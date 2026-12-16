import { afterEach, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	anthropicChunks,
	type CapturedRequest,
	captureFetch,
	factoryModel,
	WORKOS_TOKEN,
} from "../../ai/test/helpers/factory-droid";
import { useSessionHarness } from "./helpers/agent-session-9";
import { asGlobalFetch } from "./helpers/fetch-mock";

const h = useSessionHarness({ "factory-droid": WORKOS_TOKEN });
afterEach(() => vi.restoreAllMocks());

it.each([
	{ disabled: false, offline: false },
	{ disabled: true, offline: false },
	{ disabled: false, offline: true },
	{ disabled: false, offline: false, scoped: true },
])(
	"createAgentSession preserves the Factory server-side fallback opt-out: %p",
	async ({ disabled, offline, scoped }) => {
		const model = factoryModel("claude-fable-5", ["anthropic"]);
		const chunks = anthropicChunks("OK").map(chunk => {
			const frame = JSON.parse(chunk) as { type?: string; message?: { model?: string } };
			if (frame.type === "message_start" && frame.message) frame.message.model = model.id;
			return JSON.stringify(frame);
		});
		const captured: CapturedRequest[] = [];
		// The harness registry carries no Factory rows; the scoped child needs its model available.
		if (scoped) vi.spyOn(h.registry, "getAvailable").mockReturnValue([model]);
		vi.spyOn(globalThis, "fetch").mockImplementation(asGlobalFetch(captureFetch(captured, chunks)));
		const { session } = await createAgentSession({
			cwd: h.dir.path(),
			agentDir: h.dir.path(),
			sessionManager: SessionManager.inMemory(h.dir.path()),
			authStorage: h.auth,
			modelRegistry: h.registry,
			settings: Settings.isolated({
				"compaction.enabled": false,
				"models.offline": offline,
				// A provider-side chain would switch a scoped child off its enabledModels scope unchecked.
				...(scoped ? { enabledModels: ["factory-droid/*"] } : {}),
			}),
			model,
			...(scoped ? { taskDepth: 1 } : {}),
			disableServerSideFallback: disabled,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
		});
		h.defer(() => session.dispose());
		await session.prompt("hello");

		const requests = captured.filter(request => new URL(request.url).pathname === "/api/llm/a/v1/messages");
		expect(requests).toHaveLength(1);
		const enabled = !disabled && !offline && !scoped;
		expect(requests[0].body.fallbacks).toEqual(enabled ? [{ model: "claude-opus-5" }] : undefined);
		const betas = requests[0].headers["anthropic-beta"] ?? "";
		expect(betas.includes("server-side-fallback-2026-06-01")).toBe(enabled);
		expect(betas.includes("fallback-credit-2026-06-01")).toBe(enabled);
	},
);
