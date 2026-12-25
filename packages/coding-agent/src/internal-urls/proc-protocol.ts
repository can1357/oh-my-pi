import { type PipeStreams, type ShellFsDirEntry, ShellFsFileType } from "@oh-my-pi/pi-natives";
import { formatBytes, formatDuration, logger, sanitizeText, spillUrl, truncate } from "@oh-my-pi/pi-utils";
import type { AsyncJob } from "../async";
import { jobOutputSources, type JobOutputSource, jobStreamUri } from "../async/job-output";
import { resolveTailSelector } from "../tools/read-selector";
import { formatSingleLine } from "../tools/details/read";
import type { LineRange } from "../tools/line-ranges";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, truncateHeadBytes } from "../tools/streaming-output";
import {
	agentStaleNote,
	cancelAgentRegistration,
	describeEvictedJob,
	executeCancel,
	runningAgentsOutsideJobs,
	runningTaskProgressSuffix,
	settledJobIds,
	snapshotJobs,
} from "../async/job-control";
import { collapseCommand } from "../cli/ps-model";
import type { UnitSnapshot } from "../daemon/daemon-types";
import {
	findService,
	listServicesTolerant,
	modeService,
	sendService,
	serviceLogPath,
	serviceLogsWithRows,
	serviceStatus,
	serviceUnitLogPath,
	stopService,
} from "../launch/services";
import { AGENT_KILL_LABEL } from "../session/messages";
import type { ProcReadDetails, ProcRow } from "../tools/details/proc-render";
import type { AgentActivitySnapshot, JobSnapshot } from "../tools/details/wait";
import { USER_AWAIT_ID } from "../registry/agent-awaits";
import procPromptDoc from "../prompts/internal-urls/proc.md" with { type: "text" };
import procReferenceDoc from "../prompts/internal-urls/proc-reference.md" with { type: "text" };
import type { ToolSession } from "../tools";
import type {
	InternalResource,
	InternalUrl,
	InternalWriteResult,
	LocateOptions,
	ProtocolHandler,
	ResolveContext,
	SchemeSpec,
	WriteContext,
} from "./types";

import { cfgLaunchEnabled } from "../tools/settings";

type ProcTarget =
	| { id: string; action: "stdin" | "mode" | "kill" }
	/** `proc://<id>/streams` lists a bash job's streams (pipes, redirected files); `/streams/<n>` reads one. */
	| { id: string; action: "streams"; stream?: number };

const STREAMS_PATH = /^\/streams(?:\/(\d+))?\/?$/;

function target(url: InternalUrl): ProcTarget {
	const path = url.rawPathname ?? url.pathname;
	const streams = STREAMS_PATH.exec(path);
	if (url.search || url.hash || (!streams && path !== "" && path !== "/" && path !== "/mode" && path !== "/kill"))
		throw new Error(
			`Invalid proc:// URL: ${url.rawHref ?? url.href}. Use proc://, proc://<id>, proc://<id>/streams[/<n>], proc://<id>/kill, or proc://<id>/mode.`,
		);
	const id = url.rawHost;
	if (id.includes("/") || id === "." || id === "..") throw new Error(`Invalid process id: ${id}`);
	if (streams) {
		if (!id) throw new Error("proc://<id>/streams needs a job id, e.g. proc://cargo-build/streams");
		return { id, action: "streams", stream: streams[1] === undefined ? undefined : Number(streams[1]) };
	}
	return { id, action: path === "/mode" ? "mode" : path === "/kill" ? "kill" : "stdin" };
}

/** `proc://<id>/kill`: cancels a job, agent, or service; ignores content and touches no files. */
function isKill(url: InternalUrl): boolean {
	return (url.rawPathname ?? url.pathname).endsWith("/kill");
}

/** The write call that cancels `id`, as error messages quote it. */
function killCall(id: string): string {
	return `call write with ${JSON.stringify({ path: `proc://${id}/kill`, content: "" })}`;
}

