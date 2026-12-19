import { truncate } from "@oh-my-pi/pi-utils";

const SESSION_GUIDANCE_END = "`\n\n## Active session guidance";
const SECTION_HEADING_RE = /^## (Relevant passages|Relevant entities|Related facts)[ \t]*$/;
const PASSAGES_HEADING = "## Relevant passages";

/**
 * Extract the context block from a Cognee `only_context: true` completion prompt.
 * Fails open to `text.trim()` if the template markers are absent.
 */
export function extractRecallContext(text: string, query: string): string {
	const marker = `The question is: \`${query}\``;
	const at = text.indexOf(marker);
	if (at === -1) return text.trim();
	const open = text.indexOf("`", at + marker.length);
	if (open === -1) return text.trim();
	const start = open + 1;
	const trimmedEnd = text.trimEnd();
	const end = trimmedEnd.endsWith("`") ? trimmedEnd.length - 1 : text.lastIndexOf(SESSION_GUIDANCE_END);
	if (end < start) return text.trim();
	return text.slice(start, end).trim();
}

interface ContextSection {
	heading: string;
	body: string;
}

function renderContextSections(
	preamble: string,
	passages: readonly string[],
	otherSections: readonly ContextSection[],
): string {
	const parts: string[] = [];
	if (preamble.length > 0) parts.push(preamble);
	if (passages.length > 0) {
		parts.push(`${PASSAGES_HEADING}\n${passages.join("\n---\n")}`);
	}
	for (const section of otherSections) {
		const trimmedBody = section.body.trim();
		parts.push(trimmedBody.length > 0 ? `${section.heading}\n${trimmedBody}` : section.heading);
	}
	return parts.join("\n\n");
}

/**
 * Fit extracted Cognee context within `maxChars`. Drops trailing entries from
 * `## Relevant passages` before truncating, keeping entities and related facts intact.
 */
export function fitRecallContext(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;

	const lines = text.split("\n");
	const preambleLines: string[] = [];
	const sections: { heading: string; lines: string[] }[] = [];
	for (const line of lines) {
		if (SECTION_HEADING_RE.test(line)) {
			sections.push({ heading: line.trim(), lines: [] });
		} else if (sections.length === 0) {
			preambleLines.push(line);
		} else {
			sections[sections.length - 1].lines.push(line);
		}
	}

	const passagesSection = sections.find(section => section.heading === PASSAGES_HEADING);
	if (!passagesSection) {
		return truncate(text, maxChars);
	}

	const preamble = preambleLines.join("\n").trim();
	const otherSections: ContextSection[] = sections
		.filter(section => section !== passagesSection)
		.map(section => ({ heading: section.heading, body: section.lines.join("\n") }));
	const passages = passagesSection.lines
		.join("\n")
		.split("\n---\n")
		.map(chunk => chunk.trim())
		.filter(chunk => chunk.length > 0);

	const everyPassage = [...passages];
	let rendered = renderContextSections(preamble, passages, otherSections);
	while (rendered.length > maxChars && passages.length > 0) {
		passages.pop();
		rendered = renderContextSections(preamble, passages, otherSections);
	}

	// No whole passage fits: keep a clipped prefix of the last one rather than return a block
	// with no passage at all, which the caller would discard as empty.
	if (passages.length === 0 && everyPassage.length > 0) {
		// Measure the overhead with the renderer itself (one placeholder char for the clipped
		// passage), so the "\n\n" separators around the passages section — present whenever a
		// preamble or another section exists — cannot be under-counted by a hand-counted constant.
		const overhead = renderContextSections(preamble, ["x"], otherSections).length - 1;
		const room = maxChars - overhead;
		if (room > 0)
			rendered = renderContextSections(
				preamble,
				[truncate(everyPassage[everyPassage.length - 1]!, room)],
				otherSections,
			);
	}

	return rendered.length <= maxChars ? rendered : truncate(rendered, maxChars);
}
