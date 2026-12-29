/**
 * One prompt-cache head write for subagents that start together.
 *
 * Subagents a session starts on one model, static system prompt and tools share
 * that head on endpoints that cache it across sessions ({@link sharesPromptCacheHead}:
 * OpenAI GPT-5.6+). No request can read an entry another is still writing, so
 * subagents starting together would each write it. The first of them to send
 * leads: its request goes at once and writes the head. A sibling whose first
 * request comes before the leader's first output waits for that output, then
 * reads the head. When the leader fails before any output, the next sibling
 * leads instead.
 *
 * The {@link PromptCacheFanout} lives with the spawning session; each subagent
 * holds a {@link PromptCacheFanoutMember}, a plain object of functions, so it
 * crosses into a subagent worker as remote callables. The request itself goes
 * where the subagent's session runs ({@link sendWithPromptCacheHead}).
 *
 * @example
 * ```ts ignore
 * const member = session.promptCacheFanout.join();
 * try {
 * 	await runSubprocess({ ...options, promptCacheMember: member }); // its first request leads or waits
 * } finally {
 * 	member.leave();
 * }
 * ```
 */
import type { CacheRetention, Context, Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { sharesPromptCacheHead } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { systemPromptCacheAnchor } from "@oh-my-pi/pi-ai/utils";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";

/** How long after its leader sent a head counts as cached: inside OpenAI's 30-minute minimum lifetime. */
const HEAD_FRESH_MS = 25 * 60_000;

/** Sends the request: a stream, or one that waits for a provider slot first. */
export type SendRequest = () => AssistantMessageEventStream | Promise<AssistantMessageEventStream>;

/** What a subagent's first request does about its head. */
export type PromptCacheHeadClaim =
	| { kind: "send" }
	/** Another member's request is writing the head: claim again once `written` settles. */
	| { kind: "wait"; written: Promise<void> }
	/** Send now; call `settle` at the request's first output (`true`) or its failure before one (`false`). */
	| { kind: "lead"; settle: (written: boolean) => void };

/** One subagent's place in a {@link PromptCacheFanout}. */
export interface PromptCacheFanoutMember {
	/** The subagent's first request claims its head; see {@link PromptCacheHeadClaim}. */
	claim(key: string): Promise<PromptCacheHeadClaim>;
	/** The subagent ended: a head it still leads counts as unwritten, so a waiting sibling leads. Idempotent. */
	leave(): void;
}

/** A subagent's first request: what its cached head is built from. */
export interface PromptCacheHeadRequest {
	model: Model;
	context: Context;
	options: SimpleStreamOptions;
	/** The retention the provider applies: `options.cacheRetention`, else `providers.cacheRetention`. */
	cacheRetention: CacheRetention | undefined;
}

interface HeadWrite {
	sentAt: number;
	/** Settles at the leader's first output or failure; cleared once written. */
	pending?: Promise<void>;
}

/** Coordinates the head writes of the subagents one session starts; see the module doc. */
export class PromptCacheFanout {
	readonly #heads = new Map<string, HeadWrite>();

	/** Register a subagent; release it with {@link PromptCacheFanoutMember.leave} when it ends. */
	join(): PromptCacheFanoutMember {
		/** The settle of a head this member leads. */
		let settle: ((written: boolean) => void) | undefined;
		return {
			claim: async key => {
				const claim = this.#claim(key);
				if (claim.kind === "lead") settle = claim.settle;
				return claim;
			},
			leave: () => settle?.(false),
		};
	}

	#claim(key: string): PromptCacheHeadClaim {
		const now = Date.now();
		const head = this.#heads.get(key);
		if (head && now - head.sentAt < HEAD_FRESH_MS) {
			return head.pending ? { kind: "wait", written: head.pending } : { kind: "send" };
		}
		for (const [staleKey, stale] of this.#heads) {
			if (now - stale.sentAt >= HEAD_FRESH_MS) this.#heads.delete(staleKey);
		}
		const { promise, resolve } = Promise.withResolvers<void>();
		const write: HeadWrite = { sentAt: now, pending: promise };
		this.#heads.set(key, write);
		return {
			kind: "lead",
			settle: written => {
				if (!write.pending) return;
				write.pending = undefined;
				if (!written && this.#heads.get(key) === write) this.#heads.delete(key);
				resolve();
			},
		};
	}
}

/**
 * Send a subagent's first request as its member's claims say: at once when its
 * head is cached, after the sibling writing it got its first output, or as the
 * leader whose first output releases the siblings waiting on it. Sends at once,
 * claiming nothing, when no other session reads the head: the model shares none,
 * caching is off, or there is no system prompt.
 */
export async function sendWithPromptCacheHead(
	member: PromptCacheFanoutMember,
	request: PromptCacheHeadRequest,
	send: SendRequest,
): Promise<AssistantMessageEventStream> {
	const key = headKey(request);
	if (key === undefined) return send();
	while (true) {
		const claim = await member.claim(key);
		if (claim.kind === "send") return send();
		if (claim.kind === "lead") return lead(send, claim.settle);
		await claim.written;
	}
}

/** What shapes the cached head: model, head text, tools, and the controls OpenAI renders before the conversation. */
function headKey({ model, context, options, cacheRetention }: PromptCacheHeadRequest): string | undefined {
	if (!sharesPromptCacheHead(model, cacheRetention)) return undefined;
	const segments = context.systemPrompt ?? [];
	const head = segments.slice(0, systemPromptCacheAnchor(segments) + 1);
	if (head.length === 0) return undefined;
	return Bun.hash(
		JSON.stringify([
			model.provider,
			model.id,
			model.baseUrl,
			head,
			context.tools?.map(tool => [tool.name, tool.description, tool.parameters]),
			options.reasoning,
			options.textVerbosity,
		]),
	).toString(36);
}

/**
 * Send as the head's leader. The provider has processed the prompt, and so
 * written the head, by the time the reply's first output reaches the stream;
 * `settle` reports that, or the request's failure before it, once.
 */
async function lead(send: SendRequest, settle: (written: boolean) => void): Promise<AssistantMessageEventStream> {
	let settled = false;
	const release = (written: boolean): void => {
		if (settled) return;
		settled = true;
		settle(written);
	};
	let inner: AssistantMessageEventStream;
	try {
		inner = await send();
	} catch (error) {
		release(false);
		throw error;
	}
	const out = new AssistantMessageEventStream();
	out.forwardLocalWorkFrom(inner);
	void (async () => {
		try {
			for await (const event of inner) {
				if (event.type !== "start") release(event.type !== "error");
				out.push(event);
				if (event.type === "done" || event.type === "error") return;
			}
			out.end(await inner.result());
		} catch (error) {
			out.fail(error);
		} finally {
			release(false);
			out.forwardLocalWorkFrom(undefined);
		}
	})();
	return out;
}
