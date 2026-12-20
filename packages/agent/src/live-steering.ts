/**
 * Agent side of provider live steering ({@link LiveSteering}).
 *
 * A provider that can put user input into the response it is streaming (OpenAI
 * Responses `response.steer`) pulls queued steering through a
 * {@link LiveSteeringChannel}. The loop records what the provider accepted right
 * after that response, so the transcript matches what the model saw; anything
 * it declined is injected at the next boundary like ordinary steering. Steering
 * the call's own admission refused is not: the refusal ends the request, and
 * the agent keeps that input queued, withheld, for a later explicit request.
 * Steering the provider accepted before the refusal was delivered, and stays
 * recorded.
 */
import type { LiveSteerClaim, LiveSteering, UserMessage } from "@oh-my-pi/pi-ai";
import { logger } from "@oh-my-pi/pi-utils";
import type { AgentMessage } from "./types";

/** Steering-queue access for one provider call, supplied by the agent loop. */
export interface LiveSteeringQueue {
	/** Resolves once steering is queued or `signal` aborts; never consumes. */
	wait(signal: AbortSignal): Promise<void>;
	/** Dequeues the next steering batch. */
	take(signal: AbortSignal): Promise<AgentMessage[]>;
	/**
	 * Provider view of `messages` appended to the in-flight call's context, or
	 * `undefined` when that view is not purely user messages.
	 */
	toProvider(messages: AgentMessage[], signal: AbortSignal): Promise<UserMessage[] | undefined>;
	/**
	 * @internal Called as a claim is about to hand `messages` to the provider for the in-flight response. False when a
	 * withdrawal took them back: the claim hands nothing over. Otherwise they are written from here, until the provider
	 * declines them. Only the agent loop implements it.
	 */
	write?(messages: AgentMessage[]): boolean;
	/**
	 * @internal Told of steering the provider declined for the in-flight response: it did not reach the model. Only the
	 * agent loop implements it.
	 */
	declined?(messages: AgentMessage[]): void;
	/**
	 * @internal Told of steering the provider delivered into the in-flight response, as it accepts it. Only the agent
	 * loop implements it.
	 */
	accepted?(messages: AgentMessage[]): void;
}

/** One provider call's {@link LiveSteering} source. */
export class LiveSteeringChannel implements LiveSteering {
	/** Steering the provider delivered into the in-flight response, in queue order. */
	readonly accepted: AgentMessage[] = [];
	/** Steering taken from the queue but not delivered; always queued after {@link accepted}. */
	readonly deferred: AgentMessage[] = [];
	readonly #queue: LiveSteeringQueue;

	constructor(queue: LiveSteeringQueue) {
		this.#queue = queue;
	}

	wait(signal: AbortSignal): Promise<void> {
		// Once input is deferred, later input must follow it at the boundary;
		// delivering it live would reorder the user's messages.
		if (this.deferred.length === 0) return this.#queue.wait(signal);
		if (signal.aborted) return Promise.resolve();
		const { promise, resolve } = Promise.withResolvers<void>();
		signal.addEventListener("abort", () => resolve(), { once: true });
		return promise;
	}

	async claim(signal: AbortSignal): Promise<LiveSteerClaim | undefined> {
		if (this.deferred.length > 0 || signal.aborted) return undefined;
		let messages: AgentMessage[];
		try {
			messages = await this.#queue.take(signal);
		} catch (error) {
			// The queue restores what it could not hand over.
			logger.debug("Live steering dequeue failed", {
				error,
			});
			return undefined;
		}
		if (messages.length === 0) return undefined;
		let providerMessages: UserMessage[] | undefined;
		try {
			providerMessages = await this.#queue.toProvider(messages, signal);
		} catch (error) {
			logger.debug("Live steering conversion failed", {
				error,
			});
		}
		if (!providerMessages) {
			this.deferred.push(...messages);
			return undefined;
		}
		if (this.#queue.write?.(messages) === false) return undefined;
		let settled = false;
		return {
			messages: providerMessages,
			accept: () => {
				if (settled) return;
				settled = true;
				this.accepted.push(...messages);
				this.#queue.accepted?.(messages);
			},
			reject: () => {
				if (settled) return;
				settled = true;
				this.deferred.push(...messages);
				this.#queue.declined?.(messages);
			},
		};
	}
}
