import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import type {
	AgentOperationOwner,
	AgentToolCall,
	SpeculativeAuthorization,
	SpeculativeLaunchContext,
	SpeculativeToolExecutionConfig,
	ToolSpeculationStreamSession,
} from "./types";

const kSpeculationCoordinator = Symbol("speculation.coordinator");

/** A finalized message carrying the coordinator that owns its stream sessions until dispatch takes it. */
interface MessageWithCoordinator extends AssistantMessage {
	[kSpeculationCoordinator]?: SpeculativeOperationCoordinator;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && Object.getPrototypeOf(value) === Object.prototype;
}

/** Deterministic JSON encoding (sorted keys) for comparing planned and final arguments. */
export function canonicalJson(value: unknown, ancestors = new Set<object>()): string {
	if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
	if (typeof value === "number") {
		if (!Number.isFinite(value)) throw new Error("Non-finite numbers are not JSON values");
		return JSON.stringify(value);
	}
	if (Array.isArray(value)) {
		if (ancestors.has(value)) throw new Error("Circular values are not JSON values");
		ancestors.add(value);
		try {
			const entries: string[] = [];
			for (let index = 0; index < value.length; index++) {
				if (!(index in value)) throw new Error("Sparse arrays are not JSON values");
				entries.push(canonicalJson(value[index], ancestors));
			}
			return `[${entries.join(",")}]`;
		} finally {
			ancestors.delete(value);
		}
	}
	if (!isPlainRecord(value)) throw new Error("Non-JSON value");
	if (ancestors.has(value)) throw new Error("Circular values are not JSON values");
	ancestors.add(value);
	try {
		return `{${Object.keys(value)
			.sort()
			.map(key => `${JSON.stringify(key)}:${canonicalJson(value[key], ancestors)}`)
			.join(",")}}`;
	} finally {
		ancestors.delete(value);
	}
}

class TrackedStreamSession implements ToolSpeculationStreamSession {
	#closed = false;
	#finalized = false;

	constructor(
		readonly inner: ToolSpeculationStreamSession,
		readonly owner?: AgentOperationOwner,
	) {}

