/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The connection line: what a reply's provider request is doing while the
 * reply shows no progress, and the note a settled reply keeps when its
 * request was abnormal.
 *
 * - Live ({@link RequestLine}), at the tail of the pending reply: a spinner
 *   and the request's phase, from {@link LINE_DELAY_MS} after the request went
 *   out while the reply shows nothing, or whenever no data arrived for
 *   {@link SILENCE_NOTICE_MS}. The phase is waiting for a response, a provider
 *   retry counting down, waiting for the first event, receiving events, or no
 *   data (with the last keepalive ping). Expanded (natively a click; the
 *   transcript-wide expand everywhere) it adds the endpoint, request id,
 *   timeline, event rate, counters and retries, and natively the actions:
 *   Open raw stream, Copy diagnostics, Abort & retry (F5).
 * - Settled ({@link RequestNote}): a marker when the provider retried, the
 *   stream went silent for {@link SILENCE_RECORD_MS} or more, or the first
 *   token took a minute or more.
 * - `/debug request` ({@link RequestReport}): the session's latest request
 *   with every fact, response headers included, refreshed each second.
 *
 * Terminal look: `omp.assistant.request` in `src/ui/styles/messages/assistant.ts`
 * (the spinner frame, then the rows from `term`); the note is an
 * `omp.marker.request` divider.
 */
import type { AssistantMessage, ProviderRetry } from "@oh-my-pi/pi-ai";
import { type Accessor, computed, effect, type JSXNode, onCleanup, signal, untrack } from "@oh-my-pi/pi-tui";
import { sparkline } from "@oh-my-pi/pi-tui/term/painters/chart";
import { formatBytes, formatDuration, formatNumber } from "@oh-my-pi/pi-utils";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import {
	type RequestMonitor,
	type RequestTrace,
	SILENCE_NOTICE_MS,
	SILENCE_RECORD_MS,
} from "../../../session/request-trace";
import { MessageDivider } from "./markers";

/** Request age (ms) before its line appears: a request that answers in time never shows one. */
const LINE_DELAY_MS = 10_000;
/** Silence (ms) from which the line warns. */
const SILENCE_WARN_MS = 30_000;
/** First-token wait (ms) a settled reply's note reports. */
const SLOW_FIRST_TOKEN_MS = 60_000;
/** Repaint cadence of a live line and the debug report (ms). */
const TICK_MS = 1_000;
/** Seconds of event rate the details chart. */
const RATE_SECONDS = 30;

/** What a request is doing. */
type RequestPhase =
	| { readonly kind: "ended"; readonly agoMs: number }
	| { readonly kind: "restarting" }
	| { readonly kind: "retrying"; readonly retry: ProviderRetry; readonly remainingMs: number }
	| { readonly kind: "sent"; readonly sinceMs: number; readonly attempt: number }
	| { readonly kind: "waiting"; readonly status: number; readonly sinceMs: number }
	| { readonly kind: "receiving" }
	| { readonly kind: "silent"; readonly silenceMs: number; readonly pingAgoMs: number | undefined };

/** One row of the line as both renderers draw it; span styles are single theme colors. */
export type RequestRow = readonly TspSpan[];

/** The terminal facts of a live line: its head (after the spinner) and, expanded, its details. */
export type RequestTerm = {
	readonly head: RequestRow;
	readonly details: readonly RequestRow[];
};

