import { escapeXmlAttribute, escapeXmlText, formatDuration, prompt } from "@oh-my-pi/pi-utils";
import waitTailTemplate from "../prompts/tools/wait-tail.md" with { type: "text" };
import { truncateToWidth } from "../utils/text-width";
import type { AsyncJob, AsyncJobManagerApi } from "./job-manager";
import { jobOutputSources, primaryOutputSource } from "./job-output";

export const TAIL_LIMITS = { linesPerJob: 11, linesPerWait: 110, bytesPerWait: 32 * 1024, columns: 240 } as const;

export interface TailCursorKey {
	readonly readerId: string;
	readonly jobId: string;
	readonly generation: number;
	readonly streamId: number;
}
export interface TailPick {
	readonly key: TailCursorKey;
	readonly uri: string;
	readonly from: number;
	readonly lines: readonly string[];
	readonly endLine: number;
}
export interface TailReservation {
	readonly readerId: string;
	readonly picks: readonly TailPick[];
}
export interface TailSession {
	readonly readerId: string;
	commit(picks: readonly TailPick[]): void;
	release(): void;
}
interface JobCursor {
	generation: number;
	streams: Map<number, number>;
}
export class TailCursorStore {
	readonly #readers = new Map<string, Map<string, JobCursor>>();
	readonly #locks = new Map<string, Promise<void>>();

	constructor(private readonly manager?: AsyncJobManagerApi) {}

	consumed({ readerId, jobId, generation, streamId }: TailCursorKey): number {
		const cursor = this.#readers.get(readerId)?.get(jobId);
		return cursor?.generation === generation ? (cursor.streams.get(streamId) ?? 0) : 0;
	}

