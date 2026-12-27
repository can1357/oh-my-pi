/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Background activity the session reports into the transcript, each a status
 * block hidden with tool activity, plus the IRC coordination cards:
 *
 * - `AsyncResult` (`async-result`): one `✔ Background job completed|failed|cancelled
 *   [type] id (duration)` row per finished job, its artifact-error and minimizer rows
 *   beneath; natively a receipt per job (`omp.fleet.receipt`, as a finished
 *   agent leaves) over those notes, task jobs left to their agents' receipts
 *   and task cards. A registered extension renderer owns the card (#14131);
 *   the built-in block stands in while it declines or when it throws.
 * - `LaunchCompletion` (`launch-completion`): one `Supervised process
 *   completed|failed name (exit N) (duration)` row per exited service.
 * - `AsyncNotify` (`async-notify`): one `Background job output` /
 *   `Supervised process output` row per reporting source with its first
 *   matching lines under it (natively the notice's body).
 * - `ProcessWatch` (`process-watch`): one `Looks stalled|failing|up and ready`
 *   row per running job the judge flagged, its command and last output lines
 *   beneath, then the host strain the look saw.
 * - `IrcMessageBlock` (`irc:*` custom messages) and `ParentIrcMessage` (a
 *   consumed parent steer): IRC cards; only the former hides with tool activity.
 *
 * Terminal looks: `omp.status-block` (`src/ui/styles/messages/notice.ts`),
 * `omp.activity` (`panel.ts`), the `omp.custom` frame (`frame.ts`) and the
 * `omp.irc.*` cards (`src/ui/styles/tools/irc.ts`).
 */
import { type JSXNode, nativeRendering, type Reactive, read } from "@oh-my-pi/pi-tui";
import { replaceTabs, truncate } from "@oh-my-pi/pi-tui/text/width";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { formatCount, formatDuration, sanitizeText } from "@oh-my-pi/pi-utils";
import { type TspSpan, toolIntentLabel } from "@oh-my-pi/pi-wire";
import type { PersistedSnapshot } from "../../../daemon/daemon-types";
import type { AsyncNotifyDetails, ProcessWatchNotice } from "../../../session/transcript/messages";
import type { SecretObfuscator } from "../../../secrets/obfuscator";
import { formatArtifactErrorNotice, type OutputMeta } from "../../../tools/output-meta-format";
import { PREVIEW_LIMITS, TRUNCATE_LENGTHS } from "../../../utils/render-utils";
import { FleetReceipt, receiptLine } from "../../fleet/thread";
import type { Receipt } from "../../fleet/types";
import { type IrcMessage, IrcMessageCard } from "../../tools/irc";
import { formatMinimized } from "../../tools/run";
import { notifySourceLabel } from "../../tools/wait";
import { type FramedMessage, type FrameRenderer, MessageFrame } from "./frame";
import { Notice, StatusBlock, type StatusRow } from "./notices";
import { ToolActivity } from "./panel";

/** A native row's trailing facts: each after a dim ` · `, absent ones skipped. */
export function statusFacts(values: readonly (string | undefined)[]): TspSpan[] {
	return values.flatMap(value =>
		value
			? [
					{ t: " · ", s: "dim" },
					{ t: value, s: "dim" },
				]
			: [],
	);
}

/** Status rows hidden with tool activity. */
function ActivityRows(props: { rows: readonly StatusRow[]; visible: Reactive<boolean> }): JSXNode {
	return (
		<ToolActivity visible={props.visible} chatPart="note">
			<StatusBlock rows={props.rows} />
		</ToolActivity>
	);
}

// ─── async-result ─────────────────────────────────────────────────────────────

/** One finished job of an `async-result` message. */
export interface AsyncResultJob {
	readonly jobId?: string;
	readonly type?: string;
	/** How it ended (`completed`, `failed`, `cancelled`); older sessions did not record it. */
	readonly status?: string;
	readonly label?: string;
	/** What it was for, in the model's words (the `i` of the call that started it). */
	readonly intent?: string;
	/** A command's exit code. */
	readonly exitCode?: number;
	readonly durationMs?: number;
	readonly meta?: Pick<OutputMeta, "artifactError" | "minimized">;
}

/** `details` of an `async-result` message: a batch (`jobs`) or, as older sessions wrote it, one job inline. */
export interface AsyncResultDetails extends Omit<AsyncResultJob, "meta"> {
	readonly jobs?: readonly AsyncResultJob[];
	/** The delivery's own capture failure. */
	readonly meta?: Pick<OutputMeta, "artifactError">;
}

/** The jobs of an `async-result` message: its batch, or the one job older sessions wrote inline. */
function asyncResultJobs(details: AsyncResultDetails | undefined): readonly AsyncResultJob[] {
	if (details?.jobs?.length) return details.jobs;
	return [{ jobId: details?.jobId, type: details?.type, label: details?.label, durationMs: details?.durationMs }];
}

/** A note row under a finished job (or the whole delivery), `indent` cells in. */
function noteRow(text: string, tone: "warning" | "info", indent: number | undefined): StatusRow {
	return {
		parts: [{ text, color: tone === "warning" ? "warning" : "dim" }],
		indent,
		native: {
			tone,
			message: [tone === "warning" ? { t: text } : { t: text, s: "dim" }],
		},
	};
}

/** The notes under `job`: what its capture lost and what the minimizer cut. */
function jobNotes(job: AsyncResultJob, indent: number | undefined): StatusRow[] {
	const notes: StatusRow[] = [];
	if (job.meta?.artifactError)
		notes.push(noteRow(formatArtifactErrorNotice(job.meta.artifactError), "warning", indent));
	if (job.meta?.minimized) notes.push(noteRow(`Minimized: ${formatMinimized(job.meta.minimized)}`, "info", indent));
	return notes;
}

/** The delivery's own note: its capture failure, if any. */
function deliveryNote(details: AsyncResultDetails | undefined, indent: number | undefined): StatusRow | undefined {
	const error = details?.meta?.artifactError;
	return error ? noteRow(formatArtifactErrorNotice(error), "warning", indent) : undefined;
}

interface JobOutcome {
	readonly tone: "success" | "warning" | "error";
	readonly symbol: string;
	readonly label: string;
}
/** How a finished job's row reads; any other status (or none, from older sessions) reads as completed. */
const JOB_COMPLETED: JobOutcome = { tone: "success", symbol: "status.success", label: "Background job completed" };
const JOB_OUTCOMES: Readonly<Record<string, JobOutcome>> = {
	failed: { tone: "error", symbol: "status.error", label: "Background job failed" },
	cancelled: { tone: "warning", symbol: "status.warning", label: "Background job cancelled" },
};

/** Rows of an `async-result` message; `indent` pads them (default 1). */
export function asyncResultRows(details: AsyncResultDetails | undefined, indent?: number): StatusRow[] {
	const symbols = currentTheme().symbols;
	const rows: StatusRow[] = [];
	for (const job of asyncResultJobs(details)) {
		const jobId = job.jobId ?? "unknown";
		const type = job.type ?? "job";
		const duration = typeof job.durationMs === "number" ? formatDuration(job.durationMs) : undefined;
		const outcome = job.status && Object.hasOwn(JOB_OUTCOMES, job.status) ? JOB_OUTCOMES[job.status] : JOB_COMPLETED;
		rows.push({
			parts: [
				{ text: `${symbols.symbol(outcome.symbol)} ${outcome.label}`, color: outcome.tone },
				{ text: `[${type}]`, color: "dim" },
				{ text: jobId, color: "accent" },
				duration ? { text: `(${duration})`, color: "dim" } : undefined,
			],
			indent,
			native: {
				tone: outcome.tone,
				message: [{ t: outcome.label }, ...statusFacts([type, jobId, duration])],
			},
		});
		rows.push(...jobNotes(job, indent));
	}
	const note = deliveryNote(details, indent);
	if (note) rows.push(note);
	return rows;
}

/** The receipt a job other than a task leaves: its id (Show unfolds its tool card) over what it was for, else its label. */
function jobReceipt(job: AsyncResultJob): Receipt {
	const name = job.jobId ?? "unknown";
	const line = receiptLine(sanitizeText(job.intent ? toolIntentLabel(job.intent) : (job.label ?? "")));
	return {
		ref: name,
		kind: "job",
		name,
		status: job.status === "failed" ? "failed" : job.status === "cancelled" ? "stopped" : "done",
		...(job.durationMs !== undefined ? { durationMs: job.durationMs } : {}),
		...(job.exitCode ? { exitCode: job.exitCode } : {}),
		summary: line === name ? "" : line,
	};
}

/** A note as the native block draws it. */
function NoteRow(props: { row: StatusRow }): JSXNode {
	return <Notice tone={props.row.native.tone} message={props.row.native.message} />;
}

/**
 * Finished background jobs, hidden with tool activity: the terminal draws {@link asyncResultRows}
 * (`indent` pads them). Natively each job is a receipt with its notes under it, but a task job,
 * whose task card already settled its agent (and whose agent left a receipt where the tray draws),
 * draws nothing; a delivery with nothing else is hidden.
 */
function AsyncResultBlock(props: {
	details: AsyncResultDetails | undefined;
	indent?: number;
	visible: Reactive<boolean>;
}): JSXNode {
	const { details, indent } = props;
	const jobs = asyncResultJobs(details).filter(job => job.type !== "task");
	const note = deliveryNote(details, indent);
	const empty = jobs.length === 0 && note === undefined;
	return (
		<ToolActivity visible={() => read(props.visible) && !(empty && nativeRendering())} chatPart="note">
			<col role="omp.status-block" term={{ rows: asyncResultRows(details, indent) }}>
				{jobs.map(job => [
					<FleetReceipt details={jobReceipt(job)} />,
					...jobNotes(job, indent).map(row => <NoteRow row={row} />),
				])}
				{note && <NoteRow row={note} />}
			</col>
		</ToolActivity>
	);
}

/** An `async-result` message (its `details`: {@link AsyncResultDetails}). */
export interface AsyncResultProps {
	readonly message: FramedMessage & { readonly details?: unknown };
	/** The transcript-wide expansion; the renderer is asked again when it changes. */
	readonly expanded: Reactive<boolean>;
	/** Tool activity shown; hides the built-in rows (not a renderer's output). */
	readonly visible: Reactive<boolean>;
	/** The extension renderer registered for `async-result`: it owns the card. */
	readonly renderer?: FrameRenderer;
	readonly onToggle?: (expanded: boolean) => void;
}

/**
 * Finished background jobs. Without a renderer: the built-in block. With one: an
 * `omp.custom` frame around its output, or around the block while it returns
 * nothing or throws (the frame sets it one cell in, so its rows drop their own pad).
 */
export function AsyncResult(props: AsyncResultProps): JSXNode {
	const details = props.message.details as AsyncResultDetails | undefined;
	const custom = props.renderer;
	if (!custom) return <AsyncResultBlock details={details} visible={props.visible} />;
	const fallback = (): JSXNode => <AsyncResultBlock details={details} indent={0} visible={props.visible} />;
	const renderer: FrameRenderer = expanded => {
		try {
			return custom(expanded) ?? fallback();
		} catch {
			return fallback();
		}
	};
	return (
		<MessageFrame
			message={props.message}
			role="omp.custom"
			renderer={renderer}
			expanded={props.expanded}
			onToggle={props.onToggle}
		/>
	);
}

// ─── launch-completion ────────────────────────────────────────────────────────

/** `details` of a `launch-completion` message. */
export interface LaunchCompletionDetails {
	readonly daemons?: readonly PersistedSnapshot[];
}

/** Rows of a `launch-completion` message: one per exited service, else the message text. */
export function launchCompletionRows(details: LaunchCompletionDetails | undefined, content: unknown): StatusRow[] {
	const symbols = currentTheme().symbols;
	const rows: StatusRow[] = [];
	const daemons = details?.daemons ?? [];
	if (daemons.length === 0 && typeof content === "string") {
		rows.push({
			parts: [
				{
					text: `${symbols.symbol("status.success")} ${content}`,
					color: "dim",
				},
			],
			native: { tone: "success", message: [{ t: content }] },
		});
	}
	for (const daemon of daemons) {
		const name = "key" in daemon ? daemon.key : daemon.name;
		const { exitCode, startedAt, exitedAt } = daemon;
		const failed = daemon.state === "failed" || (exitCode !== undefined && exitCode !== 0);
		const label = failed ? "Supervised process failed" : "Supervised process completed";
		const exit = exitCode !== undefined ? `exit ${exitCode}` : undefined;
		const duration =
			exitedAt !== undefined && startedAt !== undefined ? formatDuration(exitedAt - startedAt) : undefined;
		rows.push({
			parts: [
				failed
					? {
							text: `${symbols.symbol("status.error")} ${label}`,
							color: "error",
						}
					: {
							text: `${symbols.symbol("status.success")} ${label}`,
							color: "success",
						},
				{ text: name, color: "accent" },
				exit ? { text: `(${exit})`, color: "dim" } : undefined,
				duration ? { text: `(${duration})`, color: "dim" } : undefined,
			],
			native: {
				tone: failed ? "error" : "success",
				message: [{ t: label }, { t: " " }, { t: name, s: "mono" }, ...statusFacts([exit, duration])],
			},
		});
	}
	return rows;
}

/** Supervised processes that exited (a `launch-completion` message). */
export function LaunchCompletion(props: {
	details?: LaunchCompletionDetails;
	/** The message's content: the row when no service is listed. */
	content: unknown;
	visible: Reactive<boolean>;
}): JSXNode {
	return <ActivityRows rows={launchCompletionRows(props.details, props.content)} visible={props.visible} />;
}

// ─── async-notify ─────────────────────────────────────────────────────────────

/** Rows of an `async-notify` message: a head per source, its first lines beneath (natively the head's body). */
export function asyncNotifyRows(details: AsyncNotifyDetails | undefined): StatusRow[] {
	const info = currentTheme().symbols.symbol("status.info");
	const rows: StatusRow[] = [];
	const detail = (text: string, tone: "info" | "warning"): StatusRow => ({
		parts: [{ text, color: tone === "warning" ? "warning" : "dim" }],
		indent: 3,
		native: {
			tone,
			message: [tone === "info" ? { t: text, s: "mono" } : { t: text }],
		},
	});
	for (const report of details?.reports ?? []) {
		const label = notifySourceLabel(report);
		const total = report.lines.length + report.omitted;
		const tally = formatCount("line", total);
		rows.push({
			parts: [
				{ text: `${info} ${label}`, color: "accent" },
				{ text: report.id, color: "accent" },
				{ text: `(${tally})`, color: "dim" },
			],
			native: {
				tone: "info",
				message: [{ t: label }, ...statusFacts([report.id, tally])],
			},
		});
		const shown = report.lines.slice(0, PREVIEW_LIMITS.OUTPUT_EXPANDED);
		for (const line of shown) {
			const output = replaceTabs(line);
			rows.push({
				// Process output: the terminal cuts an overlong line; natively the notice wraps it in full.
				parts: [{ text: truncate(output, TRUNCATE_LENGTHS.LINE), color: "dim" }],
				indent: 3,
				native: {
					tone: "info",
					body: true,
					message: [{ t: output, s: "mono" }],
				},
			});
		}
		if (total > shown.length) rows.push(detail(`… ${total - shown.length} more`, "info"));
		if (report.stopped) rows.push(detail("Matched too often: notify is off for it", "warning"));
	}
	return rows;
}

/** Output running background jobs or services were asked to report (an `async-notify` message). */
export function AsyncNotify(props: { details?: AsyncNotifyDetails; visible: Reactive<boolean> }): JSXNode {
	return <ActivityRows rows={asyncNotifyRows(props.details)} visible={props.visible} />;
}

// ─── process-watch ────────────────────────────────────────────────────────────

const PROCESS_WATCH_VERDICTS = {
	stalled: { label: "Looks stalled", tone: "warning", symbol: "status.warning" },
	failing: { label: "Looks failing", tone: "error", symbol: "status.error" },
	ready: { label: "Looks up and ready", tone: "info", symbol: "status.info" },
} as const;

/** Rows of a `process-watch` message: a verdict head per flagged job, its command and last output beneath. */
export function processWatchRows(details: ProcessWatchNotice | undefined): StatusRow[] {
	const symbols = currentTheme().symbols;
	const rows: StatusRow[] = [];
	const body = (line: string): StatusRow => {
		const shown = replaceTabs(line);
		return {
			parts: [{ text: truncate(shown, TRUNCATE_LENGTHS.LINE), color: "dim" }],
			indent: 3,
			native: { tone: "info", body: true, message: [{ t: shown, s: "mono" }] },
		};
	};
	for (const job of details?.jobs ?? []) {
		const { label, tone, symbol } = PROCESS_WATCH_VERDICTS[job.verdict];
		const age = `running ${formatDuration(job.ageMs)}`;
		const unseen = job.silent ? "no output seen" : undefined;
		const quiet = job.quietMs === undefined ? unseen : `quiet ${formatDuration(job.quietMs)}`;
		rows.push({
			parts: [
				{ text: `${symbols.symbol(symbol)} ${label}`, color: tone === "info" ? "accent" : tone },
				{ text: job.jobId, color: "accent" },
				{ text: `(${quiet ? `${age}, ${quiet}` : age})`, color: "dim" },
			],
			native: { tone, message: [{ t: label }, ...statusFacts([job.jobId, age, quiet])] },
		});
		rows.push(body(job.command));
		for (const line of job.lastOutput?.split("\n") ?? []) rows.push(body(line));
	}
	if (details?.hostStrain && details.hostStrain.length > 0) {
		const strain = `Host shows ${details.hostStrain.join(", ")}`;
		rows.push({
			parts: [{ text: strain, color: "warning" }],
			indent: 3,
			native: { tone: "warning", message: [{ t: strain }] },
		});
	}
	return rows;
}

/** Running background jobs the process-watch judge flagged (a `process-watch` message). */
export function ProcessWatch(props: { details?: ProcessWatchNotice; visible: Reactive<boolean> }): JSXNode {
	return <ActivityRows rows={processWatchRows(props.details)} visible={props.visible} />;
}

// ─── IRC ──────────────────────────────────────────────────────────────────────

const IRC_KINDS: Readonly<Record<string, IrcMessage["kind"]>> = {
	"irc:incoming": "incoming",
	"irc:autoreply": "autoreply",
	"irc:relay": "relay",
	"irc:workpool": "workpool",
};

/** `details` of an `irc:*` custom message. */
export interface IrcMessageDetails {
	readonly from?: string;
	/** Session title of a sender in another omp instance, shown in place of its pid `from`. */
	readonly fromLabel?: string;
	readonly to?: string;
	/** The body of an `irc:incoming` message. */
	readonly message?: string;
	/** The body of the other kinds. */
	readonly body?: string;
	readonly replyTo?: string;
	readonly pool?: string;
	readonly mode?: string;
}

/** Whether a custom message type is an IRC card. */
export function isIrcMessageType(customType: string): boolean {
	return customType in IRC_KINDS;
}

/** The card of an `irc:*` custom message; undefined for other types. */
export function ircMessage(
	customType: string,
	details: IrcMessageDetails | undefined,
	timestamp: number,
): IrcMessage | undefined {
	const kind = IRC_KINDS[customType];
	if (!kind) return undefined;
	return {
		kind,
		from: details?.fromLabel || details?.from,
		to: details?.to,
		body: kind === "incoming" ? details?.message : details?.body,
		replyTo: details?.replyTo,
		timestamp,
		pool: details?.pool,
		mode: details?.mode,
	};
}

/** An IRC coordination message (`irc:incoming` / `irc:autoreply` / `irc:relay` / `irc:workpool`), hidden with tool activity. */
export function IrcMessageBlock(props: {
	message: {
		readonly customType: string;
		readonly details?: unknown;
		readonly timestamp: number;
	};
	expanded: Reactive<boolean>;
	visible: Reactive<boolean>;
	readonly obfuscator?: () => SecretObfuscator | undefined;
}): JSXNode {
	const { customType, details, timestamp } = props.message;
	const card = ircMessage(customType, details as IrcMessageDetails | undefined, timestamp) ?? {
		kind: "relay",
		timestamp,
	};
	return (
		<ToolActivity visible={props.visible} chatPart="note">
			<IrcMessageCard message={card} expanded={() => read(props.expanded)} obfuscator={props.obfuscator} />
		</ToolActivity>
	);
}

/** A parent's steer the session consumed (a user message's `parentIrc`): an incoming IRC card, shown with tool activity off too. */
export function ParentIrcMessage(props: {
	parentIrc: { readonly from: string; readonly body: string };
	timestamp: number;
	expanded: Reactive<boolean>;
	readonly obfuscator?: () => SecretObfuscator | undefined;
}): JSXNode {
	const card: IrcMessage = {
		kind: "incoming",
		from: props.parentIrc.from,
		body: props.parentIrc.body,
		timestamp: props.timestamp,
	};
	return <IrcMessageCard message={card} expanded={() => read(props.expanded)} obfuscator={props.obfuscator} />;
}
