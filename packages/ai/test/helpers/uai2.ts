import { vi } from "bun:test";
import * as os from "node:os";
import { AnthropicMessages } from "@oh-my-pi/pi-ai/providers/anthropic-client";
import { OAuthCallbackFlow, type OAuthCallbackFlowOptions } from "@oh-my-pi/pi-ai/registry/oauth/callback-server";
import type { OAuthAuthInfo, OAuthController, OAuthCredentials } from "@oh-my-pi/pi-ai/registry/oauth/types";
import type { Api, AssistantMessage, Model, ModelSpec, ToolResultMessage } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { type MockReply, toRequest } from "./tai10-anthropic";

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

/** Zero-cost reasoning model; `id` doubles as the display name. */
export function testModel<TApi extends Api>(
	api: TApi,
	provider: string,
	id: string,
	spec: Partial<ModelSpec<TApi>> = {},
): Model<TApi> {
	return buildModel({
		id,
		name: id,
		api,
		provider,
		baseUrl: "",
		input: ["text"],
		cost: ZERO_COST,
		maxTokens: 8_192,
		contextWindow: 200_000,
		reasoning: true,
		...spec,
	} as ModelSpec<TApi>);
}

/** Assistant turn with zero usage; defaults to an Anthropic tool-use turn. */
export function assistantMessage(
	content: AssistantMessage["content"],
	overrides: Partial<AssistantMessage> = {},
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: { ...ZERO_COST, totalTokens: 0, cost: { ...ZERO_COST, total: 0 } },
		stopReason: "toolUse",
		timestamp: 0,
		...overrides,
	};
}

export function toolResultMessage(
	toolCallId: string,
	text = "ok",
	overrides: Partial<ToolResultMessage> = {},
): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName: "read",
		content: [{ type: "text", text }],
		isError: false,
		timestamp: 0,
		...overrides,
	};
}

/**
 * Stub `AnthropicMessages.prototype.create`; `reply(attempt, params)` answers
 * each call (1-based). Returns the recorded request params.
 */
export function stubAnthropicCreate(
	reply: (attempt: number, params: Record<string, unknown>) => MockReply,
): Record<string, unknown>[] {
	const payloads: Record<string, unknown>[] = [];
	vi.spyOn(AnthropicMessages.prototype, "create").mockImplementation(((params: Record<string, unknown>) => {
		payloads.push(params);
		return toRequest(reply(payloads.length, params));
	}) as never);
	return payloads;
}

export type WireBlock = { type: string; [key: string]: unknown };

/** Content blocks of the first assistant message in a captured request payload. */
export function firstAssistantBlocks(params: Record<string, unknown> | undefined): WireBlock[] {
	const messages = (params?.messages ?? []) as { role: string; content: unknown }[];
	const content = messages.find(message => message.role === "assistant")?.content;
	return Array.isArray(content) ? (content as WireBlock[]) : [];
}

/**
 * OAuth callback flow driven without an authorization server: the auth URL
 * carries `redirect_uri` and `state`; the token exchange returns `access-<code>`.
 */
export class ProbeCallbackFlow extends OAuthCallbackFlow {
	authUrlCalls = 0;
	lastRedirectUri?: string;

	async generateAuthUrl(state: string, redirectUri: string): Promise<{ url: string }> {
		this.authUrlCalls += 1;
		this.lastRedirectUri = redirectUri;
		const url = new URL("https://provider.example.com/authorize");
		url.searchParams.set("redirect_uri", redirectUri);
		url.searchParams.set("state", state);
		// Long enough that a narrow TUI would clip the URL (#4418).
		url.searchParams.set("scope", "x".repeat(200));
		return { url: url.toString() };
	}

	async exchangeToken(code: string): Promise<OAuthCredentials> {
		return { access: `access-${code}`, refresh: "refresh", expires: Date.now() + 60_000 };
	}
}

export interface StartedCallbackFlow {
	flow: ProbeCallbackFlow;
	info: OAuthAuthInfo;
	login: Promise<OAuthCredentials>;
	redirectUri: string;
	state: string;
	/** Abort the flow and await its teardown. */
	stop: () => Promise<void>;
}

/** Start a {@link ProbeCallbackFlow} and resolve once `onAuth` fires (the callback server is live). */
export async function startCallbackFlow(
	options: OAuthCallbackFlowOptions = { preferredPort: 0 },
	ctrl: OAuthController = {},
): Promise<StartedCallbackFlow> {
	const abort = new AbortController();
	const authFired = Promise.withResolvers<OAuthAuthInfo>();
	const flow = new ProbeCallbackFlow(
		{ onAuth: info => authFired.resolve(info), signal: abort.signal, ...ctrl },
		options,
	);
	const login = flow.login();
	login.catch(() => undefined);
	const info = await Promise.race([
		authFired.promise,
		login.then(() => {
			throw new Error("login finished before onAuth");
		}),
	]);
	const authUrl = new URL(info.url);
	return {
		flow,
		info,
		login,
		redirectUri: authUrl.searchParams.get("redirect_uri") ?? "",
		state: authUrl.searchParams.get("state") ?? "",
		stop: async () => {
			abort.abort("test done");
			await login.catch(() => undefined);
		},
	};
}

/** Whether this host can bind the IPv6 loopback at all (probed with `Bun.serve`, not the flow's own check). */
export function canBindIpv6Loopback(): boolean {
	try {
		Bun.serve({ hostname: "::1", port: 0, fetch: () => new Response("probe") }).stop(true);
		return true;
	} catch {
		return false;
	}
}

/** Bind a squatter on `hostname` answering 500; returns its port. */
export function occupyPort(hostname = "127.0.0.1"): { port: number; release: () => void } {
	const server = Bun.serve({ hostname, port: 0, fetch: () => new Response("squatter", { status: 500 }) });
	const port = server.port;
	if (typeof port !== "number") {
		server.stop(true);
		throw new Error("Bun.serve({ port: 0 }) did not assign a numeric port");
	}
	return { port, release: () => server.stop(true) };
}

/** Claim and immediately release a loopback port, so a test can pin a known-free one. */
export function freeLoopbackPort(): number {
	const { port, release } = occupyPort();
	release();
	return port;
}

/** Simulate a kernel with IPv6 disabled: the loopback exposes only 127.0.0.1 (#8814). */
export function mockIpv4OnlyInterfaces(): void {
	vi.spyOn(os, "networkInterfaces").mockReturnValue({
		lo: [
			{
				address: "127.0.0.1",
				netmask: "255.0.0.0",
				family: "IPv4",
				mac: "00:00:00:00:00:00",
				internal: true,
				cidr: "127.0.0.1/8",
			},
		],
	});
}

/** Anthropic-style HTTP 400 whose message carries a JSON error body. */
export function anthropic400(type: string, message: string): Error {
	return Object.assign(new Error(`400 ${JSON.stringify({ type: "error", error: { type, message } })}`), {
		status: 400,
	});
}
