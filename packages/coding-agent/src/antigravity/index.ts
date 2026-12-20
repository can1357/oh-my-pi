import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { logger } from "@oh-my-pi/pi-utils";
import {
	accountsForRequest,
	antigravityOAuth,
	clearAccountFailure,
	ensureAccounts,
	familyOfModel,
	isAccountCooling,
	markAccountFailure,
	markAccountUsed,
	nextAccountReadyAt,
	ompLoginMarker,
} from "./accounts";
import { fetchDynamicModels, models } from "./catalog";
import { provider } from "./cli";
import { isAuthFailure, isMissingConversation, isRateLimited, markToolStarted } from "./errors";
import { generateImage } from "./image";
import { runCli } from "./native";
import { api, type ChatRequest, preparePrompt, streamChat } from "./stream";
import { invalidateUsage, nativeUsage, rankAccounts, rateLimitDelay } from "./usage";

// The API registry shares one callback. The caller's payload hook, not the
// registering extension, owns this particular request and its credential scope.
class SessionRequest {
	#owner?: ExtensionContext;

	constructor(readonly sessionId: string) {}

	bind(ctx: ExtensionContext) {
		this.#owner = ctx;
	}

	get owner() {
		// Extension errors are isolated by the runner, so reject mismatches here, after dispatch.
		if (this.#owner && this.#owner.sessionManager.getSessionId() !== this.sessionId) {
			throw new Error("Antigravity session mismatch.");
		}
		return this.#owner;
	}
}

export function installAntigravityHooks(pi: Pick<ExtensionAPI, "on">) {
	pi.on("before_provider_request", ({ payload }, ctx) => {
		if (payload instanceof SessionRequest && ctx.model?.provider === provider) payload.bind(ctx);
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
	const { model, options, context, side } = request;
	const session = options.sessionId;
	const { signal } = options;
	signal?.throwIfAborted();
	if (!session) throw new Error("Antigravity needs a session ID.");
	const binding = new SessionRequest(options.parentSessionId ?? session);
	await options.onPayload?.(binding, model, signal);
	const ctx = binding.owner;
	const cwd = ctx?.cwd ?? options.cwd;
	if (!cwd || !path.isAbsolute(cwd)) throw new Error("Antigravity needs an explicit session working directory.");
	const storage = ctx?.modelRegistry.authStorage;
	const sticky = storage?.sessions?.sticky?.(provider, session);
	const rows = storage?.credentials.list(provider).filter(entry => entry.credential.type === "oauth");
	const linked = rows?.flatMap(row => {
		if (row.credential.type !== "oauth" || !row.credential.accountId) return [];
		if (storage?.sessions?.permits && !storage.sessions.permits(provider, session, row.id)) return [];
		if (sticky?.explicit && row.id !== sticky.credentialId) return [];
		return [row.credential.accountId];
	});
	const selected = options.oauthIdentity?.accountId;
	const allowed = rows?.length
		? linked
		: selected
			? [selected]
			: (await Bun.file(ompLoginMarker).exists())
				? []
				: undefined;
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
	const accounts = selected || candidates.length === 1 ? candidates : await rankAccounts(candidates, model.id, signal);
	const effort = model.thinking
		? options.disableReasoning || options.forceReasoningOff
			? model.thinking.efforts[0]
			: (options.reasoning ?? model.thinking.defaultLevel)
		: undefined;
	// Never resume a conversation created with the former native-tool profile.
	const prefix = `${api}:chat:${session}:`;
	const last = side ? undefined : context.messages.findLast(message => message.role === "assistant");
	const responseId =
		last?.role === "assistant" && last.api === api && last.provider === provider ? last.responseId : undefined;
	const input = await preparePrompt(request, ctx?.agent.kind === "sub" && !side);
	let lastFailure: Error | undefined;
	try {
		for (const account of accounts) {
			signal?.throwIfAborted();
			if (await isAccountCooling(account.id, family)) continue;
			const key = `${prefix}${account.id}:`;
			const previous = responseId?.startsWith(key) ? responseId.slice(key.length) || undefined : undefined;
			let emitted = false;
			const run = (conversation?: string) =>
				runCli({
					account,
					cwd,
					model: model.id,
					effort,
					signal,
					prompt: input.message(conversation),
					attachmentDir: input.attachmentDir,
					previous: conversation,
					onText(delta) {
						emitted = true;
						request.text(delta);
					},
					onPermissionDenied() {
						const notice = "agy blocked an action that needs approval. Check /permissions in agy.";
						if (ctx?.hasUI) ctx.ui.notify(notice, "warning");
						else logger.warn(notice);
					},
				});
			try {
				const result = await run(previous).catch(error => {
					if (previous && !emitted && error instanceof Error && isMissingConversation(error)) return run();
					throw error;
				});
				await clearAccountFailure(account.id, family);
				markAccountUsed(account.id);
				if (!sticky?.explicit) {
					const row = rows?.find(
						entry => entry.credential.type === "oauth" && entry.credential.accountId === account.id,
					);
					if (row) storage?.sessions?.pin?.(provider, session, row.id, { restoredAtMs: Date.now() });
				}
				request.complete(result, `${key}${result.sessionId}`);
				return;
			} catch (error) {
				signal?.throwIfAborted();
				const failure = error instanceof Error ? error : new Error(String(error));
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
