/**
 * `generate_media` — an image request's structured prompt plus the produced image(s); speech requests and
 * calls on hosted models (`op` run, models, …) use the generic view. Also draws `generate_image` calls from
 * saved sessions, whose images travel in `details.images` and are merged into the result before thumbnailing.
 */
import type { ReactNode } from "react";
import { genericRenderer } from "../generic";
import { Badge, Badges, InvalidArg, Kv, KvGrid, Note, PathText, ResultImages, ResultText, Row } from "../parts";
import type { ToolRenderer, ToolRenderProps, ToolResultBlock, ToolResultLike } from "../types";
import { detailsRecord, isRecord, normalizeWs, resultImagesOf, str, truncate } from "../util";

/** Result with `details.images` (`{data, mimeType}[]`) appended as image blocks. */
function withDetailImages(result: ToolResultLike | undefined): ToolResultLike | undefined {
	const details = detailsRecord(result);
	if (!result || !details || !Array.isArray(details.images)) return result;
	const extra: ToolResultBlock[] = [];
	for (const img of details.images) {
		if (isRecord(img) && typeof img.data === "string" && typeof img.mimeType === "string") {
			extra.push({ type: "image", data: img.data, mimeType: img.mimeType });
		}
	}
	if (extra.length === 0) return result;
	return { content: [...result.content, ...extra], details: result.details, isError: result.isError };
}

/** Whether a call requests an image. A tool with a single operation has no `op`: a speech request then has `text` alone. */
function isImageCall(args: Record<string, unknown>): boolean {
	return args.op === undefined ? args.subject !== undefined || args.text === undefined : args.op === "image";
}

function Summary(props: ToolRenderProps): ReactNode {
	const { args } = props;
	if (!isImageCall(args)) return <genericRenderer.Summary {...props} />;
	const subject = str(args.subject);
	const aspect = str(args.aspect_ratio);
	const changes = Array.isArray(args.changes) ? args.changes.length : 0;
	return (
		<>
			{subject ? (
				<span>{truncate(normalizeWs(subject), 80)}</span>
			) : (
				args.subject !== undefined && <InvalidArg what="subject" />
			)}{" "}
			{aspect && <Badge>{aspect}</Badge>}
			{changes > 0 && <Badge tone="accent">edit ×{changes}</Badge>}
		</>
	);
}

const PROMPT_FIELDS = [
	["subject", "subject"],
	["action", "action"],
	["scene", "scene"],
	["composition", "composition"],
	["lighting", "lighting"],
	["style", "style"],
	["text", "text"],
	["aspect_ratio", "aspect"],
	["image_size", "size"],
] as const;

function Body(props: ToolRenderProps): ReactNode {
	const { args, result } = props;
	if (!isImageCall(args) && genericRenderer.Body) return <genericRenderer.Body {...props} />;
	const changes = Array.isArray(args.changes) ? args.changes : null;
	// `generate_image` called its reference images `input`.
	const images = args.images ?? args.input;
	const inputs = Array.isArray(images) ? images : null;
	const details = detailsRecord(result);
	const provider = str(details?.provider);
	const model = str(details?.model);
	const revised = str(details?.revisedPrompt);
	const paths: string[] = [];
	if (details && Array.isArray(details.imagePaths)) {
		for (const p of details.imagePaths) {
			if (typeof p === "string") paths.push(p);
		}
	}
	const merged = withDetailImages(result);
	const hasImages = resultImagesOf(merged).length > 0;
	return (
		<>
			<KvGrid>
				{PROMPT_FIELDS.map(([arg, label]) => {
					const value = args[arg];
					return (
						<Kv key={arg} k={label}>
							{value === undefined ? null : (str(value) ?? <InvalidArg what={label} />)}
						</Kv>
					);
				})}
			</KvGrid>
			{changes && changes.length > 0 && (
				<div className="tv-list">
					{changes.map((change, i) => (
						<Row key={i} k={i === 0 ? "changes" : undefined}>
							{typeof change === "string" ? change : <InvalidArg what="change" />}
						</Row>
					))}
				</div>
			)}
			{inputs && inputs.length > 0 && (
				<div className="tv-list">
					{inputs.map((input, i) => {
						const path = isRecord(input) ? str(input.path) : null;
						const mime = isRecord(input) ? str(input.mime_type) : null;
						return (
							<Row key={i} k={i === 0 ? "input" : undefined}>
								{!isRecord(input) ? (
									<InvalidArg what="input" />
								) : path ? (
									<PathText path={path} />
								) : (
									`base64 image${mime ? ` (${mime})` : ""}`
								)}
							</Row>
						);
					})}
				</div>
			)}
			{(provider || model) && <Badges items={[provider, model]} />}
			{revised && <Note>revised: {truncate(revised, 400)}</Note>}
			<ResultImages result={merged} />
			{paths.length > 0 && (
				<div className="tv-list">
					{paths.map((p, i) => (
						<Row key={i} k={i === 0 ? "saved" : undefined}>
							<PathText path={p} />
						</Row>
					))}
				</div>
			)}
			{!hasImages && <ResultText result={result} maxLines={8} />}
		</>
	);
}

export const generateMediaRenderer: ToolRenderer = { Summary, Body };
