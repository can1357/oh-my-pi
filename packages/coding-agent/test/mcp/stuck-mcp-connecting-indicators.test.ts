import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import * as mcpModule from "@oh-my-pi/pi-coding-agent/mcp";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import {
	MCP_CONNECTION_STATUS_EVENT_CHANNEL,
	type McpConnectionStatusEvent,
} from "@oh-my-pi/pi-coding-agent/mcp/startup-events";
import { MCPCommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/mcp-command-controller";
import {
	type MCPAddWizardDeps,
	MCPAddWizardModel,
	type MCPAddWizardOAuthResult,
} from "@oh-my-pi/pi-coding-agent/ui/overlays/panels/mcp-add-wizard-model";
import { initTheme } from "@oh-my-pi/pi-coding-agent/ui/theme/service";
import * as piUtils from "@oh-my-pi/pi-utils";
import { TempDir } from "@oh-my-pi/pi-utils";
import { corpusEnvironment } from "@oh-my-pi/pi-tui/testing/corpus";
import { createInteractiveModeContext, renderTranscript } from "../helpers/interactive-mode-context";
import { transcriptText } from "../helpers/mode-terminal";
import { createModeHarness } from "../helpers/tcodingagen19";

const DELAYED_FIXTURE = path.join(import.meta.dir, "..", "fixtures", "delayed-tool-mcp.ts");

beforeAll(() => initTheme());
afterEach(() => vi.restoreAllMocks());

describe("PR 5: MCP connecting banners, spinners, and wizard health checks", () => {
	it("emits disconnected/failed on abort and missing/auth-failed reconnect, clearing mcp-status banner", async () => {
		using dir = TempDir.createSync("@omp-mcp-pr5-");
		const manager = new MCPManager(dir.path());
		const events: McpConnectionStatusEvent[] = [];
		const unsub = manager.addConnectionStatusListener(event => events.push(event));
		// Scoped to this case: the harness session's real lease-retry interval would land on another case's
		// fake clock and break its timer count.
		const h = await createModeHarness({ eventBus: true });
		try {
			// 1. Aborted connectServers emits disconnected instead of leaving pending status.
			const connectPromise = manager.connectServers(
				{
					delayed: {
						type: "stdio",
						command: process.execPath,
						args: [DELAYED_FIXTURE],
					},
				},
				{},
				event => {
					events.push(event);
					if (event.type === "connecting") {
						void manager.disconnectAll();
					}
				},
				50,
			);
			await connectPromise;
			expect(events.some(e => e.type === "disconnected" && e.serverName === "delayed")).toBe(true);

			// 2. reconnectServer on missing config emits disconnected; auth challenge returning undefined emits failed.
			events.length = 0;
			expect(await manager.reconnectServer("unknown")).toBeNull();
			expect(events).toEqual([{ type: "disconnected", serverName: "unknown" }]);

			const authManager = new MCPManager(dir.path());
			authManager.setAuthHandler(async () => undefined);
			try {
				await authManager.connectServers(
					{ s1: { type: "http", url: "https://127.0.0.1:1/mcp" } },
					{},
					undefined,
					0,
				);
				const authEvents: McpConnectionStatusEvent[] = [];
				const stopAuth = authManager.addConnectionStatusListener(e => authEvents.push(e));
				await authManager.reconnectServer("s1", { authChallenge: { wwwAuthenticate: ["Bearer"] } });
				stopAuth();
				expect(authEvents.some(e => e.type === "failed" && e.serverName === "s1")).toBe(true);
			} finally {
				await authManager.disconnectAll();
			}

			// 3. InteractiveMode clears the keyed mcp-status block when disconnected removes the last server.
			h.eventBus.emit(MCP_CONNECTION_STATUS_EVENT_CHANNEL, {
				type: "connecting",
				serverNames: ["delayed"],
			});
			expect(transcriptText(h.mode.shell)).toContain("Connecting to MCP servers: delayed");

			h.eventBus.emit(MCP_CONNECTION_STATUS_EVENT_CHANNEL, {
				type: "disconnected",
				serverName: "delayed",
			});
			expect(transcriptText(h.mode.shell)).not.toContain("Connecting to MCP servers");
			expect(transcriptText(h.mode.shell)).not.toContain("Still connecting");
		} finally {
			try {
				unsub();
				await manager.disconnectAll();
			} finally {
				await h.dispose();
			}
		}
	});

	it("settles mcpConnectingBlock with error text and stops 80ms interval when refreshMCPTools throws", async () => {
		using dir = TempDir.createSync("@omp-mcp-cmd-");
		vi.spyOn(piUtils, "getProjectDir").mockReturnValue(dir.path());
		vi.useFakeTimers();
		try {
			const fakeManager = {
				waitForConnection: async () => ({}) as never,
				getConnectionStatus: () => "connected",
				getTools: () => [],
				getEnabledServers: () => ["srv"],
				getDisabledServers: () => [],
				isServerExplicitlyEnabled: () => true,
				isServerDisabled: () => false,
				connectServers: async () => ({
					connectedServers: ["srv"],
					errors: new Map(),
				}),
				disconnectAll: async () => {},
			} as unknown as MCPManager;
			vi.spyOn(mcpModule, "reconnectMCPServers").mockResolvedValue({
				manager: fakeManager,
				errors: new Map(),
				warnings: [],
			} as never);
			const ctx = createInteractiveModeContext({
				mcpManager: fakeManager,
				session: {
					refreshMCPTools: async () => {
						throw new Error("refresh boom");
					},
				},
			});
			const controller = new MCPCommandController(ctx);
			await controller.handle("/mcp add srv --scope project -- echo hi");

			const transcript = renderTranscript(ctx).join("\n");
			expect(transcript).toContain('Connected to "srv", but failed to refresh tools: refresh boom');
			expect(ctx.showError).toHaveBeenCalledWith("Failed to add server: refresh boom");

			// Advancing past one 80ms tick allows mcpConnectingBlock's interval callback to clear itself cleanly.
			vi.advanceTimersByTime(160);
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it("stops MCPAddWizardModel health-check spinner on goBack and ignores late test resolution", async () => {
		const env = corpusEnvironment("dark");
		const tests: PromiseWithResolvers<void>[] = [];
		const oauths: PromiseWithResolvers<MCPAddWizardOAuthResult>[] = [];
		let spinnerStops = 0;
		let activeSpinner = false;

		const deps: MCPAddWizardDeps = {
			validateServerName: () => undefined,
			analyzeAuthError: () => ({
				requiresAuth: true,
				authType: "oauth",
				oauth: {
					authorizationUrl: "https://auth.example.com/authorize",
					tokenUrl: "https://auth.example.com/token",
					registrationUrl: "",
					scopes: "",
				},
			}),
			discoverOAuthEndpoints: async () => null,
			fetchResourceMetadataScopes: async () => undefined,
		};

		const model = new MCPAddWizardModel(
			deps,
			{
				onComplete: () => {},
				onCancel: () => {},
				onTestConnection: () => {
					const d = Promise.withResolvers<void>();
					tests.push(d);
					return d.promise;
				},
				onOAuth: () => {
					const d = Promise.withResolvers<MCPAddWizardOAuthResult>();
					oauths.push(d);
					return d.promise;
				},
			},
			{ theme: env.theme },
			{
				initialName: "linear",
				clock: {
					delay: () => Promise.resolve(),
					every: () => {
						activeSpinner = true;
						return () => {
							if (activeSpinner) {
								activeSpinner = false;
								spinnerStops++;
							}
						};
					},
				},
			},
		);

		// Drive: transport (default stdio -> pick http index 1) -> url -> testConnection (401 -> oauth) -> healthCheck
		model.key("down");
		model.key("enter"); // transport: http -> url
		model.paste("https://mcp.example.com/mcp");
		model.key("enter"); // submit url -> #testConnection
		expect(tests).toHaveLength(1);

		tests[0]!.reject(new Error("401 Unauthorized"));
		for (let i = 0; i < 6; i++) await Promise.resolve();
		expect(oauths).toHaveLength(1);

		oauths[0]!.resolve({ credentialId: "cred-1", clientId: "cid" });
		for (let i = 0; i < 6; i++) await Promise.resolve();

		// Now inside #healthCheck awaiting tests[1] with active 80ms spinner.
		expect(tests).toHaveLength(2);
		expect(activeSpinner).toBe(true);

		// Cancel/go back via Escape while health check is in flight.
		model.key("escape");
		expect(activeSpinner).toBe(false);
		expect(spinnerStops).toBe(1);
		const stepAfterBack = model.step;

		// Late health-check resolution must not advance to scope.
		tests[1]!.resolve();
		for (let i = 0; i < 6; i++) await Promise.resolve();
		expect(model.step).toBe(stepAfterBack);
		expect(model.step).not.toBe("scope");
	});

	it("C19: connectServers emits connected even when onToolsChanged throws", async () => {
		const server = Bun.serve({
			port: 0,
			fetch: async req => {
				if (req.method !== "POST") return new Response(null, { status: 405 });
				const body = (await req.json()) as { id?: number | string; method?: string };
				if (body.method === "initialize") {
					return Response.json({
						jsonrpc: "2.0",
						id: body.id,
						result: {
							protocolVersion: "2025-03-26",
							capabilities: { tools: {} },
							serverInfo: { name: "c19", version: "1.0.0" },
						},
					});
				}
				if (body.method === "notifications/initialized") {
					return new Response(null, { status: 202 });
				}
				if (body.method === "tools/list") {
					return Response.json({
						jsonrpc: "2.0",
						id: body.id,
						result: { tools: [] },
					});
				}
				return Response.json({ jsonrpc: "2.0", id: body.id, result: {} });
			},
		});
		const events: McpConnectionStatusEvent[] = [];
		const manager = new MCPManager("/tmp/mcp-test-c19");
		manager.setOnToolsChanged(() => {
			throw new Error("tools-changed boom");
		});
		const stop = manager.addConnectionStatusListener(event => events.push(event));
		try {
			await manager.connectServers({ s1: { type: "http", url: `http://127.0.0.1:${server.port}/mcp` } }, {});
			expect(events.some(e => e.type === "connected" && e.serverName === "s1")).toBe(true);
		} finally {
			stop();
			await manager.disconnectAll();
			server.stop(true);
		}
	});

	it("C23: model.dispose() stops health-check spinner and aborts oauth", async () => {
		const tests: Array<PromiseWithResolvers<void>> = [];
		const oauths: Array<PromiseWithResolvers<MCPAddWizardOAuthResult>> = [];
		let oauthSignal: AbortSignal | undefined;
		let spinnerStops = 0;
		let activeSpinner = false;

		const deps: MCPAddWizardDeps = {
			validateServerName: () => undefined,
			analyzeAuthError: () => ({
				requiresAuth: true,
				authType: "oauth",
				oauth: {
					authorizationUrl: "https://auth.example.com/authorize",
					tokenUrl: "https://auth.example.com/token",
					registrationUrl: "",
					scopes: "",
				},
			}),
			discoverOAuthEndpoints: async () => null,
			fetchResourceMetadataScopes: async () => undefined,
		};

		const model = new MCPAddWizardModel(
			deps,
			{
				onComplete: () => {},
				onCancel: () => {},
				onTestConnection: () => {
					const d = Promise.withResolvers<void>();
					tests.push(d);
					return d.promise;
				},
				onOAuth: (_authUrl, _tokenUrl, _clientId, _clientSecret, _scopes, options) => {
					oauthSignal = options?.abortSignal;
					const d = Promise.withResolvers<MCPAddWizardOAuthResult>();
					oauths.push(d);
					return d.promise;
				},
			},
			{ theme: currentTheme },
			{
				initialName: "linear",
				clock: {
					delay: () => Promise.resolve(),
					every: () => {
						activeSpinner = true;
						return () => {
							if (activeSpinner) {
								activeSpinner = false;
								spinnerStops++;
							}
						};
					},
				},
			},
		);

		model.key("down");
		model.key("enter");
		model.paste("https://mcp.example.com/mcp");
		model.key("enter");
		tests[0]!.reject(new Error("401 Unauthorized"));
		for (let i = 0; i < 6; i++) await Promise.resolve();
		expect(oauthSignal?.aborted).toBe(false);
		model.dispose();
		expect(oauthSignal?.aborted).toBe(true);
		expect(activeSpinner).toBe(false);
		oauths[0]!.resolve({ credentialId: "cred-1", clientId: "cid" });
		for (let i = 0; i < 6; i++) await Promise.resolve();
		expect(tests).toHaveLength(1);
		expect(activeSpinner).toBe(false);
		expect(spinnerStops).toBe(0);
	});
});
