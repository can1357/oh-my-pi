/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Background activity the session reports into the transcript, each a status
 * block hidden with tool activity, plus the IRC coordination cards:
 *
 * - `AsyncResult` (`async-result`): one `✔ Background job completed|failed|cancelled
 *   [type] id (duration)` row per finished job, its artifact-error and minimizer rows
 *   beneath (expanded, each job's output its delivery recorded); natively a
 *   heading per job (`omp.job.receipt`) that unfolds that output, over those
 *   notes, task jobs left to their agents' receipts and task cards. A
 *   registered extension renderer owns the card (#14131);
 *   the built-in block stands in while it declines or when it throws.
 * - `LaunchCompletion` (`launch-completion`): one `Supervised process
 *   completed|failed name (exit N) (duration)` row per exited service.
 * - `AsyncNotify` (`async-notify`): one `Background job output` /
 *   `Supervised process output` row per reporting source with its first
 *   matching lines under it (natively the notice's body).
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
import type { AsyncResultOutput } from "../../../session/async-job-delivery";
import { escapeHarnessTags, unescapeHarnessTags } from "../../../session/harness-tags";
import type { AsyncNotifyDetails } from "../../../session/transcript/messages";
import type { SecretObfuscator } from "../../../secrets/obfuscator";
import { formatArtifactErrorNotice, type OutputMeta } from "../../../tools/output-meta-format";
import { PREVIEW_LIMITS, TRUNCATE_LENGTHS } from "../../../utils/render-utils";
import { FleetReceipt, receiptLine } from "../../fleet/thread";
import type { Receipt } from "../../fleet/types";
import { type IrcMessage, IrcMessageCard } from "../../tools/irc";
import { formatMinimized } from "../../tools/run";
import { notifySourceLabel } from "../../tools/wait";
import { type FramedMessage, type FrameRenderer, MessageFrame, messageText } from "./frame";
import { Notice, StatusBlock, type StatusRow } from "./notices";
import { providerDisplayText } from "../provider-text";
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
	/** Where the delivery's text carries its output; older sessions did not record it. */
	readonly output?: Readonly<AsyncResultOutput>;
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

/**
 * A line of a job's recorded output under its row, two cells past `indent`: tabs expanded, and in the
 * terminal an overlong line cut (natively the notice wraps it in full).
 */
function outputRow(line: string, indent: number | undefined): StatusRow {
	// A blank line keeps its row: the painter drops a row with no text.
	const text = replaceTabs(sanitizeText(line)) || " ";
	return {
		parts: [{ text: truncate(text, TRUNCATE_LENGTHS.LINE), color: "dim" }],
		indent: (indent ?? 1) + 2,
		native: { tone: "info", body: true, message: [{ t: text, s: "mono" }] },
	};
}

/**
 * Rows of an `async-result` message; `indent` pads them (default 1). `outputs` (by job, as
 * {@link asyncResultOutputs} reads them) puts each job's recorded output under its row, task jobs aside.
 */
export function asyncResultRows(
	details: AsyncResultDetails | undefined,
	indent?: number,
	outputs?: readonly (string | undefined)[],
): StatusRow[] {
	const symbols = currentTheme().symbols;
	const rows: StatusRow[] = [];
	for (const [index, job] of asyncResultJobs(details).entries()) {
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
		const output = job.type === "task" ? undefined : outputs?.[index];
		if (output) {
			const lines = output.split("\n");
			const shown = lines.slice(0, PREVIEW_LIMITS.OUTPUT_EXPANDED);
			for (const line of shown) rows.push(outputRow(line, indent));
			if (lines.length > shown.length) rows.push(outputRow(`… ${lines.length - shown.length} more`, indent));
		}
		rows.push(...jobNotes(job, indent));
	}
	const note = deliveryNote(details, indent);
	if (note) rows.push(note);
	return rows;
}

/** Whether `output` is a range of a `length`-long text, as a delivery records it. */
function recordedRange(output: Readonly<AsyncResultOutput> | undefined, length: number): boolean {
	return (
		typeof output?.start === "number" &&
		typeof output.end === "number" &&
		output.start >= 0 &&
		output.start <= output.end &&
		output.end <= length
	);
}

/**
 * Each of `jobs`' output as the delivery notice `text` (an `async-result` message's content) carries
 * it, in order, as it read before the notice escaped its harness tags: where the delivery recorded
 * it, else (older sessions) where the notice's layout puts it ({@link legacyOutputs}). Task jobs,
 * which their agents' receipts report, get none from a recording delivery.
 */
function asyncResultOutputs(text: string, jobs: readonly AsyncResultJob[]): (string | undefined)[] {
	if (jobs.every(job => job.type === "task" || recordedRange(job.output, text.length))) {
		return jobs.map(({ type, output }) =>
			type === "task" || !output
				? undefined
				: unescapeHarnessTags(text.slice(output.start, output.end), output.escapes ?? []),
		);
	}
	return legacyOutputs(text, jobs).map(output => (output === undefined ? undefined : unescapeHarnessTags(output)));
}

const NOTICE_CLOSE = "</system-notice>";
/** The lead line of a one-job delivery notice from older sessions; the job's output follows it. */
const RESUME_LINE = "Resume your work using the result below.\n";

/** Where one job's section of a batch notice starts: `cut` ends the section before it, `body` starts its output. */
interface JobMark {
	readonly cut: number;
	readonly body: number;
}

/**
 * Each place a batch notice from older sessions opens `job`'s section: its `── Job <id> (label) ──`
 * header at a line start, as the delivery wrote it from the persisted id and label (a label may span
 * lines), or its bare `── Job <id> ──`, which deliveries also wrote for a job with a label. A bash
 * job's header names its whole command, which the persisted label may cut short, so any one-line
 * `── Job <id> (…) ──` counts for it as well.
 */
function headerMarks(text: string, job: AsyncResultJob): JobMark[] {
	if (job.jobId === undefined) return [];
	const prefix = `── Job ${job.jobId} `;
	const bare = `${prefix}──\n`;
	const header = job.label ? `${prefix}(${escapeHarnessTags(job.label)}) ──\n` : bare;
	const marks: JobMark[] = [];
	for (let at = text.indexOf(prefix); at >= 0; at = text.indexOf(prefix, at + 1)) {
		if (at > 0 && text[at - 1] !== "\n") continue;
		const exact = text.startsWith(header, at) ? header : text.startsWith(bare, at) ? bare : undefined;
		if (exact) {
			marks.push({ cut: at, body: at + exact.length });
			continue;
		}
		const end = text.indexOf("\n", at);
		if (job.type === "bash" && end >= 0 && text[at + prefix.length] === "(" && text.startsWith(") ──", end - 4)) {
			marks.push({ cut: at, body: end + 1 });
		}
	}
	return marks;
}

/**
 * Each of `jobs`' output as a delivery notice `text` from before deliveries recorded where
 * (`prompts/tools/async-result.md`): a lone job's after the resume line, each job of a batch between
 * its own header and the next job's. A job's output may print a header too: a job whose header, or
 * the next job's, appears more than once gets no output rather than risk showing another job's.
 */
function legacyOutputs(text: string, jobs: readonly AsyncResultJob[]): (string | undefined)[] {
	const closeAt = text.lastIndexOf(NOTICE_CLOSE);
	const close = closeAt < 0 ? text.length : closeAt;
	const section = (from: number, to: number): string => text.slice(from, to).replace(/^\n+/, "").trimEnd();
	if (jobs.length === 1) {
		const at = text.indexOf(RESUME_LINE);
		return [at < 0 || at > close ? undefined : section(at + RESUME_LINE.length, close)];
	}
	const marks = jobs.map(job => headerMarks(text, job));
	return marks.map((own, index) => {
		const next = index + 1 < marks.length ? marks[index + 1]! : undefined;
		if (own.length !== 1 || (next && next.length !== 1)) return undefined;
		const body = own[0]!.body;
		const end = Math.min(next ? next[0]!.cut : close, close);
		return end < body ? undefined : section(body, end);
	});
}

/** The heading a job other than a task leaves: its id over what it was for, else its label. */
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
 * (`indent` pads them), each job's recorded output under its row while `expanded`. Natively each
 * job is a heading that unfolds that output, with its notes under it, but a task job, whose task
 * card already settled its agent (and whose agent left a receipt where the tray draws), draws
 * nothing; a delivery with nothing else is hidden.
 */
function AsyncResultBlock(props: {
	details: AsyncResultDetails | undefined;
	/** The delivery notice: where each job's output is recorded. */
	text: string;
	indent?: number;
	visible: Reactive<boolean>;
	expanded: Reactive<boolean>;
	obfuscator?: () => SecretObfuscator | undefined;
}): JSXNode {
	const { details, indent } = props;
	const all = asyncResultJobs(details);
	const outputs = asyncResultOutputs(props.text, all).map(
		output => output && providerDisplayText(output, props.obfuscator?.()),
	);
	const note = deliveryNote(details, indent);
	const empty = all.every(job => job.type === "task") && note === undefined;
	const rows = asyncResultRows(details, indent);
	const expandedRows = outputs.some(Boolean) ? asyncResultRows(details, indent, outputs) : rows;
	return (
		<ToolActivity visible={() => read(props.visible) && !(empty && nativeRendering())} chatPart="note">
			<col role="omp.status-block" term={() => ({ rows: read(props.expanded) ? expandedRows : rows })}>
				{all.map((job, index) => {
					if (job.type === "task") return undefined;
					const output = outputs[index];
					return [
						<FleetReceipt
							details={jobReceipt(job)}
							expanded={props.expanded}
							{...(output !== undefined ? { output } : {})}
						/>,
						...jobNotes(job, indent).map(row => <NoteRow row={row} />),
					];
				})}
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
	readonly obfuscator?: () => SecretObfuscator | undefined;
}

/**
 * Finished background jobs. Without a renderer: the built-in block. With one: an
 * `omp.custom` frame around its output, or around the block while it returns
 * nothing or throws (the frame sets it one cell in, so its rows drop their own pad).
 */
export function AsyncResult(props: AsyncResultProps): JSXNode {
	const details = props.message.details as AsyncResultDetails | undefined;
	const custom = props.renderer;
	const text = messageText(props.message.content);
	const block = (indent?: number): JSXNode => (
		<AsyncResultBlock
			details={details}
			text={text}
			indent={indent}
			visible={props.visible}
			expanded={props.expanded}
			obfuscator={props.obfuscator}
		/>
	);
	if (!custom) return block();
	const renderer: FrameRenderer = expanded => {
		try {
			return custom(expanded) ?? block(0);
		} catch {
			return block(0);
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