/** Reading a write-only action never acts (reads may be speculative); the error names the write that does. */
function writeOnlyError(id: string, action: "kill" | "mode"): string {
	if (action === "kill")
		return `proc://${id}/kill is write-only; reading it did not stop anything. To cancel ${id}, ${killCall(id)}; read proc://${id} for its status.`;
	return `proc://${id}/mode is write-only; modes and stdin are services-only, not available for in-process jobs or agents. To set a service's mode, call write with ${JSON.stringify({ path: `proc://${id}/mode`, content: "persist" })} (persist, session, or detached); read proc://${id} for its current mode.`;
}

/** A service's `proc://<id>/mode` value, derived from its unit policy. */
function serviceMode(service: UnitSnapshot): "persist" | "session" | "detached" {
	if (service.policy.hold === "detached") return "detached";
	return service.policy.hold === "persist" ? "persist" : "session";
}

function ownerJobs(session: ToolSession): AsyncJob[] {
	return session.asyncJobManager?.getAllJobs({ ownerId: session.getAgentId?.() ?? undefined }) ?? [];
}

/**
 * The running job of agent `agentId` under another id: a woken agent's turn job
 * takes a `-N` suffix while the agent's earlier job row is still retained.
 */
function runningJobOfAgent(jobs: readonly AsyncJob[], agentId: string): AsyncJob | undefined {
	return jobs.find(job => job.status === "running" && job.agentId === agentId && job.id !== agentId);
}

/** A job's status as listed: a running job still waiting for its execution slot (a spawn behind `task.maxConcurrency`) is `queued`. */
function jobState(job: AsyncJob): string {
	return job.status === "running" && job.queued ? "queued" : job.status;
}

/** Read the graph once, keyed by agent id rather than a potentially suffixed job id. */
function procWaits(session: ToolSession) {
	const waits = new Map<string, string>();
	const now = Date.now();
	for (const { waiter, awaited, since } of session.agentRegistry?.awaits.active() ?? []) {
		const ids = awaited.map(id => (id === USER_AWAIT_ID ? "the user" : id)).join(" or ");
		const wait = `waiting on ${ids} for ${formatDuration(Math.max(0, now - since))}`;
		const prior = waits.get(waiter);
		waits.set(waiter, prior ? `${prior} and ${wait}` : wait);
	}
	return <T extends JobSnapshot | AgentActivitySnapshot>(row: T): ProcRow<T> => {
		const id = "status" in row ? row.status === "running" && row.agentUrlId : row.live && row.id;
		const waiting = id && waits.get(id);
		return waiting ? { ...row, waiting } : row;
	};
}

function textResource(
	url: InternalUrl,
	content: string,
	sourcePath?: string,
	isDirectory = false,
	details?: ProcReadDetails,
): InternalResource {
	return {
		url: url.rawHref ?? url.href,
		content,
		contentType: "text/plain",
		size: Buffer.byteLength(content),
		...(details ? { details: { proc: details } } : {}),
		...(sourcePath ? { sourcePath } : {}),
		...(isDirectory ? { isDirectory } : {}),
	};
}

/**
 * `proc://<id>/streams[/<n>]`: the bytes crossing a bash job's pipes, which a
 * later stage (`| tail`, `| grep`) may still be holding back from the job's own
 * output, and the files its commands redirect their output into (`> log`),
 * which never reach it. A stream read is decoded, carriage-return progress
 * becomes lines, and control sequences are stripped, as for the job's output.
 */
