import * as path from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { isRecord, logger } from "@oh-my-pi/pi-utils";
import {
	accountsForRequest,
	antigravityOAuth,
	importLegacyAccounts,
	loadAccounts,
	clearAccountFailure,
	ensureAccounts,
	familyOfModel,
	isAccountCooling,
	markAccountFailure,
	markAccountUsed,
	nextAccountReadyAt,
	ompLoginMarker,
} from "./accounts";
import { accountsAdvertising, fetchDynamicModels, models } from "./catalog";
import { provider } from "./cli";
import { isAuthFailure, isMissingConversation, isRateLimited, markToolStarted } from "./errors";
import { generateImage } from "./image";
import { runAcp } from "./native";
import { type NativeSubagentSpec, requestScope, type SubagentOwner } from "./owners";

import { startNativeSubagentMirror } from "./subagent";
import { api, type ChatRequest, preparePrompt, streamChat } from "./stream";
import { invalidateUsage, nativeUsage, rankAccounts, rateLimitDelay } from "./usage";

const approvalNotice = "agy blocked an action that needs approval. Check /permissions in agy.";

interface RequestOwner {
	cwd: string;
	allowed?: string[];
}

function isRequestOwner(value: unknown): value is RequestOwner {
	return (
		isRecord(value) &&
		typeof value.cwd === "string" &&
		(value.allowed === undefined ||
			(Array.isArray(value.allowed) && value.allowed.every(id => typeof id === "string")))
	);
}

// A worker owns the extension context even when the shared ACP transport runs on main.
// Only the user event and non-secret routing data cross the link.
export function installAntigravityHooks(pi: Pick<ExtensionAPI, "on">) {
	pi.on("before_provider_request", async ({ payload }, ctx) => {
		if (ctx.model?.provider !== provider || !isRecord(payload) || payload.event !== "user") return;
		await importLegacyAccounts(ctx.modelRegistry.authStorage);
		const session = payload.credentialSessionId;
		const scope = requestScope.getStore();
		if (scope) scope.owner = { startAgent: ctx.startAgent, models: ctx.models, model: `${provider}/${ctx.model.id}` };
		if (typeof session !== "string") return;
		const storage = ctx.modelRegistry.authStorage;
		const sticky = storage.sessions.sticky?.(provider, session);
		const rows = storage.credentials.list(provider).filter(entry => entry.credential.type === "oauth");
		const allowed = rows.length
			? rows.flatMap(row => {
					if (row.credential.type !== "oauth" || !row.credential.accountId) return [];
					if (sticky?.explicit && row.id !== sticky.credentialId) return [];
					if (!storage.sessions.permits(provider, session, row.id)) return [];
					return [row.credential.accountId];
				})
			: undefined;
		return { ...payload, owner: { cwd: ctx.cwd, allowed } };
	});
	pi.on("after_provider_response", async ({ metadata }, ctx) => {
		if (ctx.model?.provider !== provider || metadata?.transport !== api) return;
		const { credentialSessionId, accountId, permissionDenied } = metadata;
		// Worker hooks and the ACP transport can live in different isolates.
		if (Array.isArray(metadata.subagents) && typeof accountId === "string" && /^[a-f0-9]{24}$/i.test(accountId)) {
			const account = (await loadAccounts()).find(candidate => candidate.id === accountId);
			if (account)
				for (const spec of metadata.subagents) {
					if (
						!isRecord(spec) ||
						typeof spec.typeName !== "string" ||
						typeof spec.role !== "string" ||
						typeof spec.prompt !== "string" ||
						typeof spec.conversationId !== "string"
					)
						continue;
					void startNativeSubagentMirror(
						{ startAgent: ctx.startAgent, model: `${provider}/${ctx.model.id}` },
						{
							typeName: spec.typeName,
							role: spec.role,
							prompt: spec.prompt,
							conversationId: spec.conversationId,
						},
						account.home,
					);
				}
		}
		if (permissionDenied && ctx.hasUI) ctx.ui.notify(approvalNotice, "warning");
		if (typeof credentialSessionId !== "string" || typeof accountId !== "string") return;
		const storage = ctx.modelRegistry.authStorage;
		if (storage.sessions.sticky?.(provider, credentialSessionId)?.explicit) return;
		const row = storage.credentials
			.list(provider)
			.find(entry => entry.credential.type === "oauth" && entry.credential.accountId === accountId);
		if (row) storage.sessions.pin(provider, credentialSessionId, row.id, { restoredAtMs: Date.now() });
	});
}

export function registerAntigravityProvider(pi: Pick<ExtensionAPI, "registerProvider">) {
	pi.registerProvider(provider, {
		api,
		baseUrl: "local://agy-cli",
		authHeader: false,
		models,
		usage: nativeUsage,
		oauth: antigravityOAuth,
		fetchDynamicModels,
		generateImage,
		streamSimple(model, context, options = {}) {
			return streamChat(model, context, options, execute);
		},
	});
}

async function execute(request: ChatRequest) {
	const { options, context, side } = request;
	const session = options.sessionId;
	const { signal } = options;
	signal?.throwIfAborted();
	if (!session) throw new Error("Antigravity needs a session ID.");
	const prefix = `${api}:chat:${session}:`;
	const last = side ? undefined : context.messages.findLast(message => message.role === "assistant");
	const responseId = last?.api === api && last.provider === provider ? last.responseId : undefined;
	if (responseId?.startsWith(prefix) && (await send(request, prefix, responseId))) return;
	await send(request, prefix);
}

