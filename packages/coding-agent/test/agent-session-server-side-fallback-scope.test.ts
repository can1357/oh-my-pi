import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import { __resetProxyCache } from "@oh-my-pi/pi-ai/utils/proxy";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { anthropicChunks } from "../../ai/test/helpers/sse-capture";
import { useSessionHarness } from "./helpers/agent-session-9";
import { asGlobalFetch } from "./helpers/fetch-mock";

const h = useSessionHarness({ anthropic: "sk-ant-test" });
const ENV = {
	// A provider proxy moves first-party requests off the Cowork transport onto `globalThis.fetch`.
	PI_PROXY_ANTHROPIC: "http://proxy.example.test:8080",
	// A message-thread turn sends only its new messages and a different request shape.
	PI_ANTHROPIC_MESSAGE_THREADS: "0",
};
const previous = Object.fromEntries(Object.keys(ENV).map(key => [key, Bun.env[key]]));

beforeEach(() => {
	Object.assign(Bun.env, ENV);
	__resetProxyCache();
});

afterEach(() => {
	vi.restoreAllMocks();
	for (const [key, value] of Object.entries(previous)) {
		if (value === undefined) delete Bun.env[key];
		else Bun.env[key] = value;
	}
	__resetProxyCache();
});

interface MessagesRequest {
	betas: string;
	body: { fallbacks?: unknown };
}

it.each([{ scoped: false }, { scoped: true }])(
	"a subagent inside an enabledModels scope never opts into the server-side fallback chain: %p",
	async ({ scoped }) => {
		const model = getBundledModel("anthropic", "claude-fable-5");
		if (!model) throw new Error("Expected bundled anthropic/claude-fable-5");
		const sse = anthropicChunks("OK")
			.map(chunk => {
				const frame = JSON.parse(chunk) as { type: string; message?: { model?: string } };
				if (frame.message) frame.message.model = model.id;
				return `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`;
			})
			.join("");
		const requests: MessagesRequest[] = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(async (input, init) => {
				if (!String(input).startsWith("https://api.anthropic.com/v1/messages")) {
					return new Response(null, { status: 200 });
				}
				requests.push({
					betas: new Headers(init?.headers).get("anthropic-beta") ?? "",
					body: JSON.parse(requestBodyText(init) ?? "{}"),
				});
				return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
			}),
		);
		const { session } = await createAgentSession({
			cwd: h.dir.path(),
			agentDir: h.dir.path(),
			sessionManager: SessionManager.inMemory(h.dir.path()),
			authStorage: h.auth,
			modelRegistry: h.registry,
			settings: Settings.isolated({
				"compaction.enabled": false,
				"providers.anthropic.serverSideFallback": true,
				// A provider-side chain would switch a scoped child off its enabledModels scope unchecked.
				...(scoped ? { enabledModels: ["anthropic/*"] } : {}),
			}),
			model,
			taskDepth: 1,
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

		expect(requests).toHaveLength(1);
		expect(requests[0].body.fallbacks).toEqual(scoped ? undefined : [{ model: "claude-opus-5" }]);
		expect(requests[0].betas.includes("server-side-fallback-2026-06-01")).toBe(!scoped);
	},
);
