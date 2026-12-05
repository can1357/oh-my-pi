import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { logger } from "@oh-my-pi/pi-utils";
import type { CoordinationDetails } from "../tools/details/wait";
import type { Settings } from "../config/settings";
import { IrcBus, type IrcBusApi } from "./bus";
import type { IrcDeliveryReceipt } from "./irc-types";
import type { AgentRegistryApi } from "../registry/agent-registry";
import type { ToolSession } from "../tools/registry";
import { ensurePersistedRoster } from "../registry/persisted-agents";
import { canSpawnAtDepth } from "../task/types";

import { cfgTaskMaxRecursionDepth, cfgTaskPeerMessaging } from "../task/settings";

function coordinationErrorResult(text: string, details: CoordinationDetails): AgentToolResult<CoordinationDetails> {
	return { content: [{ type: "text", text }], details, isError: true };
}

/**
 * How long a send to a parked or killed recipient waits for its revival before answering that the message is
 * queued. A revival can take long (a fresh worker on a loaded host); refusals and ordinary revivals land within it.
 */
const REVIVE_SEND_GRACE_MS = 5_000;

/** Tell `senderId` that its message to the recipient being revived was not delivered after all. */
function reportUndelivered(bus: IrcBusApi, senderId: string, to: string, error: string): void {
	logger.warn("Message to a reviving agent was not delivered", { from: senderId, to, error });
	void bus
		.send({
			from: to,
			to: senderId,
			body: `Your message to ${to} was not delivered: ${error}`,
			wakeRelay: true,
			localOnly: true,
		})
		.catch(() => {});
}

/**
 * Messaging is available to subagents (unless `task.peerMessaging` is off) and to top-level sessions able
 * to spawn peers. `subagent` marks a subagent at depth 0 (a `/tan` clone), which depth alone misses.
 */
export function isIrcEnabled(settings: Settings, taskDepth: number, subagent?: boolean): boolean {
	if (taskDepth > 0 || subagent) return cfgTaskPeerMessaging.get(settings);
	const maxDepth = cfgTaskMaxRecursionDepth.get(settings);
	return canSpawnAtDepth(maxDepth, taskDepth);
}

type SessionIdentity = Pick<ToolSession, "taskDepth" | "tanFork" | "advisor">;

/** Whether a tool session acts as a subagent: nested, a `/tan` clone, or an advisor of the primary. */
export function isSubagentToolSession(session: SessionIdentity): boolean {
	return (session.taskDepth ?? 0) > 0 || session.tanFork === true || session.advisor === true;
}

/** {@link isIrcEnabled} for a tool session, recognizing every kind of subagent it may be. */
export function isSessionIrcEnabled(session: SessionIdentity & Pick<ToolSession, "settings">): boolean {
	return isIrcEnabled(session.settings, session.taskDepth ?? 0, isSubagentToolSession(session));
}

/** Send a direct message or, from a top-level agent only, a broadcast; delivery never waits for a reply. */
export async function executeSend(
	deps: { registry: AgentRegistryApi; senderId: string; sessionFileHint?: string | null },
	params: { to: string; message: string; progress?: boolean; remote?: boolean },
): Promise<AgentToolResult<CoordinationDetails>> {
	const { registry, senderId, sessionFileHint } = deps;
	const to = params.to.trim();
	const message = params.message;
	if (!to) return coordinationErrorResult("A recipient is required.", { op: "send", from: senderId });
	if (!message.trim())
		return coordinationErrorResult("A non-empty message is required.", { op: "send", from: senderId });
	if (to === senderId)
		return coordinationErrorResult("Cannot send a message to yourself.", { op: "send", from: senderId, to });
	const isBroadcast = to === "all";
	// A subagent's broadcast wakes every live peer for news that is almost never
	// theirs; it messages the one agent that can answer instead.
	if (isBroadcast && registry.get(senderId)?.kind !== "main")
		return coordinationErrorResult(
			"Only the main agent can broadcast. Message the one agent that can answer via `agent://<id>`.",
			{ op: "send", from: senderId, to },
		);
	// Restore parked recipients only when needed; never delay delivery to a live peer.
	if (!isBroadcast && sessionFileHint && !params.remote) {
		const recipient = registry.get(to);
		if (!recipient || recipient.status === "parked") await ensurePersistedRoster(registry, sessionFileHint);
	}

	const targets = isBroadcast ? registry.listVisibleTo(senderId).map(ref => ref.id) : [to];
	const bus = IrcBus.global();
	const status = isBroadcast || params.remote ? undefined : registry.get(to)?.status;
	const sends = targets.map(target =>
		bus.send({
			from: senderId,
			to: target,
			body: message,
			localOnly: !params.remote,
			...(isBroadcast ? { broadcast: true } : {}),
			...(params.progress ? { progress: true } : {}),
		}),
	);
	let receipts: IrcDeliveryReceipt[];
	if (status === "parked" || status === "aborted") {
		// The recipient is revived before delivery. Past the grace window the caller gets on with its work and the
		// send goes on; a delivery that fails after all comes back to the caller as a message.
		const sending = sends[0]!;
		const grace = Promise.withResolvers<undefined>();
		const timer = setTimeout(() => grace.resolve(undefined), REVIVE_SEND_GRACE_MS);
		const receipt = await Promise.race([sending, grace.promise]).finally(() => clearTimeout(timer));
		if (!receipt) {
			void sending.then(
				late => {
					if (late.outcome === "failed")
						reportUndelivered(bus, senderId, to, late.error ?? "it could not be revived");
				},
				error => reportUndelivered(bus, senderId, to, error instanceof Error ? error.message : String(error)),
			);
			return {
				content: [
					{
						type: "text",
						text: `Queued for ${to} (was parked; reviving). If it cannot be delivered, a message from ${to} tells you.`,
					},
				],
				details: { op: "send", from: senderId, to },
			};
		}
		receipts = [receipt];
	} else {
		receipts = await Promise.all(sends);
	}
	const delivered = receipts.filter(receipt => receipt.outcome !== "failed");
	let text: string;
	if (isBroadcast) {
		text =
			targets.length === 0
				? "No live peers to broadcast to."
				: `Broadcast delivered to ${delivered.length} of ${targets.length} peer(s).`;
		if (receipts.length) {
			text += `\n${receipts
				.map(receipt =>
					receipt.outcome === "failed"
						? `- ${receipt.to}: failed — ${receipt.error ?? "not running"}`
						: `- ${receipt.to}: ${receipt.outcome}`,
				)
				.join("\n")}`;
		}
	} else {
		const receipt = receipts[0]!;
		const recipient = registry.get(to);
		const unavailable = !recipient || recipient.status === "aborted" || !recipient.session;
		text =
			receipt.outcome === "failed"
				? `Failed: ${to} ${unavailable ? "is not running" : "could not receive the message"}. ${receipt.error ?? ""}`.trimEnd()
				: receipt.outcome === "revived"
					? `Queued for ${to} (was parked; revived).`
					: `Delivered to ${to}.`;
	}
	return {
		content: [{ type: "text", text }],
		details: { op: "send", from: senderId, to, receipts },
		isError: delivered.length === 0 && targets.length > 0,
	};
}
