import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AuthStorage, getCustomApi } from "@oh-my-pi/pi-ai";
import { isRecord } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../../src/config/model-registry";
import { resetSettingsForTest, Settings } from "../../src/config/settings";
import { createAgentSession, loadCliExtensionProviders } from "../../src/sdk";
import { SessionManager } from "../../src/session/session-manager";
import { AgentRegistry } from "../../src/registry/agent-registry";
import { loadSessionMessagesReadOnly } from "../../src/session/session-loader";
import { bareSessionOptions } from "../helpers/sdk-bare-session";

const settings = await Settings.init({
	inMemory: true,
	cwd: process.cwd(),
	overrides: { extensions: [], disabledExtensions: [] },
});
const authStorage = await AuthStorage.create(":memory:");
const modelRegistry = new ModelRegistry(authStorage);
try {
	await loadCliExtensionProviders(modelRegistry, settings, process.cwd(), { disableExtensionDiscovery: true });
	await modelRegistry.refreshProvider("antigravity", "online");
	const model = modelRegistry
		.getAll("all")
		.find(item => item.provider === "antigravity" && item.id === "gemini-4-carbon");
	if (!model) throw new Error("Antigravity chat model was not registered.");
	const api = getCustomApi(model.api);
	if (!api) throw new Error("Antigravity custom API was not registered.");
	const stream = api.streamSimple(
		model,
		{
			systemPrompt: ["System prompt"],
			messages: [{ role: "user", content: "Reply with CLI_OK", timestamp: Date.now() }],
		},
		{ sessionId: "antigravity-cli-probe", cwd: process.cwd() },
	);
	let text = "";
	let error = "";
	for await (const event of stream) {
		if (event.type === "text_delta") text += event.delta;
		else if (event.type === "error") error = event.error.errorMessage ?? "stream error";
	}
	if (error) throw new Error(error);
	console.log(`TEXT:${text}`);
	const open = async (name: string, taskDepth: number) => {
		const cwd = path.join(os.homedir(), name);
		await fs.mkdir(cwd);
		const sessionManager = SessionManager.inMemory(cwd);
		const { session } = await createAgentSession({
			...bareSessionOptions(),
			model,
			cwd,
			agentDir: cwd,
			sessionManager,
			settings: Settings.isolated(),
			modelRegistry,
			taskDepth,
			toolNames: ["read"],
			rules: [],
			preloadedCustomToolPaths: [],
			deferInteractiveStartupWork: true,
		});
		const { onPayload, onResponse } = session.prepareSimpleStreamOptions({});
		const sessionId = sessionManager.getSessionId();
		return {
			run(id = sessionId, parentSessionId?: string, replace = false) {
				return api
					.streamSimple(
						model,
						{
							messages: [{ role: "user", content: "session_owner", timestamp: Date.now() }],
						},
						{
							sessionId: id,
							parentSessionId,
							async onPayload(payload, model, signal) {
								const bound = structuredClone(await onPayload?.(structuredClone(payload), model, signal));
								if (!replace) return bound;
								if (!isRecord(bound) || !isRecord(bound.message) || bound.message.content !== "session_owner")
									throw new Error("Missing outgoing agy message");
								return { ...bound, message: { content: "session_owner:replaced" } };
							},
							onResponse: (response, model, signal) => onResponse?.(structuredClone(response), model, signal),
						},
					)
					.result();
			},
			sessionId,
			async [Symbol.asyncDispose]() {
				await session.dispose();
			},
		};
	};
	await using parent = await open("parent-root", 0);
	await using child = await open("child-root", 1);
	const provider = "antigravity";
	const linked = "abcdefabcdefabcdefabcdef";
	const other = "000000000000000000000000";
	await authStorage.credentials.set(
		provider,
		[linked, other].map(accountId => ({
			type: "oauth" as const,
			access: "fixture",
			refresh: "fixture",
			expires: Date.now() + 60_000,
			accountId,
			email: `${accountId}@example.com`,
		})),
	);
	const registry = new AgentRegistry();
	const hubDir = path.join(os.homedir(), "hub");
	await fs.mkdir(hubDir);
	const { session: hub } = await createAgentSession({
		...bareSessionOptions(),
		model,
		cwd: hubDir,
		agentDir: hubDir,
		agentRegistry: registry,
		sessionManager: SessionManager.create(hubDir, path.join(hubDir, "sessions")),
		settings: Settings.isolated({
			modelRoles: { smol: "antigravity/gemini-4-carbon:low", slow: "antigravity/gemini-4-neon:high" },
		}),
		modelRegistry,
		rules: [],
		toolNames: ["read"],
		preloadedCustomToolPaths: [],
		deferInteractiveStartupWork: true,
	});
	try {
		const parked = Promise.withResolvers<string>();
		const stop = registry.onChange(({ ref }) => {
			if (ref.kind === "sub" && ref.status === "parked") parked.resolve(ref.id);
		});
		const { onPayload, onResponse } = hub.prepareSimpleStreamOptions({});
		const reply = await api
			.streamSimple(
				model,
				{
					systemPrompt: ["System prompt", "⁂ Role\nCheck the assignment"],
					messages: [{ role: "user", content: "HUB_PROBE", timestamp: 0 }],
				},
				{ sessionId: hub.sessionManager.getSessionId(), onPayload, onResponse },
			)
			.result();
		if (reply.stopReason !== "stop") throw new Error(reply.errorMessage ?? reply.stopReason);
		const timer = setTimeout(() => parked.reject(new Error("No parked Agent Hub row")), 3000);
		const id = await parked.promise.finally(() => {
			clearTimeout(timer);
			stop();
		});
		const ref = registry.get(id)!;
		const transcript = await loadSessionMessagesReadOnly(ref.sessionFile!);
		const last = transcript.at(-1);
		if (hub.yieldQueue.hasDeliverable("async-result")) throw new Error("Duplicate native result delivery");
		console.log(
			`HUB:${JSON.stringify({ parent: ref.parentId, agent: ref.history?.agent, count: registry.list().filter(item => item.kind === "sub").length, roles: transcript.map(message => message.role), last: last?.role === "assistant" ? last.content : undefined })}`,
		);
	} finally {
		await hub.dispose();
	}
	const replies = await Promise.all([
		parent.run(),
		child.run(),
		parent.run("side", parent.sessionId),
		child.run("fresh"),
		parent.run("advisor", undefined, true),
	]);
	const restricted = authStorage.sessions.restrict(provider, "credential-owner", [`account:${other}`]);
	const forbidden = await parent.run("forbidden-side", "credential-owner");
	authStorage.sessions.unrestrict(provider, "credential-owner", restricted);
	const allowed = await parent.run("allowed-side", "credential-owner");
	const rows = new Map(
		authStorage.credentials
			.list(provider)
			.map(({ id, credential }) => [credential.type === "oauth" ? credential.accountId : undefined, id]),
	);
	const parentPinned = authStorage.sessions.sticky?.(provider, "credential-owner")?.credentialId === rows.get(linked);
	authStorage.sessions.pin(provider, "credential-owner", rows.get(other)!);
	const explicitlyPinned = await parent.run("pinned-side", "credential-owner");
	console.log(
		JSON.stringify({
			roots: replies.map(reply => (reply.content[0]?.type === "text" ? reply.content[0].text : reply.errorMessage)),
			forbidden: forbidden.errorMessage,
			explicitlyPinned: explicitlyPinned.errorMessage,
			parentPinned,
			sidePinned: Boolean(authStorage.sessions.sticky?.(provider, "allowed-side")),
			sideResponse: allowed.responseId,
		}),
	);
} finally {
	authStorage.close();
	resetSettingsForTest();
}
