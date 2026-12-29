/**
 * Mistral Vibe CLI provider: one stateful ACP conversation spans multiple omp
 * stream calls. An MCP request parks at each tool boundary until the next
 * stream call supplies its result. Inference always runs through the official
 * `vibe-acp` binary with the user's local Vibe sign-in.
 */
import type { StandardEffort } from "@oh-my-pi/pi-catalog/effort";
import * as AIError from "../error";
import type { Context, Model, ProviderSessionState, StreamFunction, StreamOptions } from "../types";
import { AssistantMessageEventStream } from "../utils/event-stream";
import { parseVibeCliApiKey, vibeCliCredentialVersion } from "./vibe-cli/auth";
import { VibeHost } from "./vibe-cli/host";
import { StepWriter } from "./vibe-cli/step-writer";

/** Per-request settings supported by the ACP transport. */
export interface VibeCliOptions extends StreamOptions {
	/** Selected model's Vibe `thinking` value. */
	reasoning?: StandardEffort;
}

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

/** One host per session: a credential change moves its conversation along instead of reseeding it. */
function sessionKey(sessionId: string): string {
	return `vibe-acp:${sessionId}`;
}

/** Fingerprints of messages already held by this session's active Vibe conversation. */
export function vibeCliReplayedDigests(
	model: Model | undefined,
	sessions: ReadonlyMap<string, ProviderSessionState>,
	sessionId: string,
): ReadonlySet<string> | undefined {
	if (model?.api !== "vibe-acp") return undefined;
	const state = sessions.get(sessionKey(sessionId));
	return state instanceof VibeHost ? state.replayedDigests() : undefined;
}

/** Streams one assistant step while retaining Vibe's unfinished turn across tool results. */
export const streamVibeCli: StreamFunction<"vibe-acp"> = (
	model: Model<"vibe-acp">,
	context: Context,
	options: VibeCliOptions,
): AssistantMessageEventStream => {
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
};

async function runStep(
	model: Model<"vibe-acp">,
	context: Context,
	options: VibeCliOptions,
	writer: StepWriter,
): Promise<void> {
	options.signal?.throwIfAborted();
	if (!options.apiKey) throw new Error("Vibe CLI requires sign-in. Run /login vibe-cli.");
	parseVibeCliApiKey(options.apiKey);
	const stepOptions = {
		cwd: options.cwd,
		reasoning: options.reasoning,
		signal: options.signal,
		credentialVersion: vibeCliCredentialVersion(options.apiKey),
	};
	if (options.oneOff) {
		const host = new VibeHost();
		try {
			await host.step(model, context, stepOptions, writer);
		} finally {
			await host.dispose();
		}
		return;
	}
	const sessions = options.providerSessionState;
	const sessionId = options.sessionId ?? "default";
	const key = sessionKey(sessionId);
	if (sessions) {
		const existing = sessions.get(key);
		const host =
			existing instanceof VibeHost
				? existing
				: new VibeHost({}, { id: sessionId, key, states: sessions, ownerId: options.sessionId });
		if (host !== existing) sessions.set(key, host);
		await host.step(model, context, stepOptions, writer);
		return;
	}

	// SDK callers may omit a session-state map. A stable session id owns the
	// host; otherwise the native conversation recorded on the last assistant
	// step identifies the parked turn. This never requires a caller-visible key.
	const latest = context.messages.findLast(message => message.role === "assistant");
	const payload = latest?.role === "assistant" ? latest.providerPayload : undefined;
	let implicitKey = options.sessionId ? key : undefined;
	if (!implicitKey && payload?.type === "vibeCli") {
		for (const [candidate, entry] of implicitSessions) {
			if (entry.host.conversationId === payload.conversationId) {
				implicitKey = candidate;
				break;
			}
		}
	}
	implicitKey ??= `request:${crypto.randomUUID()}`;
	const retained = implicitSessions.get(implicitKey);
	const host = retained?.host ?? new VibeHost();
	const entry = retained ?? { host };
	// The host rejects an overlapping step; it must not touch the running request's idle deadline.
	if (host.hasActiveStep) {
		await host.step(model, context, stepOptions, writer);
		return;
	}
	clearTimeout(retained?.idle);
	delete retained?.idleSince;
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

/**
 * Close and forget an implicit host once its idle deadline passes. A parked
 * tool renews that deadline until MAX_PENDING_MS, then the host is closed
 * even if the tool is still unanswered. A stale timer does not retire a
 * replacement session.
 */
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
