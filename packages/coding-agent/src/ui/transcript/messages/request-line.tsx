/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The connection line: what a reply's provider request is doing while the
 * reply shows no progress, and the note a settled reply keeps when its
 * request was abnormal.
 *
 * - Live ({@link RequestLine}), at the tail of the pending reply: from a
 *   second after the request went out until the reply shows content, and
 *   again whenever no data arrived for {@link SILENCE_NOTICE_MS}. It names the
 *   request's phase: waiting for a response, a provider retry counting down,
 *   waiting for the first event, receiving frames, or no data (with the last
 *   keepalive ping). Expanded (natively a click; the transcript-wide expand
 *   everywhere) it adds the endpoint, request id, timeline, frame rate,
 *   counters and retries, and natively the actions: Open raw stream, Copy
 *   diagnostics, Abort & retry (F5).
 * - Settled ({@link RequestNote}): a marker when the provider retried, the
 *   stream went silent for {@link SILENCE_RECORD_MS} or more, or the first
 *   token took a minute or more.
 *
 * Terminal look: `omp.assistant.request` in `src/ui/styles/messages/assistant.ts`
 * (rows from `term`); the note is an `omp.marker.request` divider.
 */
import type { AssistantMessage, ProviderRetry } from "@oh-my-pi/pi-ai";
import { type Accessor, computed, effect, type JSXNode, onCleanup, signal, untrack } from "@oh-my-pi/pi-tui";
import { sparkline } from "@oh-my-pi/pi-tui/term/painters/chart";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { formatBytes, formatDuration, formatNumber } from "@oh-my-pi/pi-utils";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import { type RequestTrace, SILENCE_NOTICE_MS, SILENCE_RECORD_MS } from "../../../session/request-trace";
import { MessageDivider } from "./markers";

/** Wait (ms) before a request's line appears, so a prompt answer never flashes it. */
const LINE_DELAY_MS = 1_000;
/** Silence (ms) from which the line warns. */
const SILENCE_WARN_MS = 30_000;
/** First-token wait (ms) a settled reply's note reports. */
const SLOW_FIRST_TOKEN_MS = 60_000;
/** Repaint cadence of a live line (ms). */
const TICK_MS = 1_000;
/** Seconds of frame rate the details chart. */
const RATE_SECONDS = 30;

/** What a live request is doing. */
type RequestPhase =
	| { readonly kind: "restarting" }
	| { readonly kind: "retrying"; readonly retry: ProviderRetry; readonly remainingMs: number }
	| { readonly kind: "sent"; readonly sinceMs: number; readonly attempt: number }
	| { readonly kind: "waiting"; readonly status: number; readonly sinceMs: number }
	| { readonly kind: "receiving" }
	| { readonly kind: "silent"; readonly silenceMs: number; readonly pingAgoMs: number | undefined };

/** One row of the line as both renderers draw it; span styles are single theme colors. */
export type RequestRow = readonly TspSpan[];

/** The terminal facts of a live line: its rows, head first. */
export type RequestTerm = {
	readonly rows: readonly RequestRow[];
};

function requestPhase(trace: RequestTrace, now: number): RequestPhase {
	if (trace.restarting) return { kind: "restarting" };
	const retry = trace.retries.at(-1);
	if (retry && now < retry.at + retry.delayMs) {
		return { kind: "retrying", retry, remainingMs: retry.at + retry.delayMs - now };
	}
	const lastFrame = trace.lastFrameAt;
	if (lastFrame === undefined) {
		const response = trace.response;
		return response
			? { kind: "waiting", status: response.status, sinceMs: now - response.at }
			: { kind: "sent", sinceMs: now - trace.attemptStartedAt, attempt: trace.retries.length + 1 };
	}
	const silenceMs = now - lastFrame;
	if (silenceMs < SILENCE_NOTICE_MS) return { kind: "receiving" };
	const ping = trace.lastPingAt;
	return { kind: "silent", silenceMs, pingAgoMs: ping !== undefined && ping > lastFrame ? now - ping : undefined };
}

/** Whole seconds under a minute (a ticking counter must not flicker tenths), else the compact duration. */
function ticking(ms: number): string {
	return ms < 60_000 ? `${Math.max(0, Math.floor(ms / 1000))}s` : formatDuration(ms);
}

/** `retry 3/10`: the retry's number, out of the retries the provider allows when it bounds them. */
function retryCount(retry: ProviderRetry): string {
	return retry.maxAttempts !== undefined
		? `retry ${retry.attempt}/${retry.maxAttempts - 1}`
		: `retry ${retry.attempt}`;
}

/** What failed: the HTTP status, else the failure text. */
function retryCause(retry: ProviderRetry): string {
	return retry.status !== undefined ? String(retry.status) : (retry.reason ?? "failed");
}

