/**
 * `generate_sound` — what was asked of the sound service, then its reply. The
 * audio stays on the host: the reply names the file it was saved to.
 */
import type { ReactNode } from "react";
import { Badge, InvalidArg, Kv, KvGrid, PathText, ResultText, Row } from "../parts";
import type { ToolRenderer, ToolRenderProps } from "../types";
import { isRecord, normalizeWs, num, str, truncate } from "../util";

function Summary({ args }: ToolRenderProps): ReactNode {
	const op = str(args.op);
	const subject = str(args.description) ?? str(args.query) ?? str(args.voice_id) ?? str(args.task_id);
	const seconds = num(args.seconds);
	return (
		<>
			{op && op !== "generate" && <Badge>{op}</Badge>} {subject && <span>{truncate(normalizeWs(subject), 80)}</span>}{" "}
			{seconds !== null && <Badge>{seconds} s</Badge>}
			{str(args.extend_path) && <Badge tone="accent">extend</Badge>}
		</>
	);
}

const TEXT_FIELDS = [
	["description", "description"],
	["query", "query"],
	["script", "script"],
	["voice_id", "voice"],
	["task_id", "task"],
	["language", "language"],
] as const;

const LIST_FIELDS = ["genres", "instruments", "keywords"] as const;

/** Timed rows of a clip: spoken lines hold `text`, sections a `description`. */
function Timeline({ rows, label, field }: { rows: unknown; label: string; field: string }): ReactNode {
	if (!Array.isArray(rows) || rows.length === 0) return null;
	return (
		<div className="tv-list">
			{rows.map((row, i) => {
				const text = isRecord(row) ? str(row[field]) : null;
				const start = isRecord(row) ? num(row.start) : null;
				const end = isRecord(row) ? num(row.end) : null;
				return (
					<Row key={i} k={i === 0 ? label : undefined}>
						{start !== null && end !== null && (
							<Badge>
								{start}–{end} s
							</Badge>
						)}{" "}
						{text ?? <InvalidArg what={label} />}
					</Row>
				);
			})}
		</div>
	);
}

function Body({ args, result }: ToolRenderProps): ReactNode {
	const extended = str(args.extend_path);
	return (
		<>
			<KvGrid>
				{TEXT_FIELDS.map(([arg, label]) => {
					const value = args[arg];
					return (
						<Kv key={arg} k={label}>
							{value === undefined ? null : (str(value) ?? <InvalidArg what={label} />)}
						</Kv>
					);
				})}
				{LIST_FIELDS.map(arg => {
					const value = args[arg];
					return (
						<Kv key={arg} k={arg}>
							{Array.isArray(value) && value.length > 0 ? value.map(String).join(", ") : null}
						</Kv>
					);
				})}
				<Kv k="extends">{extended && <PathText path={extended} />}</Kv>
			</KvGrid>
			<Timeline rows={args.transcript} label="transcript" field="text" />
			<Timeline rows={args.sections} label="sections" field="description" />
			<ResultText result={result} maxLines={12} />
		</>
	);
}

export const generateSoundRenderer: ToolRenderer = { Summary, Body };