async function streamPage(
	url: InternalUrl,
	source: JobOutputSource,
	context?: ResolveContext,
): Promise<InternalResource> {
	const options = context?.linePage;
	const selector = resolveTailSelector(options?.selector ?? { kind: "none" }, source.lines);
	const ranges: readonly LineRange[] =
		selector.kind === "lines" ? selector.ranges : [{ startLine: source.firstKeptLine, endLine: undefined }];
	let linesLeft = options?.maxLines ?? DEFAULT_MAX_LINES;
	let bytesLeft = DEFAULT_MAX_BYTES;
	let firstKept = source.firstKeptLine;
	const rows: string[] = [];
	const notes: string[] = [];
	let nextLine: number | undefined;
	if (source.binary) notes.push(`Binary output omitted: ${source.uri}`);
	else {
		for (const { startLine, endLine } of ranges) {
			let from = Math.max(startLine, firstKept);
			const end = Math.min(endLine ?? source.lines, source.lines);
			while (from <= end && linesLeft > 0 && bytesLeft > 0) {
				context?.signal?.throwIfAborted();
				// Don't materialize a large file (or thousands of huge lines) for one display page.
				const page = await source.readLines(from, Math.min(end - from + 1, linesLeft, 16));
				if (!page) throw new Error(`Stream no longer available: ${source.uri}`);
				firstKept = Math.max(firstKept, page.firstKeptLine);
				if (page.binary) {
					rows.length = 0;
					notes.push(`Binary output omitted: ${source.uri}`);
					break;
				}
				if (!page.lines.length) break;
				from = page.from;
				for (const line of page.lines) {
					if (from > end) break;
					const row = formatSingleLine(from, line, false, options?.numbered === true);
					const bytes = Buffer.byteLength(row) + Number(rows.length > 0);
					if (bytes > bytesLeft) {
						if (!rows.length) {
							rows.push(truncateHeadBytes(row, bytesLeft).text);
							notes.push(`Line ${from} clipped to the read byte limit.`);
							from++;
						}
						bytesLeft = 0;
						break;
					}
					rows.push(row);
					if (page.clipped.includes(from)) notes.push(`Line ${from} clipped in capture.`);
					linesLeft--;
					bytesLeft -= bytes;
					from++;
				}
			}
			if (from <= end && (!linesLeft || !bytesLeft)) {
				nextLine = from;
				break;
			}
		}
	}
	if (firstKept > 1) notes.unshift(`lines 1–${firstKept - 1} are no longer kept`);
	if (nextLine !== undefined) notes.push(`Continue at ${source.uri}:${nextLine}- (${source.lines} complete lines).`);
	if (!rows.length && !notes.length)
		notes.push(`No complete lines in the requested range (${source.lines} complete lines).`);
	// A lone empty complete line is data, not an empty stream.
	const content = rows.at(-1) === "" ? `${rows.join("\n")}\n` : rows.join("\n");
	if (options) return { ...textResource(url, content), notes, linePage: { totalLines: source.lines } };
	// Non-read consumers don't render sideband notes; keep them after, never before, retained content.
	return textResource(url, notes.length ? [content, ...notes].filter(Boolean).join("\n") : content);
}

/** The caller's job behind `proc://<id>/streams`; the error says what `id` is when it is not one. */
async function streamsJob(session: ToolSession, id: string, signal: AbortSignal | undefined): Promise<AsyncJob> {
	const job = ownerJobs(session).find(item => item.id === id);
	if (!job) {
		const kind = runningAgentsOutsideJobs(session).some(agent => agent.id === id)
			? "an agent"
			: cfgLaunchEnabled.get(session.settings) &&
				  (await listServicesTolerant(session, signal)).services.some(service => service.key === id)
				? "a service"
				: undefined;
		if (kind) throw new Error(`${id} is ${kind}; it has no streams. Read proc://${id} for its output.`);
		const evicted = session.asyncJobManager?.getEvictedJob(id, { ownerId: session.getAgentId?.() ?? undefined });
		throw new Error(evicted ? `No streams kept: ${describeEvictedJob(evicted)}` : `Background job not found: ${id}`);
	}
	return job;
}

/** The `|` stages and redirected files recorded for a job without output sources. */
function pipeStreams(job: AsyncJob): PipeStreams {
	const streams = job.process?.streams;
	if (!streams)
		throw new Error(
			`proc://${job.id} has no streams: only bash jobs record their \`|\` stages and redirected files. Read proc://${job.id} for its output.`,
		);
	return streams;
}

