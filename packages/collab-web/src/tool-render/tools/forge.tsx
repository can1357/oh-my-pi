/** Shared rendering for the code-forge CLI tools (`github`, `gitlab`): op summary, args, CI logs, checkouts, details. */
import type { ReactNode } from "react";
import { Badge, InvalidArg, Kv, KvGrid, Note, Output, ResultText, Row } from "../parts";
import type { ToolRenderer, ToolRenderProps } from "../types";
import { detailsRecord, isRecord, normalizeWs, num, shortenPath, str, truncate } from "../util";

type Args = Record<string, unknown>;

/** First 7 hex digits of a full commit sha; anything shorter or non-hex passes through. */
export function shortSha(sha: string): string {
	return /^[0-9a-f]{12,}$/i.test(sha) ? sha.slice(0, 7) : sha;
}

/** One PR/MR reference or a list of them, each shortened by `toId`; lists past three collapse to `+N more`. */
/**
 * A forge reference (a bare number matching `direct`, a URL matching `url`, or a branch name) as
 * `<sigil><number>`, else the truncated literal; null when blank.
 */
export function forgeRefId(value: string, sigil: "#" | "!", direct: RegExp, url: RegExp): string | null {
	const trimmed = value.trim();
	if (!trimmed) return null;
	const match = direct.exec(trimmed) ?? url.exec(trimmed);
	if (match) return `${sigil}${match[1]}`;
	return truncate(trimmed, 40);
}

/** CI job rows with a waiting placeholder while none exist yet; `renderJob` draws one job's row content. */
export function CiJobRows({
	jobs,
	waiting,
	renderJob,
}: {
	jobs: readonly unknown[];
	waiting: string;
	renderJob: (job: Args) => ReactNode;
}): ReactNode {
	return (
		<>
			{jobs.length === 0 && (
				<Row>
					<span className="tv-faint">{waiting}</span>
				</Row>
			)}
			{jobs.map((job, index) => (isRecord(job) ? <Row key={num(job.id) ?? index}>{renderJob(job)}</Row> : null))}
		</>
	);
}

export function formatIdList(value: unknown, toId: (value: string) => string | null): string | null {
	if (typeof value === "string") return toId(value);
	if (!Array.isArray(value)) return null;
	const parts: string[] = [];
	for (const item of value) {
		if (typeof item !== "string") continue;
		const id = toId(item);
		if (id) parts.push(id);
	}
	if (parts.length === 0) return null;
	if (parts.length > 3) return `${parts.slice(0, 3).join(", ")}, +${parts.length - 3} more`;
	return parts.join(", ");
}

/** Summary fragment: a primary value (pattern-styled for search queries) followed by a muted one. */
export function SalientPair({
	primary,
	muted,
	pattern,
}: {
	primary: string | null;
	muted: string | null;
	pattern?: boolean;
}): ReactNode {
	return (
		<>
			{primary && <span className={pattern ? "tv-pattern" : undefined}>{primary}</span>}
			{muted && <span className="tv-muted">{muted}</span>}
		</>
	);
}

/** Summary fragment for `search_*` ops: the truncated query, then the repo. */
export function SearchSalient({ args, repo }: { args: Args; repo: string | null }): ReactNode {
	const query = str(args.query);
	return <SalientPair primary={query && truncate(normalizeWs(query), 60)} muted={repo} pattern />;
}

/** Summary fragment for PR/MR creation: the title, or a note that it is filled from commits. */
export function CreateSalient({ args }: { args: Args }): ReactNode {
	const title = str(args.title);
	if (title) return <span>{truncate(normalizeWs(title), 60)}</span>;
	return args.fill === true ? <span className="tv-muted">fill from commits</span> : null;
}

function argValue(value: unknown): ReactNode {
	if (typeof value === "string") return value;
	if (typeof value === "number" || typeof value === "boolean") return String(value);
	if (Array.isArray(value)) {
		const parts: string[] = [];
		for (const item of value) {
			if (typeof item === "string" || typeof item === "number") parts.push(String(item));
		}
		return parts.join(", ");
	}
	return <InvalidArg />;
}

function ArgsGrid({ args }: { args: Args }): ReactNode {
	const rows: ReactNode[] = [];
	for (const key in args) {
		if (key === "op" || key === "body") continue;
		const value = args[key];
		if (value === undefined || value === null) continue;
		rows.push(
			<Kv k={key} key={key}>
				{argValue(value)}
			</Kv>,
		);
	}
	return rows.length > 0 ? <KvGrid>{rows}</KvGrid> : null;
}

