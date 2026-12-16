/**
 * A subagent report read for its summary: the JSON object or array a structured (output schema)
 * report consists of, and one line naming its fields. The result card (`ui/transcript/messages/
 * result-card.tsx`) and the fleet threads (`modes/fleet-threads.ts`) lead a report with it.
 */
import { formatCount } from "@oh-my-pi/pi-utils";
import { cardLine, TRUNCATE_LENGTHS } from "../utils/render-utils";
import { oneLineLabel } from "./task-details";

/** Longest scalar a structured summary quotes inline. */
const FACT_MAX = TRUNCATE_LENGTHS.SHORT;
/** Scalar and count facts a structured summary lists. */
const FACT_LIMIT = 4;
/** Keys whose string value reads as the report's prose summary. */
const PROSE_KEYS = ["summary", "result", "conclusion", "message", "description", "title"];

const FENCED_JSON = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/;

/** The JSON object or array a report consists of (optionally in one fenced block), else undefined. */
export function structuredReport(text: string): object | undefined {
	const trimmed = text.trim();
	const inner = (FENCED_JSON.exec(trimmed)?.[1] ?? trimmed).trim();
	if (!inner.startsWith("{") && !inner.startsWith("[")) return undefined;
	try {
		const value: unknown = JSON.parse(inner);
		return typeof value === "object" && value !== null ? value : undefined;
	} catch {
		return undefined;
	}
}

function firstSentence(text: string): string {
	const line = oneLineLabel(text, TRUNCATE_LENGTHS.SUMMARY * 2);
	const end = line.search(/[.!?](\s|$)/);
	return end === -1 ? line : line.slice(0, end + 1);
}

/** One line naming a structured report's verdict-like scalars, list sizes and prose summary. */
export function structuredSummary(value: object): string {
	if (Array.isArray(value)) return formatCount("item", value.length);
	const record = value as Record<string, unknown>;
	const facts: string[] = [];
	for (const [key, field] of Object.entries(record)) {
		if (facts.length === FACT_LIMIT) break;
		if (PROSE_KEYS.includes(key)) continue;
		if (typeof field === "number" || typeof field === "boolean") facts.push(`${key}: ${field}`);
		else if (typeof field === "string") {
			const line = oneLineLabel(field, FACT_MAX + 1);
			if (line && line.length <= FACT_MAX) facts.push(`${key}: ${line}`);
		} else if (Array.isArray(field)) facts.push(`${key}: ${field.length}`);
	}
	const proseKey = PROSE_KEYS.find(key => typeof record[key] === "string" && (record[key] as string).trim());
	if (proseKey) facts.push(firstSentence(record[proseKey] as string));
	if (facts.length > 0) return cardLine(facts.join(" · "), TRUNCATE_LENGTHS.SUMMARY);
	const keys = Object.keys(record);
	return cardLine(
		`${formatCount("field", keys.length)}${keys.length ? `: ${keys.join(", ")}` : ""}`,
		TRUNCATE_LENGTHS.SUMMARY,
	);
}