/** In a worker, listing and paging cross the registry boundary. Don't return a recycled or transferred row. */
function assertStreamsRetained(session: ToolSession, job: AsyncJob): void {
	const current = session.asyncJobManager?.getJob(job.id);
	if (!current || current.generation !== job.generation || current.ownerId !== (session.getAgentId?.() ?? undefined)) {
		throw new Error(`Stream no longer owned or retained: proc://${job.id}/streams`);
	}
}

async function streamsResource(
	url: InternalUrl,
	session: ToolSession,
	id: string,
	stream: number | undefined,
	context?: ResolveContext,
): Promise<InternalResource> {
	const job = await streamsJob(session, id, context?.signal);
	if (job.outputs) {
		if (stream === undefined && context?.skipDirectoryListing) return textResource(url, "", undefined, true);
		const sources = await jobOutputSources(job);
		let result: InternalResource;
		if (stream === undefined) {
			const rows = sources.map(source => {
				const continuation =
					source.replacedBy === undefined ? "" : `; continued at ${jobStreamUri(id, source.replacedBy)}`;
				return `${source.uri} ${source.kind} ${source.open ? "open" : "closed"} ${source.lines} lines, ${formatBytes(source.bytes)} — ${source.label}${continuation}`;
			});
			result = textResource(url, rows.join("\n") || `${id} has no output streams.`, undefined, true);
		} else {
			const source = sources.find(item => item.id === stream);
			if (!source)
				throw new Error(`Stream not found: proc://${id}/streams/${stream}. List them with proc://${id}/streams.`);
			result = await streamPage(url, source, context);
		}
		assertStreamsRetained(session, job);
		return result;
	}
	const streams = pipeStreams(job);
	if (stream === undefined) {
		if (context?.skipDirectoryListing) return textResource(url, "", undefined, true);
		const rows = streams.list().map(info => {
			// Stage source spans lines (`for …; do …; done`); a row shows each on one line. A file's path stays whole.
			const producer = truncate(collapseCommand(info.producer), 80);
			const consumer = info.kind === "file" ? info.consumer : truncate(collapseCommand(info.consumer), 80);
			const state = info.kind === "file" ? "file" : info.open ? "open" : "closed";
			return `proc://${id}/streams/${info.id} ${state} ${formatBytes(info.total)} — ${producer} → ${consumer}`;
		});
		return textResource(
			url,
			rows.join("\n") ||
				`${id} has piped nothing between \`|\` stages and redirected nothing into a file yet. Read proc://${id} for its output.`,
			undefined,
			true,
		);
	}
	const chunk = streams.read(stream);
	if (!chunk)
		throw new Error(`Stream not found: proc://${id}/streams/${stream}. List them with proc://${id}/streams.`);
	const text = sanitizeText(new TextDecoder().decode(chunk.data).replace(/\r\n?/g, "\n"));
	return textResource(url, chunk.start > 0 ? `[first ${formatBytes(chunk.start)} no longer kept]\n${text}` : text);
}

/** Caller-visible background jobs and project services. Reads never acknowledge delivery. */
export class ProcProtocolHandler implements ProtocolHandler {
	readonly scheme = "proc";
	readonly spec: SchemeSpec = {
		backing: "device",
		selectors: "lines",
		immutable: true,
		write: {
			via: "handler",
			payload: "verbatim",
			scope: "workspace",
			tier: () => "exec",
			cancels: isKill,
		},
	};

	promptDoc(): string {
		return procPromptDoc.trim();
	}

	promptReference(): string {
		return procReferenceDoc.trim();
	}