/** Badge tone for a CI run or pipeline: a settled `conclusion` decides ok/err, an in-flight `status` warns. */
export function ciTone(
	conclusion: string | null,
	status: string | null,
	statuses: { success: Record<string, true>; failure: Record<string, true>; running: Record<string, true> },
): "ok" | "err" | "warn" | undefined {
	if (conclusion && statuses.success[conclusion]) return "ok";
	if (conclusion && statuses.failure[conclusion]) return "err";
	if (status && statuses.running[status]) return "warn";
	return undefined;
}

/** A failed CI job's log tail, or a warning when the tail could not be fetched. */
export function FailedLogTail({ title, entry }: { title: string; entry: Args }): ReactNode {
	const tail = str(entry.tail);
	if (!tail || entry.available === false) return <Note tone="warn">{title}: log tail unavailable</Note>;
	return <Output text={tail} maxLines={12} error title={title} />;
}

/** What differs between the forge renderers; everything else in {@link createForgeRenderer} is shared. */
export interface ForgeRendererSpec {
	/** Summary fragment after the op badge. */
	Salient: (props: { args: Args }) => ReactNode;
	/** Body view of the `details.watch` CI record. */
	WatchView: (props: { watch: Args }) => ReactNode;
	/** Checkout rows: the details field holding the PR/MR number, its display prefix and fallback label. */
	checkout: { idKey: string; prefix: string; label: string };
	/** Scalar `details` fields listed in the details grid, in order. */
	detailKeys: readonly string[];
	/** Extra details-grid rows placed between the scalar fields and the failed jobs. */
	extraDetailRows?: (details: Args) => ReactNode[];
}

/** Builds a forge CLI tool renderer: op-badge summary, args grid, body text, CI watch, checkouts and details. */
export function createForgeRenderer(spec: ForgeRendererSpec): ToolRenderer {
	const { Salient, WatchView, checkout } = spec;

	function Summary(props: ToolRenderProps): ReactNode {
		const op = str(props.args.op);
		return (
			<>
				{op ? <Badge tone="accent">{op}</Badge> : <Badge tone="warn">no op</Badge>} <Salient args={props.args} />
			</>
		);
	}

	function CheckoutRows({ checkouts }: { checkouts: readonly unknown[] }): ReactNode {
		return (
			<div className="tv-list">
				{checkouts.map((entry, index) => {
					if (!isRecord(entry)) return null;
					const id = num(entry[checkout.idKey]);
					const worktree = str(entry.worktreePath);
					return (
						<Row k={id !== null ? `${checkout.prefix}${id}` : checkout.label} key={id ?? index}>
							<span>{str(entry.branch) ?? ""}</span>
							{worktree && <span className="tv-muted"> {shortenPath(worktree)}</span>}
							{entry.reused === true && <Badge>reused</Badge>}
						</Row>
					);
				})}
			</div>
		);
	}

	function DetailsGrid({ details }: { details: Args }): ReactNode {
		const rows: ReactNode[] = [];
		for (const key of spec.detailKeys) {
			const value = details[key];
			if (typeof value === "number") {
				rows.push(
					<Kv k={key} key={key}>
						{String(value)}
					</Kv>,
				);
			} else if (typeof value === "string" && value) {
				const text = key === "worktreePath" ? shortenPath(value) : key === "headSha" ? shortSha(value) : value;
				rows.push(
					<Kv k={key} key={key}>
						{text}
					</Kv>,
				);
			}
		}
		if (spec.extraDetailRows) rows.push(...spec.extraDetailRows(details));
		if (Array.isArray(details.failedJobs)) {
			const jobs: string[] = [];
			for (const job of details.failedJobs) {
				if (typeof job === "string") jobs.push(job);
			}
			if (jobs.length > 0) {
				rows.push(
					<Kv k="failedJobs" key="failedJobs">
						<span className="tv-err-text">{jobs.join(", ")}</span>
					</Kv>,
				);
			}
		}
		return rows.length > 0 ? <KvGrid>{rows}</KvGrid> : null;
	}

	function Body({ args, result }: ToolRenderProps): ReactNode {
		const details = detailsRecord(result);
		const watch = details && isRecord(details.watch) ? details.watch : null;
		const checkouts = details && Array.isArray(details.checkouts) ? details.checkouts : null;
		const bodyText = str(args.body);
		return (
			<>
				<ArgsGrid args={args} />
				{bodyText && <Output text={bodyText} maxLines={8} title="body" />}
				{watch && <WatchView watch={watch} />}
				{checkouts && checkouts.length > 0 && <CheckoutRows checkouts={checkouts} />}
				{details && !watch && <DetailsGrid details={details} />}
				<ResultText result={result} maxLines={12} lang="markdown" />
			</>
		);
	}

	return { Summary, Body };
}