/** The collapsed line: glyph, who, and the phase. */
function headRow(trace: RequestTrace, phase: RequestPhase): RequestRow {
	const symbols = currentTheme().symbols;
	let text: string;
	let tone = "muted";
	switch (phase.kind) {
		case "restarting":
			text = "aborting to retry…";
			tone = "warning";
			break;
		case "retrying":
			text = `${retryCause(phase.retry)} · ${retryCount(phase.retry)} in ${ticking(phase.remainingMs)}`;
			tone = "warning";
			break;
		case "sent":
			text = `${phase.attempt > 1 ? `attempt ${phase.attempt} · ` : ""}waiting for a response ${ticking(phase.sinceMs)}`;
			break;
		case "waiting":
			text = `${phase.status} · waiting for the first event ${ticking(phase.sinceMs)}`;
			break;
		case "receiving":
			text = `receiving · ${formatNumber(trace.frames)} frames`;
			break;
		case "silent":
			text = `no data ${ticking(phase.silenceMs)}${phase.pingAgoMs !== undefined ? ` · ping ${ticking(phase.pingAgoMs)} ago` : ""}`;
			if (phase.silenceMs >= SILENCE_WARN_MS) tone = "warning";
			break;
	}
	return [
		{ t: `${symbols.symbol(tone === "warning" ? "status.warning" : "status.pending")} `, s: tone },
		{ t: `${trace.provider} · ${trace.model} · `, s: "dim" },
		{ t: text, s: tone },
	];
}

/** The expanded rows: endpoint, request id, timeline, frame rate, counters, retries. */
function detailRows(trace: RequestTrace, now: number): RequestRow[] {
	const rows: RequestRow[] = [];
	const response = trace.response;
	const endpoint = [trace.host ?? trace.provider];
	if (response) endpoint.push(response.transport === "websocket" ? "WebSocket" : "HTTP");
	endpoint.push(`attempt ${trace.retries.length + 1}`);
	rows.push([{ t: endpoint.join(" · "), s: "muted" }]);
	if (response?.requestId) rows.push([{ t: `request ${response.requestId}`, s: "muted" }]);
	const timeline = [`sent ${ticking(now - trace.startedAt)} ago`];
	if (response) timeline.push(`headers +${formatDuration(response.at - trace.attemptStartedAt)} (${response.status})`);
	const first = trace.firstFrameAt;
	if (first !== undefined) {
		timeline.push(`first event +${formatDuration(first - (response?.at ?? trace.attemptStartedAt))}`);
	}
	const last = trace.lastFrameAt;
	if (last !== undefined) timeline.push(`last event ${ticking(now - last)} ago`);
	rows.push([{ t: timeline.join(" · "), s: "muted" }]);
	if (trace.frames > 0) {
		rows.push([
			{ t: "events/s ", s: "dim" },
			{ t: sparkline(trace.rate(RATE_SECONDS, now)), s: "accent" },
		]);
	}
	const counts = [
		`${formatNumber(trace.frames)} ${trace.frames === 1 ? "event" : "events"}`,
		formatBytes(trace.chars),
		`${formatNumber(trace.pings)} ${trace.pings === 1 ? "ping" : "pings"}`,
	];
	if (trace.lastEvent) counts.push(`last ${trace.lastEvent}`);
	rows.push([{ t: counts.join(" · "), s: "muted" }]);
	for (const retry of trace.retries) {
		const reason = retry.reason && retry.status !== undefined ? ` ${retry.reason}` : "";
		rows.push([
			{
				t: `${retryCount(retry)} · ${retryCause(retry)}${reason} · waited ${formatDuration(retry.delayMs)}`,
				s: "warning",
			},
		]);
	}
	return rows;
}

/**
 * The live request as plain text for a bug report or provider support: the
 * line's facts plus every retry and the response headers.
 */
export function requestDiagnostics(trace: RequestTrace, now = Date.now()): string {
	const text = (row: RequestRow): string => row.map(span => span.t).join("");
	const lines = [
		`${trace.provider} · ${trace.model}`,
		`sent ${new Date(trace.startedAt).toISOString()}`,
		// The head without its glyph.
		`now: ${text(headRow(trace, requestPhase(trace, now)).slice(1))}`,
		...detailRows(trace, now).map(text),
	];
	for (const retry of trace.retries) {
		lines.push(`retry ${retry.attempt} at ${new Date(retry.at).toISOString()}: ${retry.reason ?? retryCause(retry)}`);
	}
	const headers = trace.response?.headers;
	if (headers) {
		lines.push("response headers:");
		for (const name in headers) lines.push(`  ${name}: ${headers[name]}`);
	}
	return lines.join("\n");
}