	/**
	 * A project service's output log. Jobs and running agents have no log file,
	 * so their URLs (and the listing) locate to null without contacting the daemon;
	 * an id the daemon has no service for locates to null too.
	 */
	async locate(url: InternalUrl, context?: ResolveContext, options?: LocateOptions): Promise<string | null> {
		const session = context?.session;
		if (!session) throw new Error("proc:// requires a tool session");
		const { id, action } = target(url);
		if (!id || action !== "stdin" || !cfgLaunchEnabled.get(session.settings)) return null;
		if (ownerJobs(session).some(job => job.id === id)) return null;
		if (runningAgentsOutsideJobs(session).some(agent => agent.id === id)) return null;
		const logPath = await serviceLogPath(session, id);
		if (!logPath) return null;
		return options?.create || (await Bun.file(logPath).exists()) ? logPath : null;
	}

	async readDirectory(url: InternalUrl, context?: ResolveContext): Promise<ShellFsDirEntry[]> {
		const session = context?.session;
		if (!session) throw new Error("proc:// requires a tool session");
		const procTarget = target(url);
		const { id } = procTarget;
		if (procTarget.action === "streams" && procTarget.stream === undefined) {
			const job = await streamsJob(session, id, context?.signal);
			let streams: readonly { id: number }[];
			if (job.outputs) {
				streams = await jobOutputSources(job);
				assertStreamsRetained(session, job);
			} else streams = pipeStreams(job).list();
			return streams.map(info => ({ name: String(info.id), fileType: ShellFsFileType.File }));
		}
		if (id || procTarget.action !== "stdin") throw new Error(`Not a directory: ${url.rawHref ?? url.href}`);

		const names = new Map<string, "job" | "other">();
		for (const job of ownerJobs(session)) names.set(job.id, "job");
		for (const agent of runningAgentsOutsideJobs(session)) {
			if (!names.has(agent.id)) names.set(agent.id, "other");
		}
		if (cfgLaunchEnabled.get(session.settings)) {
			const { services } = await listServicesTolerant(session, context?.signal);
			for (const { key } of services) {
				// Only an exact job/service collision makes the bare URL ambiguous.
				if (names.get(key) === "job") names.delete(key);
				else names.set(key, "other");
			}
		}
		return Array.from(names.keys(), name => ({ name, fileType: ShellFsFileType.File }));
	}

