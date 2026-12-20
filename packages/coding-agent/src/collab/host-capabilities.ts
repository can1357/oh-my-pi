/**
 * Optional guest capabilities of a collab host (see `CollabCapability` in the wire grammar). A guest asks for
 * them in `hello.capabilities`; the host grants what this guest may use and names the grant in
 * `welcome.capabilities`, so guests and hosts that predate a capability never see its frames.
 *
 * - `control`: read-only `control` requests list the models, thinking levels and commands, through the same
 *   session methods RPC mode's commands call. Needs the write token.
 */
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import type { AgentSession } from "../session/agent-session";
import { buildAvailableSlashCommands } from "../slash-commands/available-commands";
import type { SlashCommandHostFeature } from "../slash-commands/types";
import { MAX_REPLICATED_PAYLOAD_BYTES, replicationByteLength } from "./replication-shrink";
import {
	type CollabCapability,
	type CollabControlOp,
	type CollabControlResult,
	type CollabFrame,
	type CollabModelInfo,
} from "./protocol";

const CAPABILITIES: Record<CollabCapability, true> = {
	control: true,
};

/** A collab room is hosted by the TUI, which runs every feature a builtin can need. */
const TUI_HOST_FEATURES: Record<SlashCommandHostFeature, boolean> = { plan: true, loop: true, goal: true };

function isCapability(value: unknown): value is CollabCapability {
	return typeof value === "string" && Object.hasOwn(CAPABILITIES, value);
}

/** The guest record the host keeps per relay peer. */
export interface CapabilityPeer {
	readonly canWrite: boolean;
	readonly capabilities: ReadonlySet<CollabCapability>;
}

/** What capability handlers need from their {@link CollabHost}. */
export interface CapabilityHost {
	/** Only the session is read, so a room hosted from any frontend can supply it. */
	readonly ctx: { readonly session: AgentSession };
	peer(peerId: number): CapabilityPeer | undefined;
	send(frame: CollabFrame, toPeer: number): void;
}

/** The capabilities a guest asked for in `hello` that this host grants it. */
export function grantCapabilities(requested: unknown, canWrite: boolean): ReadonlySet<CollabCapability> {
	const granted = new Set<CollabCapability>();
	if (!Array.isArray(requested)) return granted;
	for (const cap of requested) {
		if (!isCapability(cap)) continue;
		if (cap === "control" && !canWrite) continue;
		granted.add(cap);
	}
	return granted;
}

function modelInfo(model: Model): CollabModelInfo {
	return {
		provider: model.provider,
		id: model.id,
		name: model.name,
		reasoning: model.reasoning,
		contextWindow: model.contextWindow ?? undefined,
	};
}

/** Thrown for an op kind this host does not serve, so a client can feature-detect against older hosts. */
function unknownControlOp(kind: unknown): Error {
	return new Error(`unknown control op: ${JSON.stringify(kind)}`);
}

function listThinkingLevels(session: AgentSession): Extract<CollabControlResult, { kind: "list-thinking-levels" }> {
	// The selectors omp's own `/effort` picker offers and marks (`showThinkingSelector`): `auto` among them,
	// those above the session's effort ceiling left out, the configured one current (`auto` while it is on).
	const configured = session.configuredThinkingLevel();
	return {
		kind: "list-thinking-levels",
		levels: session.getAvailableEffortSelectors(),
		...(configured ? { current: configured === ThinkingLevel.Inherit ? ThinkingLevel.Off : configured } : {}),
	};
}

export class CollabHostCapabilities {
	readonly #host: CapabilityHost;
	/** The registry refresh every pending `list-models` request waits on, so concurrent requests share one await. */
	#modelRefresh: Promise<void> | undefined;

	constructor(host: CapabilityHost) {
		this.#host = host;
	}

	/** A control request: answered with `control-reply` once the session method settled. */
	control(frame: Extract<CollabFrame, { t: "control" }>, fromPeer: number): void {
		const { reqId, op } = frame;
		if (typeof reqId !== "number") return;
		const peer = this.#host.peer(fromPeer);
		// A delayed op must not reach a replacement guest after its peer left or a recreated room reused the id.
		const current = () => this.#host.peer(fromPeer) === peer;
		const reply = (result: { ok: true; result: CollabControlResult } | { ok: false; error: string }) => {
			if (!current()) return;
			let frame: CollabFrame = { t: "control-reply", reqId, ...result };
			if (result.ok) {
				// An inventory can carry uncapped extension text. One frame over the relay's limit would drop the
				// host's uplink for every guest, so the requester gets a small correlated refusal instead.
				const bytes = replicationByteLength(frame);
				if (bytes === null || bytes > MAX_REPLICATED_PAYLOAD_BYTES) {
					frame = {
						t: "control-reply",
						reqId,
						ok: false,
						error: `control result is too large to send (limit ${MAX_REPLICATED_PAYLOAD_BYTES} bytes)`,
					};
				}
			}
			this.#host.send(frame, fromPeer);
		};
		if (!peer?.canWrite) return reply({ ok: false, error: "control is disabled on a read-only link" });
		if (!peer.capabilities.has("control"))
			return reply({ ok: false, error: "control was not granted to this guest" });
		if (typeof op !== "object" || op === null) return reply({ ok: false, error: "control op must be an object" });
		void this.#run(op, current).then(
			result => {
				if (result) reply({ ok: true, result });
			},
			(error: unknown) => reply({ ok: false, error: error instanceof Error ? error.message : String(error) }),
		);
	}

	/** Run one op; resolves `undefined` when the requester left while it waited, so no inventory is built for it. */
	async #run(op: CollabControlOp, current: () => boolean): Promise<CollabControlResult | undefined> {
		const session = this.#host.ctx.session;
		// Wire input is untrusted: the declared union does not hold for a later guest's op.
		const kind: unknown = op.kind;
		switch (op.kind) {
			case "list-models": {
				await this.#awaitModelRefresh(session);
				if (!current()) return undefined;
				const model = session.model;
				return {
					kind: "list-models",
					models: session.getAvailableModels().map(modelInfo),
					...(model ? { current: { provider: model.provider, id: model.id } } : {}),
				};
			}
			case "list-thinking-levels":
				return listThinkingLevels(session);
			case "list-commands":
				return {
					kind: "list-commands",
					commands: await buildAvailableSlashCommands(session, TUI_HOST_FEATURES, { readOnly: true }),
				};
			default:
				throw unknownControlOp(kind);
		}
	}

	/** Discovery may still be running at startup; requests arriving meanwhile share one continuation on it. */
	#awaitModelRefresh(session: AgentSession): Promise<void> {
		this.#modelRefresh ??= session.modelRegistry.awaitBackgroundRefresh().finally(() => {
			this.#modelRefresh = undefined;
		});
		return this.#modelRefresh;
	}
}
