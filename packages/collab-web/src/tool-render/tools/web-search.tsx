/** `web_search` — provider-backed web search with synthesized answer and sources. */
import type { ReactNode } from "react";
import { Badge, Badges, InvalidArg, Kv, KvGrid, Note, ResultText, Row } from "../parts";
import type { ToolRenderer, ToolRenderProps } from "../types";
import { detailsRecord, isRecord, normalizeWs, num, replaceTabs, resultTextOf, str, truncate } from "../util";

const ROUTE_LABELS: Record<string, string> = {
	api: "Direct API",
	stencil: "Stencil Cloud",
	"public-mcp": "Public MCP",
};

function getDomain(url: string): string {
	try {
		return new URL(url).hostname.replace(/^www\./, "");
	} catch {
		return "";
	}
}

function formatAge(seconds: unknown): string {
	const s = num(seconds);
	if (s === null || s < 0) return "";
	const m = Math.floor(s / 60);
	if (m < 60) return `${m}m ago`;
	const h = Math.floor(m / 60);
	if (h < 24) return `${h}h ago`;
	const d = Math.floor(h / 24);
	if (d < 365) return `${d}d ago`;
	return `${Math.floor(d / 365)}y ago`;
}

/** Most excerpt lines shown under a source when the provider returned no synthesized answer. */
const EXCERPT_LINES = 3;
/** Longest excerpt line, in characters. */
const EXCERPT_LINE_CHARS = 160;

/**
 * A source's page excerpt as display lines: tabs expanded, whitespace runs
 * collapsed, lines without a letter or digit (blank lines, code fences, rules)
 * dropped, capped at {@link EXCERPT_LINES} lines of {@link EXCERPT_LINE_CHARS}.
 */
function excerptLines(snippet: unknown): string[] {
	const text = str(snippet);
	if (!text) return [];
	const lines: string[] = [];
	for (const raw of text.split(/\r?\n/)) {
		const line = normalizeWs(replaceTabs(raw));
		if (!/[\p{L}\p{N}]/u.test(line)) continue;
		lines.push(truncate(line, EXCERPT_LINE_CHARS));
		if (lines.length === EXCERPT_LINES) break;
	}
	return lines;
}

function Summary({ args }: ToolRenderProps): ReactNode {
	const query = str(args.query);
	const recency = str(args.recency);
	return (
		<>
			{query === null ? (
				<InvalidArg what="query" />
			) : (
				<span className="tv-pattern">{truncate(normalizeWs(query), 80)}</span>
			)}
			{recency && <Badge>{recency}</Badge>}
		</>
	);
}

function SourceRow({
	source,
	index,
	excerpt,
}: {
	source: Record<string, unknown>;
	index: number;
	/** Show the source's page excerpt under it (no synthesized answer to read instead). */
	excerpt?: boolean;
}): ReactNode {
	const url = str(source.url) ?? "";
	const title = str(source.title)?.trim() || url || "Untitled";
	const domain = url ? getDomain(url) : "";
	const age = formatAge(source.ageSeconds) || (str(source.publishedDate) ?? "");
	const lines = excerpt ? excerptLines(source.snippet) : [];
	return (
		<Row k={String(index + 1)}>
			{url ? (
				<a href={url} rel="noreferrer" target="_blank">
					{title}
				</a>
			) : (
				title
			)}
			{domain && <span className="tv-faint"> ({domain})</span>}
			{age && <span className="tv-muted"> · {age}</span>}
			{lines.map((line, i) => (
				<span key={i} className="tv-excerpt">
					{line}
				</span>
			))}
		</Row>
	);
}

function Body({ args, result }: ToolRenderProps): ReactNode {
	const query = str(args.query);
	const recency = str(args.recency);
	const limit = num(args.limit);
	const numResults = num(args.num_search_results);

	const details = detailsRecord(result);
	const response = details && isRecord(details.response) ? details.response : null;
	const errorMsg = details ? str(details.error) : null;
	const provider = response ? str(response.provider) : null;
	const model = response ? str(response.model) : null;
	const authMode = response ? str(response.authMode) : null;
	const route = response ? str(response.route) : null;
	const sources: Record<string, unknown>[] =
		response && Array.isArray(response.sources) ? response.sources.filter(isRecord) : [];
	// Without a synthesized answer the result text is the model-facing numbered listing of these
	// same sources: show each source's excerpt in its row instead of that text.
	const answerless = response !== null && !str(response.answer)?.trim() && sources.length > 0;

	let providerInfo = model && provider ? `${model} @ ${provider}` : (model ?? provider ?? "");
	if (providerInfo && route) {
		providerInfo += ` (${Object.hasOwn(ROUTE_LABELS, route) ? ROUTE_LABELS[route] : route})`;
	} else if (providerInfo && authMode) {
		providerInfo += ` (${authMode === "oauth" ? "OAuth" : authMode === "api_key" ? "API" : authMode})`;
	}

	const usage = response && isRecord(response.usage) ? response.usage : null;
	const usageParts: string[] = [];
	if (usage) {
		const inTok = num(usage.inputTokens);
		const outTok = num(usage.outputTokens);
		const totalTok = num(usage.totalTokens);
		const searchReqs = num(usage.searchRequests);
		if (inTok !== null) usageParts.push(`in ${inTok}`);
		if (outTok !== null) usageParts.push(`out ${outTok}`);
		if (totalTok !== null) usageParts.push(`total ${totalTok}`);
		if (searchReqs !== null) usageParts.push(`search ${searchReqs}`);
	}

	return (
		<>
			<Badges
				items={[
					recency && `recency=${recency}`,
					limit !== null && `limit=${limit}`,
					numResults !== null && `results=${numResults}`,
					response && `${sources.length} source${sources.length === 1 ? "" : "s"}`,
				]}
			/>
			{(query !== null || providerInfo || usageParts.length > 0) && (
				<KvGrid>
					{query !== null && <Kv k="query">{query}</Kv>}
					{providerInfo && <Kv k="provider">{providerInfo}</Kv>}
					{usageParts.length > 0 && <Kv k="usage">{usageParts.join(" · ")}</Kv>}
				</KvGrid>
			)}
			{errorMsg && !resultTextOf(result) && <Note tone="err">{errorMsg}</Note>}
			{!answerless && <ResultText result={result} maxLines={14} lang="markdown" />}
			{sources.length > 0 && (
				<div className="tv-list">
					{sources.map((source, i) => (
						<SourceRow key={str(source.url) ?? i} source={source} index={i} excerpt={answerless} />
					))}
				</div>
			)}
		</>
	);
}

export const webSearchRenderer: ToolRenderer = { Summary, Body };