	async resolve(url: InternalUrl, context?: ResolveContext): Promise<InternalResource> {
		const session = context?.session;
		if (!session) throw new Error("proc:// requires a tool session");
		const procTarget = target(url);
		const { id } = procTarget;
		if (procTarget.action === "streams") return streamsResource(url, session, id, procTarget.stream, context);
		if (procTarget.action !== "stdin") throw new Error(writeOnlyError(id || "<id>", procTarget.action));
		if (!id && context?.skipDirectoryListing) return textResource(url, "", undefined, true);
		const jobs = ownerJobs(session);
		// Jobs and agents are in-process; a hung daemon must not hide them.
		const { services, error: servicesError } = cfgLaunchEnabled.get(session.settings)
			? await listServicesTolerant(session, context?.signal)
			: { services: [], error: undefined };
		if (!id) {
			const now = Date.now();
			const withWait = procWaits(session);
			const snapshots = snapshotJobs(session, jobs).map(withWait);
			const agents = runningAgentsOutsideJobs(session).map(withWait);
			const rows = [
				...jobs.map((job, index) => {
					const duration =
						job.endTime === undefined
							? `up ${formatDuration(now - job.startTime)}`
							: `in ${formatDuration(job.endTime - job.startTime)}`;
					const progress = runningTaskProgressSuffix(snapshots[index], { duration: false });
					const intent = job.intent ? `${job.intent} — ` : "";
					const waiting = snapshots[index].waiting;
					return `${job.id} [${job.type}] ${jobState(job)} ${duration} — ${waiting ? `${waiting} — ` : ""}${intent}${job.label.replace(/\s+/g, " ")}${progress}`;
				}),
				...agents.map(
					agent =>
						`${agent.id} [task] running up ${formatDuration(agent.ageMs)} — ${agent.waiting ?? agent.activity ?? "agent"}${agentStaleNote(agent)}`,
				),
				...services.map(service => serviceStatus(service)),
				...(servicesError ? [`Services unavailable (daemon): ${servicesError}`] : []),
			];
			return textResource(url, rows.join("\n") || "No background jobs or services.", undefined, true, {
				jobs: snapshots,
				agents,
				daemons: services,
			});
		}
		const service = services.find(item => item.key === id);
		const job = jobs.find(item => item.id === id) ?? (service ? undefined : runningJobOfAgent(jobs, id));
		if (job && service) throw new Error(`proc://${id} is ambiguous: both job ${id} and service ${id} exist.`);
		if (service) {
			const header = `${serviceStatus(service)}\nready=${service.readyAt !== undefined || service.state === "ready" || service.state === "running"} mode=${serviceMode(service)}${service.exitCode === undefined ? "" : ` exit=${service.exitCode}`}`;
			const sourcePath = serviceUnitLogPath(service);
			const logs = await serviceLogsWithRows(session, id, context?.signal);
			return textResource(
				url,
				`${header}${logs.text ? `\n${logs.text}` : ""}`,
				(await Bun.file(sourcePath).exists()) ? sourcePath : undefined,
				undefined,
				{ daemon: service, log: logs.text, ...("terminalRows" in logs ? { terminalRows: logs.terminalRows } : {}) },
			);
		}
		if (job) {
			const snapshot = procWaits(session)(snapshotJobs(session, [job])[0]);
			const lines = [
				`${job.id} [${job.type}] — ${jobState(job)} — ${snapshot.waiting ? `${snapshot.waiting} — ` : ""}${job.intent ? `${job.intent} — ` : ""}${job.label}${runningTaskProgressSuffix(snapshot, { duration: true })}`,
			];
			if (job.resultText) lines.push(job.resultText);
			if (job.errorText) lines.push(`Error: ${job.errorText}`);
			if (job.status === "running") {
				const details = job.latestDetails;
				if (typeof details?.output === "string") lines.push(details.output);
				if (job.type === "task") lines.push(`agent://${job.agentId ?? job.id}`);
				const artifact = details?.meta?.truncation?.artifactId;
				if (artifact) lines.push(spillUrl(artifact));
			} else if (job.type === "task") {
				const agentId = job.agentId ?? job.id;
				const successor = runningJobOfAgent(jobs, agentId);
				if (successor) lines.push(`${agentId} is running again as job ${successor.id} (proc://${successor.id})`);
			}
			return textResource(url, lines.join("\n"), undefined, false, {
				job: snapshot,
				log: lines.slice(1).join("\n"),
			});
		}
		const running = runningAgentsOutsideJobs(session).find(item => item.id === id);
		if (running) {
			const agent = procWaits(session)(running);
			return textResource(
				url,
				`${agent.id} [task] — running — ${agent.waiting ?? agent.activity ?? "agent"}${agentStaleNote(agent)}\nhistory://${agent.id}`,
				undefined,
				false,
				{ agents: [agent] },
			);
		}
		const evicted = session.asyncJobManager?.getEvictedJob(id, { ownerId: session.getAgentId?.() ?? undefined });
		if (evicted) return textResource(url, describeEvictedJob(evicted));
		if (servicesError)
			throw new Error(`Background job or service not found: ${id} (services unavailable: ${servicesError})`);
		throw new Error(`Background job or service not found: ${id}`);
	}