	async reserve(readerId: string): Promise<TailSession> {
		const previous = this.#locks.get(readerId);
		const lock = Promise.withResolvers<void>();
		this.#locks.set(readerId, lock.promise);
		if (previous) await previous;
		let active = true;
		const release = () => {
			active = false;
			if (this.#locks.get(readerId) === lock.promise) this.#locks.delete(readerId);
			lock.resolve();
		};
		try {
			if (this.manager) {
				for (const [reader, jobs] of this.#readers) {
					for (const [id, cursor] of jobs)
						if (this.manager.getJob(id)?.generation !== cursor.generation) jobs.delete(id);
					if (!jobs.size && !this.#locks.has(reader)) this.#readers.delete(reader);
				}
			}
			let state = this.#readers.get(readerId);
			if (!state) this.#readers.set(readerId, (state = new Map()));
			return {
				readerId,
				release,
				commit: picks => {
					if (!active) return;
					try {
						for (const { key, endLine } of picks) {
							if (key.readerId !== readerId) continue;
							let job = state.get(key.jobId);
							if (job?.generation !== key.generation)
								state.set(key.jobId, (job = { generation: key.generation, streams: new Map() }));
							job.streams.set(key.streamId, Math.max(job.streams.get(key.streamId) ?? 0, endLine));
						}
					} finally {
						release();
					}
				},
			};
		} catch (error) {
			release();
			throw error;
		}
	}

	forgetJob(jobId: string, generation: number): void {
		for (const jobs of this.#readers.values()) if (jobs.get(jobId)?.generation === generation) jobs.delete(jobId);
	}
	forgetReader(readerId: string): void {
		this.#readers.delete(readerId);
	}
}

export function tailCursors(manager: AsyncJobManagerApi): TailCursorStore {
	return manager.tailCursors;
}

export interface ElapsedJobTail {
	readonly jobId: string;
	readonly block?: string;
	readonly quietText?: string;
	readonly alsoNew?: string;
	readonly lastOutputAt?: number;
}
export interface ElapsedTails {
	readonly picks: readonly TailPick[];
	readonly session: TailSession;
	readonly jobs: readonly ElapsedJobTail[];
}

export async function collectElapsedTails(
	store: TailCursorStore,
	readerId: string,
	jobs: readonly AsyncJob[],
	now: number,
	options?: { signal?: AbortSignal },
): Promise<ElapsedTails> {
	const session = await store.reserve(readerId);
	const signal = options?.signal;
	try {
		signal?.throwIfAborted();
		signal?.addEventListener("abort", session.release, { once: true });
		let linesLeft: number = TAIL_LIMITS.linesPerWait;
		let bytesLeft: number = TAIL_LIMITS.bytesPerWait;
		const picks: TailPick[] = [];
		const rows: ElapsedJobTail[] = [];
		for (const job of jobs) {
			if (job.status !== "running") continue;
			const jobId = job.id;
			const key = (streamId: number) => ({ readerId, jobId, generation: job.generation, streamId });
			const after = (id: number) => store.consumed(key(id));
			const sources = job.type === "bash" || job.type === "eval" ? await jobOutputSources(job) : [];
			signal?.throwIfAborted();
			const source = primaryOutputSource(sources, after);
			const others: string[] = [];
			const nonBinaryOthers: string[] = [];
			let modified: number | undefined;
			let hadOutput = false;
			let partial = false;
			for (const item of sources) {
				if (item.bytes > 0 || item.partial) {
					hadOutput = true;
					if (item.modified !== undefined) modified = Math.max(modified ?? item.modified, item.modified);
				}
				partial ||= item.partial && !item.binary;
				if (item.binary) others.push(`${escapeXmlText(item.uri)} (binary output omitted)`);
				else if (item !== source && item.lines > after(item.id)) {
					const entry = `${escapeXmlText(item.uri)} (+${item.lines - after(item.id)} lines)`;
					others.push(entry);
					nonBinaryOthers.push(entry);
				}
			}
			const row = {
				jobId,
				lastOutputAt: modified,
				alsoNew: others.length ? `also new: ${others.join(", ")}` : undefined,
			};
			if (!source) {
				const age =
					modified !== undefined ? `; last output ${formatDuration(Math.max(0, now - modified))} ago` : "";
				const binary = sources.filter(item => item.binary);
				const quietText = partial
					? `partial line pending${age}`
					: binary.length
						? `binary output omitted; read ${binary.map(item => escapeXmlText(item.uri)).join(", ")}`
						: hadOutput
							? `no new complete lines${age}`
							: "no output since launch";
				const alsoNew =
					partial || !binary.length
						? row.alsoNew
						: nonBinaryOthers.length
							? `also new: ${nonBinaryOthers.join(", ")}`
							: undefined;
				rows.push({ ...row, quietText, alsoNew });
				continue;
			}
			const consumed = after(source.id);
			const max = Math.min(TAIL_LIMITS.linesPerJob, linesLeft, source.lines - consumed);
			const budgetNotice = `tail budget exhausted; read ${escapeXmlText(source.uri)}`;
			if (!max || bytesLeft <= 0) {
				rows.push({ ...row, quietText: budgetNotice });
				continue;
			}
			let page = await source.readLines(consumed + 1, max, { newest: true });
			// Bytes produced during the native read belong to the next snapshot.
			if (page && page.from + page.lines.length - 1 > source.lines) {
				const from = Math.max(consumed + 1, source.lines - max + 1, page.firstKeptLine);
				page = from <= source.lines ? await source.readLines(from, source.lines - from + 1) : undefined;
			}
			signal?.throwIfAborted();
			if (!page || !page.lines.length || page.from > source.lines) {
				rows.push({
					...row,
					quietText: `${page?.binary ? "binary output omitted" : "new lines no longer available"}; read ${escapeXmlText(source.uri)}`,
				});
				continue;
			}
			let first = Math.min(page.lines.length, source.lines - page.from + 1);
			const endLine = page.from + first - 1;
			const lines: string[] = [];
			while (first > 0) {
				const raw = page.lines[first - 1];
				const line = escapeXmlText(
					truncateToWidth(page.clipped.includes(page.from + first - 1) ? `${raw}…` : raw, TAIL_LIMITS.columns),
				);
				const bytes = Buffer.byteLength(line) + Number(lines.length > 0);
				if (bytes > bytesLeft) break;
				bytesLeft -= bytes;
				lines.push(line);
				first--;
			}
			if (!lines.length) {
				rows.push({ ...row, quietText: budgetNotice });
				continue;
			}
			lines.reverse();
			linesLeft -= lines.length;
			const from = page.from + first;
			picks.push({ key: key(source.id), uri: source.uri, from, lines, endLine });
			// A standalone template variable trims its edge blank lines. Interpolate inline with its delimiters.
			rows.push({
				...row,
				block: prompt.render(waitTailTemplate, {
					src: escapeXmlAttribute(source.uri),
					offset: from,
					lines: `\n${lines.join("\n")}\n`,
				}),
			});
		}
		return { session, picks, jobs: rows };
	} catch (error) {
		session.release();
		throw error;
	} finally {
		signal?.removeEventListener("abort", session.release);
	}
}

/** A terminal result is separate from the elapsed cursor: never change the canonical tail or advance it here. */
export function unseenTerminalOutput(
	job: AsyncJob,
	readerId: string,
	manager?: AsyncJobManagerApi,
): string | undefined {
	const tail = job.resultTail;
	if (job.origin !== "shellChild" || !tail) return undefined;
	const consumed = manager
		? tailCursors(manager).consumed({ readerId, jobId: job.id, generation: job.generation, streamId: tail.streamId })
		: 0;
	const lines = tail.lines
		.slice(Math.max(0, consumed + 1 - tail.from))
		.map(line => escapeXmlText(truncateToWidth(line, TAIL_LIMITS.columns)));
	if (tail.fragment) lines.push(escapeXmlText(truncateToWidth(tail.fragment, TAIL_LIMITS.columns)));
	lines.push(`Output: ${escapeXmlText(tail.uri)}`);
	return lines.join("\n");
}