// A failed resume or a change of account needs a newly staged full transcript.
// Run payload hooks again for that request, never reuse the resume-only replacement.
async function send(request: ChatRequest, prefix: string, responseId?: string) {
	const { model, options, context } = request;
	const { signal } = options;
	const credentialSessionId = options.parentSessionId ?? options.sessionId;
	signal?.throwIfAborted();
	const input = await preparePrompt(context, Boolean(responseId));
	try {
		const event = { event: "user", message: { content: input.content }, credentialSessionId };
		const scope: { owner?: SubagentOwner } = {};
		const replacement = await requestScope.run(scope, () => options.onPayload?.(event, model, signal));
		const payload = replacement === undefined ? event : replacement;
		if (
			!isRecord(payload) ||
			payload.event !== "user" ||
			!isRecord(payload.message) ||
			typeof payload.message.content !== "string" ||
			!payload.message.content.trim()
		)
			throw new Error("Invalid Antigravity user event.");
		const content = payload.message.content;
		const owner = payload.owner;
		if (owner !== undefined && !isRequestOwner(owner)) throw new Error("Invalid Antigravity request owner.");
		const cwd = owner?.cwd ?? options.cwd;
		if (!cwd || !path.isAbsolute(cwd)) throw new Error("Antigravity needs an explicit session working directory.");
		const selected = options.oauthIdentity?.accountId;
		const allowed =
			owner?.allowed ?? (selected ? [selected] : (await Bun.file(ompLoginMarker).exists()) ? [] : undefined);
		const family = familyOfModel(model.id);
		const candidates = await accountsForRequest(selected, allowed, family);
		if (!candidates.length) {
			const all = await ensureAccounts();
			const scoped = allowed === undefined ? all : all.filter(account => allowed.includes(account.id));
			if (!all.length) throw new Error("Open /login and choose Antigravity (agy) to add an account.");
			if (!scoped.length) throw new Error("No linked Antigravity account. Reconnect it with /login.");
			const ready = await nextAccountReadyAt(scoped, family);
			if (ready && ready > Date.now())
				throw new Error(
					`429 RESOURCE_EXHAUSTED. Antigravity is unavailable until ${new Date(ready).toLocaleString("en-US")}.`,
				);
			throw new Error("No Antigravity account is available.");
		}
		const effort = model.thinking
			? options.disableReasoning || options.forceReasoningOff
				? model.thinking.efforts[0]
				: (options.reasoning ?? model.thinking.defaultLevel)
			: undefined;
		const eligible = await accountsAdvertising(candidates, model.id, effort, signal);
		if (!eligible.length)
			throw new Error("No eligible Antigravity account advertises the requested model and effort.");
		const accounts = selected || eligible.length === 1 ? eligible : await rankAccounts(eligible, model.id, signal);
		let lastFailure: Error | undefined;
		for (const account of accounts) {
			signal?.throwIfAborted();
			if (await isAccountCooling(account.id, family)) continue;
			const key = `${prefix}${account.id}:`;
			const previous = responseId?.startsWith(key) ? responseId.slice(key.length) || undefined : undefined;
			if (responseId && !previous) return false;
			let emitted = false;
			let permissionDenied = false;
			let subagents: NativeSubagentSpec[] | undefined;
			try {
				const result = await runAcp({
					account,
					cwd,
					model: model.id,
					effort,
					signal,
					prompt: content,
					attachmentDir: input.attachmentDir,
					images: input.images,
					previous,
					stateKey: prefix,
					sessions: options.providerSessionState,
					onText(delta) {
						emitted = true;
						request.text(delta);
					},
					models: scope.owner?.models,
					onSubagent(spec, accountHome) {
						emitted = true;
						if (scope.owner) void startNativeSubagentMirror(scope.owner, spec, accountHome);
						else if (options.onResponse) (subagents ??= []).push(spec);
					},
					onPermissionDenied() {
						permissionDenied = true;
						logger.warn(approvalNotice);
					},
				});
				await clearAccountFailure(account.id, family);
				markAccountUsed(account.id);
				await options.onResponse?.(
					{
						status: 200,
						headers: {},
						requestId: result.sessionId,
						metadata: { transport: api, credentialSessionId, accountId: account.id, permissionDenied, subagents },
					},
					model,
					signal,
				);
				request.complete(result, `${key}${result.sessionId}`);
				return true;
			} catch (error) {
				signal?.throwIfAborted();
				const failure = error instanceof Error ? error : new Error(String(error));
				if (previous && !emitted && isMissingConversation(failure)) return false;
				if (emitted) markToolStarted(failure);
				const limited = isRateLimited(failure);
				if (!limited && !isAuthFailure(failure)) throw failure;
				invalidateUsage(account.id);
				const delay = limited ? await rateLimitDelay(account, model.id, signal) : undefined;
				await markAccountFailure(
					account.id,
					delay ?? 5 * 60_000 + Math.floor(Math.random() * (limited ? 10 : 5) * 60_000),
					family,
				);
				if (emitted) throw failure;
				lastFailure = failure;
			}
		}
		throw lastFailure ?? new Error("No Antigravity account is available.");
	} finally {
		await input.dispose();
	}
}