	#ownerAllows(): boolean {
		return this.owner?.canStart() !== false;
	}

	update(toolCall: AgentToolCall, partialJson?: string): void | Promise<void> {
		if (!this.#closed && this.#ownerAllows()) return this.inner.update(toolCall, partialJson);
	}

	async finalize(context: Parameters<ToolSpeculationStreamSession["finalize"]>[0]): Promise<void> {
		if (this.#closed || this.#finalized || !this.#ownerAllows()) return;
		await this.inner.finalize(context);
		this.#finalized = true;
	}

	async commit(): Promise<void> {
		if (this.#closed) return;
		if (!this.#ownerAllows()) {
			await this.discard("request ended before speculative commit");
			return;
		}
		this.#closed = true;
		await this.inner.commit();
	}

	async discard(reason: string): Promise<void> {
		if (this.#closed) return;
		this.#closed = true;
		await this.inner.discard(reason);
	}

	matchesFinalArgs(args: Readonly<Record<string, unknown>>): boolean {
		return this.inner.matchesFinalArgs?.(args) ?? true;
	}
}

/**
 * One streamed assistant response's tool-owned stream sessions: opened while
 * calls stream, reconciled against the finalized calls, then handed to
 * dispatch (or discarded) once the message settles.
 */
export class SpeculativeOperationCoordinator {
	#streamSessions = new Map<string, TrackedStreamSession>();
	#closed = false;

	constructor(
		readonly config: SpeculativeToolExecutionConfig,
		/** @internal */
		readonly owner?: AgentOperationOwner,
	) {}

	#canStart(): boolean {
		return !this.#closed && this.owner?.canStart() !== false;
	}

	/** Track `session` for `toolCallId`; false when closed or the ID already has one. */
	registerStreamSession(toolCallId: string, session: ToolSpeculationStreamSession): boolean {
		if (!this.#canStart() || this.#streamSessions.has(toolCallId)) return false;
		this.#streamSessions.set(toolCallId, new TrackedStreamSession(session, this.owner));
		return true;
	}

	/** The tracked session for `toolCallId`, if any. */
	streamSession(toolCallId: string): ToolSpeculationStreamSession | undefined {
		return this.#streamSessions.get(toolCallId);
	}

	/** Remove and return the session for `toolCallId`; the caller owns its commit or discard. */
	takeStreamSession(toolCallId: string): ToolSpeculationStreamSession | undefined {
		const session = this.#streamSessions.get(toolCallId);
		if (session) this.#streamSessions.delete(toolCallId);
		return session;
	}

	/** Untrack and discard the session for `toolCallId`, swallowing cleanup failures. */
	async discardStreamSession(toolCallId: string, reason: string): Promise<void> {
		const session = this.#streamSessions.get(toolCallId);
		if (!session) return;
		this.#streamSessions.delete(toolCallId);
		try {
			await session.discard(reason);
		} catch {
			// Stream-session cleanup cannot alter ordinary dispatch.
		}
	}

	/** Bind this coordinator to `message` for dispatch when it still tracks sessions. */
	attach(message: AssistantMessage): void {
		if (!this.#canStart() || this.#streamSessions.size === 0) return;
		// Non-enumerable: message snapshots spread the message and must not carry the coordinator.
		Object.defineProperty(message, kSpeculationCoordinator, { value: this, configurable: true, writable: true });
	}

	/** Detach and return the coordinator bound to `message`. */
	static take(message: AssistantMessage): SpeculativeOperationCoordinator | undefined {
		const tagged = message as MessageWithCoordinator;
		const coordinator = tagged[kSpeculationCoordinator];
		if (coordinator) delete tagged[kSpeculationCoordinator];
		return coordinator;
	}

	/** Close the coordinator bound to `message`, discarding its sessions. */
	static discardForMessage(message: AssistantMessage, reason: string): void {
		const coordinator = SpeculativeOperationCoordinator.take(message);
		void coordinator?.close(reason);
	}

	/** Stop accepting sessions and discard every tracked one. */
	async close(reason: string): Promise<void> {
		if (this.#closed) return;
		this.#closed = true;
		await Promise.all(
			[...this.#streamSessions.values()].map(async session => {
				try {
					await session.discard(reason);
				} catch {
					// Stream-session cleanup cannot alter ordinary dispatch.
				}
			}),
		);
		this.#streamSessions.clear();
	}

	/**
	 * Discard sessions whose finalized call disappeared or whose final
	 * (hook-revised, transformed) arguments no longer match the streamed plan.
	 */
	async reconcileFinalCalls(calls: ReadonlyMap<string, AgentToolCall>): Promise<void> {
		// oxlint-disable-next-line unicorn/no-useless-spread -- discardStreamSession mutates the map during iteration
		for (const toolCallId of [...this.#streamSessions.keys()]) {
			if (!this.#canStart()) {
				await this.close("request ended before speculative reconciliation");
				return;
			}
			const finalCall = calls.get(toolCallId);
			if (!finalCall) {
				await this.discardStreamSession(toolCallId, "final outer tool call changed");
				continue;
			}
			// A hook or argument transform may replace arguments while keeping the
			// ID: the session planned from the original code, so releasing its
			// deferred work would execute a stale plan.
			const session = this.#streamSessions.get(toolCallId);
			const args = finalCall.arguments;
			if (session && args !== undefined && !session.matchesFinalArgs(args as Record<string, unknown>)) {
				await this.discardStreamSession(toolCallId, "final outer tool call arguments changed");
			}
		}
	}

	/** Host-gated permission for a stream session to start effectful work; denies without a host. */
	async authorizeLaunch(context: SpeculativeLaunchContext): Promise<SpeculativeAuthorization> {
		if (!this.#canStart()) return { allowed: false, reason: "speculation request is no longer active" };
		const host = this.config.host;
		if (!host) return { allowed: false, reason: "host does not authorize speculative launches" };
		try {
			const authorization = await host.authorizeLaunch(context);
			return this.#canStart()
				? authorization
				: { allowed: false, reason: "speculation request ended during authorization" };
		} catch {
			return { allowed: false, reason: "host launch authorization failed" };
		}
	}
}
