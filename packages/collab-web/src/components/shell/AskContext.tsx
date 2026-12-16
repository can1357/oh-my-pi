import type { ReactNode } from "react";
import { Fragment, useMemo } from "react";
import type { FormBlock, FormSpan, SwipeCard } from "../../../../coding-agent/src/tools/html-form/parse";
import { parseHtmlForm, spansText } from "../../../../coding-agent/src/tools/html-form/parse";

/** Whitespace runs collapsed to one space and trimmed, matching how field questions compare. */
function flatten(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

/** The question a deck card is asked with, as `cardQuestion` derives it in coding-agent's form data. */
function cardQuestion(card: SwipeCard): string {
	const first = card.blocks.find(block => block.kind === "text");
	if (first?.kind === "text") return spansText(first.spans);
	for (const block of card.blocks) {
		if ((block.kind === "image" || block.kind === "svg") && block.alt) return block.alt;
	}
	return card.name;
}

/** An image source a browser guest may load from agent-written HTML: a remote http(s) URL or an image data URI. */
function safeImageSrc(src: string): string | undefined {
	const trimmed = src.trim();
	if (/^data:image\/[a-z0-9.+-]+[;,]/i.test(trimmed)) return trimmed;
	try {
		const { protocol } = new URL(trimmed);
		return protocol === "https:" || protocol === "http:" ? trimmed : undefined;
	} catch {
		return undefined;
	}
}

/** Inline form spans as text, with a hard break for each newline. */
function FormSpans({ spans }: { spans: readonly FormSpan[] }): ReactNode {
	return spans.map((span, index) => {
		const content = span.text.split("\n").map((line, lineIndex) => (
			<Fragment key={lineIndex}>
				{lineIndex > 0 && <br />}
				{line}
			</Fragment>
		));
		switch (span.style) {
			case "code":
				return (
					<code key={index} className="sh-ask-context-inline-code">
						{content}
					</code>
				);
			case "strong":
				return <strong key={index}>{content}</strong>;
			case "em":
				return <em key={index}>{content}</em>;
			case "mark":
				return (
					<mark key={index} className="sh-ask-context-mark">
						{content}
					</mark>
				);
			default:
				return <Fragment key={index}>{content}</Fragment>;
		}
	});
}

function ContextBlock({ block }: { block: FormBlock }): ReactNode {
	switch (block.kind) {
		case "text":
			return block.heading ? (
				<h4 className="sh-ask-context-heading">
					<FormSpans spans={block.spans} />
				</h4>
			) : (
				<p className="sh-ask-context-text">
					<FormSpans spans={block.spans} />
				</p>
			);
		case "list": {
			const items = block.items.map((item, index) => (
				<li key={index}>
					<FormSpans spans={item} />
				</li>
			));
			return block.ordered ? (
				<ol className="sh-ask-context-list">{items}</ol>
			) : (
				<ul className="sh-ask-context-list">{items}</ul>
			);
		}
		case "pre":
			return (
				<pre className="sh-ask-context-pre">
					<code>{block.text}</code>
				</pre>
			);
		case "table":
			return (
				<div className="sh-ask-context-table-wrap">
					<table className="sh-ask-context-table">
						<tbody>
							{block.rows.map((row, rowIndex) => (
								<tr key={rowIndex}>
									{row.map((cell, cellIndex) =>
										rowIndex < block.headerRows ? (
											<th key={cellIndex}>
												<FormSpans spans={cell} />
											</th>
										) : (
											<td key={cellIndex}>
												<FormSpans spans={cell} />
											</td>
										),
									)}
								</tr>
							))}
						</tbody>
					</table>
				</div>
			);
		case "image": {
			const src = safeImageSrc(block.src);
			return src === undefined ? null : <img className="sh-ask-context-image" src={src} alt={block.alt} />;
		}
		default:
			return null;
	}
}

/**
 * The `ask` form's prose, tables, code and safe pictures above one of its field questions. The host mirrors the
 * form's HTML with every per-field request (`formHtml`); only its non-control blocks render here, never the
 * controls the select or editor below answers. Section legends become headings and the matching `<booldeck>`
 * card contributes its blocks; text that is the question itself is skipped because the host already titles the
 * request with it.
 */
export function AskContext({ html, title }: { html: string; title: string }): ReactNode {
	const form = useMemo(() => parseHtmlForm(html), [html]);
	const blocks = useMemo(() => {
		const question = flatten(title);
		const shown: FormBlock[] = [];
		const push = (block: FormBlock): void => {
			if (block.kind === "field") return;
			if (block.kind === "text" && flatten(spansText(block.spans)) === question) return;
			shown.push(block);
		};
		for (const section of form.sections) {
			if (section.title.length > 0 && flatten(spansText(section.title)) !== question) {
				shown.push({ kind: "text", spans: section.title, heading: true });
			}
			for (const block of section.blocks) push(block);
		}
		const card = form.cards.find(candidate => flatten(cardQuestion(candidate)) === question);
		if (card !== undefined) for (const block of card.blocks) push(block);
		return shown;
	}, [form, title]);
	if (blocks.length === 0) return null;
	return (
		<div className="sh-ask-context">
			{blocks.map((block, index) => (
				<ContextBlock key={index} block={block} />
			))}
		</div>
	);
}
