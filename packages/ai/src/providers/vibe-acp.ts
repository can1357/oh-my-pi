/**
 * Mistral Vibe ACP provider: one stateful official `vibe-acp` conversation spans
 * multiple omp stream calls. An MCP request parks at each tool boundary until the
 * next stream call supplies its result. Vibe resolves its own credentials from the
 * environment it inherits; this provider never reads, sends or validates a key.
 */
import { isRecord } from "@oh-my-pi/pi-utils";
import * as AIError from "../error";
import type { Context, Model, SimpleStreamOptions } from "../types";
import { AssistantMessageEventStream } from "../utils/event-stream";
import { StepWriter } from "./antigravity-cli/step-writer";
import { VibeHost } from "./vibe-acp/host";

/** API id of the Mistral Vibe ACP transport. */
export const VIBE_ACP_API = "mistral-vibe-acp";

/** StreamSimple-compatible settings for the official client process transport. */
export type VibeAcpOptions = SimpleStreamOptions;

interface RetainedHost {
	host: VibeHost;
	idle?: NodeJS.Timeout;
	/** When the host first started waiting with an unresolved turn; bounded by MAX_PENDING_MS. */
	idleSince?: number;
}

const implicitSessions = new Map<string, RetainedHost>();
const IDLE_MS = 5 * 60_000;
// Abandoned tool boundaries otherwise reschedule retirement forever.
const MAX_PENDING_MS = 30 * 60_000;

/** Streams one assistant step while retaining Vibe's unfinished turn across tool results. */
export function streamVibeAcp(
	model: Model,
	context: Context,
	options: VibeAcpOptions = {},
): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	const writer = new StepWriter(model, stream);
	void runStep(model, context, options, writer).catch(async error => {
		writer.fail(
			await AIError.finalize(error, {
				api: model.api,
				provider: model.provider,
				model: model.id,
				signal: options.signal,
			}),
		);
	});
	return stream;
}

async function runStep(model: Model, context: Context, options: VibeAcpOptions, writer: StepWriter): Promise<void> {
	options.signal?.throwIfAborted();
	const stepOptions = { cwd: options.cwd, reasoning: options.reasoning, signal: options.signal };
	const key = `${VIBE_ACP_API}:${options.sessionId ?? "default"}`;
	const sessions = options.providerSessionState;
	if (sessions) {
		const existing = sessions.get(key);
		const host = existing instanceof VibeHost ? existing : new VibeHost();
		if (host !== existing) sessions.set(key, host);
		await host.step(model, context, stepOptions, writer);
		return;
	}

	// SDK callers may omit a session-state map. A stable session id owns the host;
	// otherwise the Vibe session recorded on the last assistant step identifies the parked turn.
	const latest = context.messages.findLast(message => message.role === "assistant");
	const payload: unknown = latest?.role === "assistant" ? latest.providerPayload : undefined;
	let implicitKey = options.sessionId ? key : undefined;
	if (!implicitKey && isVibePayload(payload)) {
		for (const [candidate, entry] of implicitSessions) {
			if (entry.host.conversationId === payload.conversationId) {
				implicitKey = candidate;
				break;
			}
		}
	}
	implicitKey ??= `${VIBE_ACP_API}:request:${crypto.randomUUID()}`;
	const retained = implicitSessions.get(implicitKey);
	clearTimeout(retained?.idle);
	delete retained?.idleSince;
	const host = retained?.host ?? new VibeHost();
	const entry = retained ?? { host };
	// Register before publishing any terminal event: callers can immediately
	// start the next stream when toolUse resolves, before our finally runs.
	implicitSessions.set(implicitKey, entry);
	try {
		await host.step(model, context, stepOptions, writer);
	} finally {
		if (host.hasPendingTurn || options.sessionId) {
			retireWhenIdle(implicitKey, entry);
		} else {
			implicitSessions.delete(implicitKey);
			await host.dispose();
		}
	}
}

function isVibePayload(payload: unknown): payload is { type: "vibeAcp"; conversationId: string } {
	return isRecord(payload) && payload.type === "vibeAcp" && typeof payload.conversationId === "string";
}

function retireWhenIdle(key: string, entry: RetainedHost): void {
	const idleSince = (entry.idleSince ??= Date.now());
	entry.idle = setTimeout(() => {
		if (implicitSessions.get(key) !== entry) return;
		if (entry.host.hasPendingTurn && Date.now() - idleSince < MAX_PENDING_MS) {
			retireWhenIdle(key, entry);
			return;
		}
		entry.host.close();
		implicitSessions.delete(key);
	}, IDLE_MS);
	entry.idle.unref();
}