/** What a live line shows, undefined while it is hidden. */
interface LineView {
	readonly head: RequestRow;
	readonly details: readonly RequestRow[];
}

/** See the module docs. */
export function RequestLine(props: {
	readonly trace: Accessor<RequestTrace | undefined>;
	/** The reply already shows content (text, thinking or a tool call). */
	readonly content: Accessor<boolean>;
	readonly finalized: Accessor<boolean>;
	readonly expanded: Accessor<boolean>;
	/** Opened by hand: the line stays while it is open. */
	readonly pinned: Accessor<boolean>;
	/** A host handles the line's actions. */
	readonly actions: Accessor<boolean>;
}): JSXNode {
	const tick = signal(0);
	effect(() => {
		const trace = props.trace();
		if (!trace || trace.endedAt !== undefined || props.finalized()) return;
		// The request ends without a reactive change here (its reply settles later): stop ticking with it.
		const bump = (): void => {
			tick.set(untrack(tick) + 1);
			if (trace.endedAt !== undefined) clearInterval(timer);
		};
		const timer = setInterval(bump, TICK_MS);
		timer.unref?.();
		const unsubscribe = trace.subscribe(bump);
		onCleanup(() => {
			unsubscribe();
			clearInterval(timer);
		});
	});
	const view = computed((): LineView | undefined => {
		tick();
		const trace = props.trace();
		if (!trace || trace.endedAt !== undefined || props.finalized()) return undefined;
		const now = Date.now();
		const phase = requestPhase(trace, now);
		const due = now - trace.startedAt >= LINE_DELAY_MS || trace.retries.length > 0;
		const quiet = !props.content() || phase.kind !== "receiving";
		if (!props.pinned() && !(due && quiet)) return undefined;
		return { head: headRow(trace, phase), details: detailRows(trace, now) };
	});
	const shown = computed(() => view() !== undefined);
	return () =>
		shown() && (
			<section
				key="request"
				role="omp.assistant.request"
				head={() => view()?.head ?? []}
				collapsible
				collapsed={() => !props.expanded()}
				term={(): RequestTerm => {
					const current = view();
					if (!current) return { rows: [] };
					return { rows: props.expanded() ? [current.head, ...current.details] : [current.head] };
				}}
			>
				{() => (view()?.details ?? []).map((row, index) => <text key={`d${index}`} spans={row} />)}
				{() =>
					props.actions() && (
						<row key="actions" role="omp.assistant.request.actions" gap="xs" align="center">
							<button key="raw" text="Open raw stream" size="sm" actions={{ click: "open-raw-stream" }} />
							<button key="copy" text="Copy diagnostics" size="sm" actions={{ click: "copy-request" }} />
							<button
								key="restart"
								text="Abort & retry"
								size="sm"
								variant="danger"
								keys={["F5"]}
								actions={{ click: "restart-request" }}
							/>
						</row>
					)
				}
			</section>
		);
}

/** The settled note's label; undefined for a request with nothing abnormal to remember. */
export function requestNote(message: AssistantMessage): string | undefined {
	const parts: string[] = [];
	const retries = message.providerRetries;
	if (retries?.length) {
		const last = retries.at(-1)!;
		parts.push(`${retries.length} provider ${retries.length === 1 ? "retry" : "retries"} (${retryCause(last)})`);
	}
	if (message.ttft !== undefined && message.ttft >= SLOW_FIRST_TOKEN_MS) {
		parts.push(`first token after ${formatDuration(message.ttft)}`);
	}
	if (message.longestSilenceMs !== undefined && message.longestSilenceMs >= SILENCE_RECORD_MS) {
		parts.push(`stream silent ${formatDuration(message.longestSilenceMs)}`);
	}
	return parts.length > 0 ? parts.join(" · ") : undefined;
}

/** The settled note (see the module docs). */
export function RequestNote(props: { readonly label: string }): JSXNode {
	return (
		<MessageDivider
			glyph="status.warning"
			label={props.label}
			labelColor="muted"
			ruleColor="dim"
			ruleWidth={10}
			role="omp.marker.request"
			native={{ icon: "warn", label: props.label }}
		/>
	);
}

/** The hover facts of a settled reply's request: first token, duration, request id. */
export function requestFacts(message: AssistantMessage): string | undefined {
	const facts: string[] = [];
	if (message.ttft !== undefined) facts.push(`first token ${formatDuration(message.ttft)}`);
	if (message.duration !== undefined) facts.push(`request ${formatDuration(message.duration)}`);
	if (message.requestId) facts.push(message.requestId);
	return facts.length > 0 ? facts.join(" · ") : undefined;
}
