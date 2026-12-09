/** `read-url`: a pending status row, or a frame with the metadata and a content preview. */
import type { UiNode } from "@oh-my-pi/pi-tui";
import type { Block, PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { displayLines } from "@oh-my-pi/pi-tui/text/sanitize";
import { visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";
import { formatFullOutputReference } from "../../../tools/output-meta-format";
import type { ReadUrlTerm } from "../../tools/read-url";
import { webLink } from "./file-common";
import { edgePrefixWidth, expandHint, framedToolToggles, frameRows, outcomeBg, statusIcon, statusLine } from "./frame";
import { defineToolLook, isExpanded, toolProps } from "./look";

function paintReadUrl(node: UiNode, cx: PaintContext): Block {
	const props = toolProps(node);
	const term = props.term as Partial<ReadUrlTerm> | undefined;
	const theme = cx.theme;
	const width = cx.width;
	const foldable = props.collapsible === true || props.term?.foldable === true;
	const expanded = isExpanded(props);
	const description = term?.description ? webLink(cx, term.description, term.link) : undefined;
	if (!term || term.phase === "call") {
		const glyph = statusIcon(cx, "pending");
		const line = statusLine(theme, {
			glyph,
			title: "Read",
			...(description ? { description } : {}),
			...(term?.raw ? { meta: ["raw"] } : {}),
		});
		const rows = wrap(line, width);
		return {
			rows,
			...(foldable && rows.length > 0
				? {
						toggles: [{ row: 0, height: 1, col: 0, width: visibleWidth(`${glyph} `), node, collapsed: expanded }],
					}
				: {}),
		};
	}
	if (term.phase === "error") {
		const glyph = statusIcon(cx, "error");
		const rows = frameRows(theme, width, {
			head: statusLine(theme, {
				glyph,
				title: "Read",
				...(description ? { description } : {}),
			}),
			sections: [{ lines: displayLines(term.error ?? "").map(line => theme.fg("error", line)) }],
			border: "error",
			bg: outcomeBg("error"),
		});
		return {
			rows,
			...(foldable
				? {
						toggles: framedToolToggles(node, rows, {
							foldable,
							expanded,
							headWidth: edgePrefixWidth(theme, glyph),
						}),
					}
				: {}),
		};
	}
	const truncated = term.truncated === true;
	const muted = (text: string): string => theme.fg("muted", text);
	const metadata = [`${muted("Content-Type:")} ${term.contentType}`, `${muted("Method:")} ${term.method}`];
	if (term.redirected)
		metadata.push(`${muted("Final URL:")} ${webLink(cx, theme.fg("mdLinkUrl", term.finalUrl ?? ""), term.finalUrl)}`);
	const lineCount = term.lineCount ?? 0;
	metadata.push(`${muted("Lines:")} ${lineCount} line${lineCount === 1 ? "" : "s"}`);
	metadata.push(`${muted("Chars:")} ${term.charCount ?? 0}`);
	if (truncated) {
		metadata.push(`${statusIcon(cx, "warning")} ${theme.fg("warning", "Output truncated")}`);
		if (term.artifactId) metadata.push(theme.fg("warning", formatFullOutputReference(term.artifactId)));
	}
	if (term.notes && term.notes.length > 0) metadata.push(`${muted("Notes:")} ${term.notes.join("; ")}`);
	const lines = term.lines ?? [];
	const limit = expanded ? 12 : 3;
	const shown = lines
		.slice(0, limit)
		.flatMap(displayLines)
		.map(line => line.trimEnd());
	const preview = shown.length > 0 ? shown.map(line => theme.fg("dim", line)) : [theme.fg("dim", "(no content)")];
	const remaining = Math.max(0, lines.length - Math.min(lines.length, limit));
	const hasHint = !expanded && remaining > 0;
	if (remaining > 0) preview.push(muted(`… ${remaining} more lines${expanded ? "" : ` ${expandHint(theme)}`}`));
	const glyph = statusIcon(cx, truncated ? "warning" : "success");
	const rowTags: (string | undefined)[] = [];
	const rows = frameRows(
		theme,
		width,
		{
			head: statusLine(theme, {
				glyph,
				title: "Read",
				...(description ? { description } : {}),
			}),
			sections: [
				{ label: theme.fg("toolTitle", "Metadata"), lines: metadata },
				{
					label: theme.fg("toolTitle", "Content Preview"),
					lines: preview,
					...(hasHint
						? { tags: preview.map((_, i) => (i === preview.length - 1 ? "expand-hint" : undefined)) }
						: {}),
				},
			],
			border: truncated ? "warning" : "dim",
		},
		rowTags,
	);
	return {
		rows,
		...(foldable
			? {
					toggles: framedToolToggles(node, rows, {
						foldable,
						expanded,
						headWidth: edgePrefixWidth(theme, glyph),
						rowTags,
					}),
				}
			: {}),
	};
}

defineToolLook("read-url", { paint: paintReadUrl, margin: true });