function requestPhase(trace: RequestTrace, now: number): RequestPhase {
	if (trace.endedAt !== undefined) return { kind: "ended", agoMs: now - trace.endedAt };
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

/** The collapsed line after its spinner: who, and the phase. */
function headRow(trace: RequestTrace, phase: RequestPhase): RequestRow {
	let text: string;
	let tone = "muted";
	switch (phase.kind) {
		case "ended":
			text = `ended ${ticking(phase.agoMs)} ago`;
			break;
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
			text = `receiving · ${formatNumber(trace.frames)} ${trace.frames === 1 ? "event" : "events"}`;
			break;
		case "silent":
			text = `no data ${ticking(phase.silenceMs)}${phase.pingAgoMs !== undefined ? ` · ping ${ticking(phase.pingAgoMs)} ago` : ""}`;
			if (phase.silenceMs >= SILENCE_WARN_MS) tone = "warning";
			break;
	}
	return [
		{ t: `${trace.provider} · ${trace.model} · `, s: "dim" },
		{ t: text, s: tone },
	];
}

/** The expanded rows: endpoint, request id, timeline, event rate, counters, retries. */
function detailRows(trace: RequestTrace, now: number): RequestRow[] {
	const rows: RequestRow[] = [];
	const response = trace.response;
	const endpoint = [trace.host ?? trace.provider];
	if (response) endpoint.push(response.transport === "websocket" ? "WebSocket" : "HTTP");
	endpoint.push(`attempt ${trace.retries.length + 1}`);
	rows.push([{ t: endpoint.join(" · "), s: "muted" }]);
	if (response?.requestId) rows.push([{ t: `request ${response.requestId}`, s: "muted" }]);
	const ended = trace.endedAt;
	const timeline = [
		ended === undefined
			? `sent ${ticking(now - trace.startedAt)} ago`
			: `took ${formatDuration(ended - trace.startedAt)}`,
	];
	if (response) timeline.push(`headers +${formatDuration(response.at - trace.attemptStartedAt)} (${response.status})`);
	const first = trace.firstFrameAt;
	if (first !== undefined) {
		timeline.push(`first event +${formatDuration(first - (response?.at ?? trace.attemptStartedAt))}`);
	}
	const last = trace.lastFrameAt;
	if (last !== undefined && ended === undefined) timeline.push(`last event ${ticking(now - last)} ago`);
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

/** Every fact of `trace` as rows: the phase, when it was sent, the details, and the response headers. */
function reportRows(trace: RequestTrace, now: number): RequestRow[] {
	const rows: RequestRow[] = [
		headRow(trace, requestPhase(trace, now)),
		[{ t: `sent at ${new Date(trace.startedAt).toISOString()}`, s: "muted" }],
		...detailRows(trace, trace.endedAt ?? now),
	];
	const headers = trace.response?.headers;
	if (headers) {
		rows.push([{ t: "response headers", s: "dim" }]);
		for (const name in headers) rows.push([{ t: `  ${name}: ${headers[name]}`, s: "muted" }]);
	}
	return rows;
}

/** `trace` as plain text for a bug report or provider support (Copy diagnostics). */
export function requestDiagnostics(trace: RequestTrace, now = Date.now()): string {
	return reportRows(trace, now)
		.map(row => row.map(span => span.t).join(""))
		.join("\n");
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
		const due = now - trace.startedAt >= LINE_DELAY_MS;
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
				collapsible
				collapsed={() => !props.expanded()}
				term={(): RequestTerm => {
					const current = view();
					return {
						head: current?.head ?? [],
						details: current && props.expanded() ? current.details : [],
					};
				}}
			>
				<row key="head" gap="sm" align="center">
					<spinner key="spin" style="orbit" />
					<text key="text" spans={() => view()?.head ?? []} />
				</row>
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

/**
 * The session's latest request, every fact refreshed each second, following
 * each new request as it is sent (`/debug request`). `monitor` is undefined for
 * a session homed on another thread.
 */
export function RequestReport(props: { readonly monitor: RequestMonitor | undefined }): JSXNode {
	const monitor = props.monitor;
	if (!monitor) {
		return (
			<text spans={[{ t: "This session runs on another thread; its requests are traced there.", s: "muted" }]} />
		);
	}
	const tick = signal(0);
	const bump = (): void => tick.set(untrack(tick) + 1);
	const timer = setInterval(bump, TICK_MS);
	timer.unref?.();
	const unsubscribe = monitor.subscribe(bump);
	onCleanup(() => {
		clearInterval(timer);
		unsubscribe();
	});
	return (
		<col role="omp.debug.request">
			{() => {
				tick();
				const trace = monitor.last;
				if (!trace) {
					return (
						<text
							key="none"
							spans={[{ t: "No request yet: the next one the agent sends shows here.", s: "muted" }]}
						/>
					);
				}
				return reportRows(trace, Date.now()).map((row, index) => <text key={`r${index}`} spans={row} />);
			}}
		</col>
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