	async write(url: InternalUrl, content: string, context?: WriteContext): Promise<InternalWriteResult> {
		const session = context?.session;
		if (!session) throw new Error("proc:// requires a tool session");
		const { id, action } = target(url);
		if (action === "streams") throw new Error(`proc://${id}/streams is read-only`);
		if (!id)
			throw new Error(
				"Write requires proc://<service> for stdin, proc://<id>/kill, or proc://<service>/mode; stdin and modes are services-only.",
			);
		const ownerId = session.getAgentId?.() ?? undefined;
		// Stamped before the daemon lookup below: a job that settles while that
		// await runs finished during this call, and the kill snapshot must say so
		// rather than calling the result genuinely late (#16052 review).
		const callStartedAt = Date.now();
		const manager = session.asyncJobManager;
		const settledAtEntry = manager ? settledJobIds(manager, ownerId) : undefined;
		const jobs = ownerJobs(session);
		const exactJob = jobs.find(item => item.id === id);
		const agentJob = exactJob ? undefined : runningJobOfAgent(jobs, id);
		const agent = runningAgentsOutsideJobs(session).find(item => item.id === id);
		let service: UnitSnapshot | undefined;
		if (cfgLaunchEnabled.get(session.settings)) {
			try {
				service = await findService(session, id, context?.signal);
			} catch (error) {
				// Killing an in-process job or agent needs no daemon. Skipping the
				// lookup only loses the job/service collision check, which cannot be
				// answered while the daemon is down anyway.
				if (context?.signal?.aborted || action !== "kill" || !(exactJob || agentJob || agent)) throw error;
				logger.warn("Daemon lookup failed; cancelling in-process target", {
					id,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
		// A service named like an agent wins over that agent's suffixed turn job.
		const job = exactJob ?? (service ? undefined : agentJob);
		if ((job || agent) && service)
			throw new Error(`proc://${id} is ambiguous: both job ${id} and service ${id} exist.`);
		if ((job || agent) && !service && action !== "kill")
			throw new Error(
				`${id} is an in-process ${job ? "job" : "agent"}; stdin and persist/session/detached modes are services-only. Start long-lived work as a named service when it needs stdin or lifetime controls. To cancel, ${killCall(id)}.`,
			);
		if (action === "mode") {
			if (!service) throw new Error(`Service not found: ${id}`);
			// Trimmed so `echo persist > proc://<id>/mode` works like the bare word.
			const mode = content.trim();
			if (mode !== "persist" && mode !== "session" && mode !== "detached")
				throw new Error("Service mode must be persist, session, or detached");
			const updated = await modeService(session, id, mode, context?.signal);
			return {
				content: [{ type: "text", text: `${serviceStatus(updated)}; mode=${mode}` }],
				details: { proc: { action: "mode", daemon: updated, mode }, touchesNoFiles: true },
			};
		}
		if (action === "stdin") {
			if (!service) throw new Error(`Service not found: ${id}`);
			const updated = await sendService(session, id, content, context?.signal);
			return {
				content: [{ type: "text", text: `Sent input to ${serviceStatus(updated)}` }],
				details: { proc: { action: "stdin", daemon: updated, input: content }, touchesNoFiles: true },
			};
		}
		if (service) {
			const updated = await stopService(session, id, context?.signal);
			return {
				content: [{ type: "text", text: `Stopped ${serviceStatus(updated)}` }],
				details: { proc: { action: "stop", daemon: updated } },
			};
		}
		if ((job || agent) && session.asyncJobManager) {
			const result = await executeCancel(session, session.asyncJobManager, ownerId, [job?.id ?? id], {
				startedAtMs: callStartedAt,
				settledAtEntry,
			});
			return { content: result.content, details: { proc: result.details } };
		}
		if (agent) {
			const outcome = await cancelAgentRegistration(session, ownerId, id, AGENT_KILL_LABEL);
			return {
				content: [{ type: "text", text: outcome.message }],
				details: { proc: { op: "cancel", jobs: [], cancelled: [{ id, status: outcome.status }] } },
			};
		}
		const evicted = manager?.getEvictedJob(id, { ownerId });
		if (evicted) {
			return {
				content: [{ type: "text", text: `Nothing to cancel: ${describeEvictedJob(evicted)}` }],
				details: { proc: { op: "cancel", jobs: [], cancelled: [{ id, status: "already_completed" }] } },
			};
		}
		throw new Error(`Background job or service not found: ${id}`);
	}
}
