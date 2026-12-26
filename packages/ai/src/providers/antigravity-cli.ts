/**
 * Antigravity CLI provider: one stateful ACP conversation spans multiple omp
 * stream calls. An MCP request parks at each tool boundary until the next
 * stream call supplies its result. Authentication is staged into an isolated
 * agy credential directory; inference always runs through the official CLI.
 */
import * as path from "node:path";
import type { Effort, StandardEffort } from "@oh-my-pi/pi-catalog/effort";
import { clampThinkingLevelForModel } from "@oh-my-pi/pi-catalog/model-thinking";
import { logger } from "@oh-my-pi/pi-utils";
import * as AIError from "../error";
import { standardEffort } from "../stream";
import type { Context, Message, Model, ProviderSessionState, StreamFunction, StreamOptions } from "../types";
import { AssistantMessageEventStream } from "../utils/event-stream";
import { agyGeminiDir } from "./antigravity-cli/binary";
import { sweepConversations } from "./antigravity-cli/conversation-store";
import { agyCredentialKey, agyCredentialVersion, stageAgyCredentials } from "./antigravity-cli/credentials";
import {
	AgyHost,
	type AgyReplayFitContext,
	type AgyReplayFitOptions,
	unattachedReplayFits,
} from "./antigravity-cli/host";
import { StepWriter } from "./antigravity-cli/step-writer";

/** Per-request settings supported by the ACP transport. */
export interface AntigravityCliOptions extends StreamOptions {
	/** Selected model's native `thought_level`. */
	reasoning?: StandardEffort;
}

interface RetainedHost {
	host: AgyHost;
	idle?: NodeJS.Timeout;
	/** When the host first started waiting with an unresolved turn; bounded by MAX_PENDING_MS. */
	idleSince?: number;
}

const implicitSessions = new Map<string, RetainedHost>();
const IDLE_MS = 5 * 60_000;
// Abandoned tool boundaries otherwise reschedule retirement forever.
const MAX_PENDING_MS = 30 * 60_000;

/** One host per session: an account rotation moves its conversation along instead of reseeding it. */
function sessionKey(sessionId: string): string {
	return `antigravity-acp:${sessionId}`;
}

/** Fingerprints of messages already held by this session's active Antigravity conversation. */
export function antigravityCliReplayedDigests(
	model: Model | undefined,
	sessions: ReadonlyMap<string, ProviderSessionState>,
	sessionId: string,
): ReadonlySet<string> | undefined {
	if (model?.api !== "antigravity-acp") return undefined;
	const state = sessions.get(sessionKey(sessionId));
	return state instanceof AgyHost ? state.replayedDigests() : undefined;
}

/** Optional request inputs used when judging whether a live or persisted Antigravity CLI conversation can be reused. */
export interface AntigravityCliReplayFitOptions {
	cwd?: string;
	reasoning?: Effort;
	disableReasoning?: boolean;
	forceReasoningOff?: boolean;
	geminiDir?: string;
}

function isMessageList(input: AgyReplayFitContext | readonly Message[]): input is readonly Message[] {
	return Array.isArray(input);
}

function findImplicitHost(messages: readonly Message[], sessionId: string | undefined): AgyHost | undefined {
	if (sessionId) {
		const bySession = implicitSessions.get(sessionKey(sessionId));
		if (bySession) return bySession.host;
	}
	const latest = messages.findLast(message => message.role === "assistant");
	const payload = latest?.role === "assistant" ? latest.providerPayload : undefined;
	if (payload?.type !== "antigravityCli") return undefined;
	for (const entry of implicitSessions.values()) {
		if (entry.host.conversationId === payload.conversationId) return entry.host;
	}
	return undefined;
}

/**
 * Whether `input` can run on `model` without exceeding Antigravity CLI's
 * replay text limit, accounting for this session's live conversation ledger
 * and usable on-disk conversation checkpoints.
 */
export function antigravityCliReplayFits(
	model: Model | undefined,
	input: AgyReplayFitContext | readonly Message[],
	sessions?: ReadonlyMap<string, ProviderSessionState>,
	sessionId = "default",
	options?: AntigravityCliReplayFitOptions,
): boolean {
	if (model?.api !== "antigravity-acp") return true;
	const context: AgyReplayFitContext = isMessageList(input) ? { messages: input } : input;
	const clampedEffort =
		options?.reasoning && !options.disableReasoning && !options.forceReasoningOff && model.reasoning
			? clampThinkingLevelForModel(model, options.reasoning)
			: undefined;
	const fitOptions: AgyReplayFitOptions = {
		cwd: options?.cwd,
		geminiDir: options?.geminiDir,
		reasoning: clampedEffort ? standardEffort(clampedEffort) : undefined,
	};
	const state = sessions ? sessions.get(sessionKey(sessionId)) : findImplicitHost(context.messages, sessionId);
	if (state instanceof AgyHost) return state.replayFits(model, context, fitOptions);
	return unattachedReplayFits(model, context, fitOptions);
}

/** Streams one assistant step while retaining agy's unfinished turn across tool results. */
export const streamAntigravityCli: StreamFunction<"antigravity-acp"> = (
	model: Model<"antigravity-acp">,
	context: Context,
	options: AntigravityCliOptions,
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
	model: Model<"antigravity-acp">,
	context: Context,
	options: AntigravityCliOptions,
	writer: StepWriter,
): Promise<void> {
	options.signal?.throwIfAborted();
	if (!options.apiKey) throw new Error("Antigravity CLI requires sign-in. Run /login antigravity-cli.");
	const root = agyGeminiDir();
	sweepConversations(root).catch(error =>
		logger.debug("Antigravity CLI conversation sweep failed", { error: String(error) }),
	);
	const directory = path.join(root, agyCredentialKey(options.apiKey));
	await stageAgyCredentials(options.apiKey, directory);
	const stepOptions = {
		geminiDir: directory,
		cwd: options.cwd,
		reasoning: options.reasoning,
		signal: options.signal,
		credentialVersion: agyCredentialVersion(options.apiKey),
	};
	if (options.oneOff) {
		const host = new AgyHost();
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
			existing instanceof AgyHost
				? existing
				: new AgyHost({}, { id: sessionId, key, states: sessions, ownerId: options.sessionId });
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
	if (!implicitKey && payload?.type === "antigravityCli") {
		for (const [candidate, entry] of implicitSessions) {
			if (entry.host.conversationId === payload.conversationId) {
				implicitKey = candidate;
				break;
			}
		}
	}
	implicitKey ??= `request:${crypto.randomUUID()}`;
	const retained = implicitSessions.get(implicitKey);
	const host = retained?.host ?? new AgyHost();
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
 * even if the tool is still unanswered. Closing settles the held call and
 * stops the process without deleting on-disk history. A stale timer does not
 * retire a replacement session.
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
