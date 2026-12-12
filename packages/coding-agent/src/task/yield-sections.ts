import { isRecord } from "@oh-my-pi/pi-utils";
import type { YieldItem } from "./task-details";

/**
 * Whether a recorded yield ends the run: a terminal yield, an abort, a section that completes a
 * workpool batch, or any section once the last reminder has pinned `toolChoice` to `yield`
 * (`forcedFinal`), unless the yield leaves the run open (`batchOpen`): a later yield of its message is still to land, or an earlier one was rejected.
 */
export function endsRunOnYield(
	item: { type?: unknown; complete?: unknown; status?: unknown; batchOpen?: unknown } | undefined,
	forcedFinal: boolean,
): boolean {
	const incremental = Array.isArray(item?.type) && item.type.length > 0;
	return (
		!incremental || (forcedFinal && item?.batchOpen !== true) || item?.complete === true || item?.status === "aborted"
	);
}

/** Whether `value` is a `yield` `type`: a label (terminal) or a non-empty array of labels (incremental). */
export function isYieldType(value: unknown): value is string | string[] {
	return (
		typeof value === "string" ||
		(Array.isArray(value) && value.length > 0 && value.every(item => typeof item === "string"))
	);
}

/**
 * The item a `yield` call recorded, read from its result details: undefined unless they are a record
 * with a `success` or `aborted` status. A `type` that is not a valid label or label list is dropped,
 * which makes the item terminal.
 */
export function yieldItem(details: unknown): YieldItem | undefined {
	if (!isRecord(details)) return undefined;
	const status = details.status;
	if (status !== "success" && status !== "aborted") return undefined;
	return {
		data: details.data,
		status,
		error: typeof details.error === "string" ? details.error : undefined,
		type: isYieldType(details.type) ? details.type : undefined,
		complete: details.complete === true ? true : undefined,
		batchOpen: details.batchOpen === true ? true : undefined,
		schemaOverridden: details.schemaOverridden === true ? true : undefined,
	};
}

/**
 * Output-schema shape of each declared top-level property, keyed by incremental yield label.
 * `array` sections accumulate into a list (even a lone yield); `scalar` sections keep the
 * latest yield, since the schema admits exactly one value. Undeclared labels accumulate
 * into a list only once repeated.
 */
export type YieldSectionShapes = ReadonlyMap<string, "array" | "scalar">;

/** Outcome of folding a run's yield calls into one payload, with provenance flags. */
interface AssembledYieldResult {
	data: unknown;
	schemaOverridden: boolean;
	missingData: boolean;
}

function isIncrementalYieldType(type: YieldItem["type"]): type is string[] {
	return Array.isArray(type) && type.length > 0;
}

function getYieldLabels(type: YieldItem["type"]): string[] {
	if (typeof type === "string") {
		const label = type.trim();
		return label ? [label] : [];
	}
	if (!Array.isArray(type)) return [];
	const labels: string[] = [];
	for (const value of type) {
		if (typeof value !== "string") continue;
		const label = value.trim();
		if (label) labels.push(label);
	}
	return labels;
}

function appendYieldSection(
	sections: Record<string, unknown>,
	sectionCounts: Map<string, number>,
	label: string,
	value: unknown,
	shape: "array" | "scalar" | undefined,
): void {
	const count = sectionCounts.get(label) ?? 0;
	const existing = sections[label];
	if (shape === "scalar") {
		sections[label] = value;
	} else if (count === 0) {
		sections[label] = shape === "array" ? [value] : value;
	} else if (Array.isArray(existing)) {
		existing.push(value);
	} else {
		sections[label] = [existing, value];
	}
	sectionCounts.set(label, count + 1);
}

/** Whether a yield sent after a complete result replaces it: a non-aborted section with a label. */
export function replacesCompleteResult(item: { status?: unknown; type?: YieldItem["type"] }): boolean {
	return item.status !== "aborted" && isIncrementalYieldType(item.type) && getYieldLabels(item.type).length > 0;
}

/** Index of the last complete result: a terminal yield (untyped, or string-typed like `type: "result"`) carrying `data`; -1 if none. */
export function lastCompleteResultIndex(items: readonly { type?: unknown; data?: unknown }[]): number {
	return items.findLastIndex(item => !(Array.isArray(item.type) && item.type.length > 0) && item.data !== undefined);
}

/**
 * Assemble typed yield calls into the final payload consumed by schema validation.
 *
 * A non-empty array `type` contributes an incremental section and never decides
 * termination by itself. A terminal yield carrying `data` is a complete result: it
 * replaces every yield before it, and sections sent after it (once a wake reopened
 * the run) replace it in turn. A data-less terminal yield (or none at all) finalizes
 * the sections sent since the last complete result. Repeated sections merge per
 * `sectionShapes` (see {@link YieldSectionShapes}).
 */
export function assembleYieldResult(
	yieldItems: YieldItem[],
	sectionShapes?: YieldSectionShapes,
): AssembledYieldResult | undefined {
	if (yieldItems.length === 0) return undefined;

	const completeIndex = lastCompleteResultIndex(yieldItems);
	const complete = completeIndex >= 0 ? yieldItems[completeIndex] : undefined;

	// Sections come ONLY from incremental (array-typed) yields. A string `type`
	// is a terminal marker, never a section label: folding its data under the
	// label is what nested a finalize payload (`type: "result"`, `data: {…}`) one
	// level deep and made output-schema validation report every field missing.
	const sections: Record<string, unknown> = {};
	const sectionCounts = new Map<string, number>();
	const overriddenScalars = new Set<string>();
	let schemaOverridden = false;
	let missingData = false;
	let hasSections = false;
	for (let index = completeIndex + 1; index < yieldItems.length; index++) {
		const item = yieldItems[index];
		if (item.status === "aborted") continue;
		if (!isIncrementalYieldType(item.type)) continue;
		const overridden = item.schemaOverridden === true;
		const labels = getYieldLabels(item.type);
		hasSections ||= replacesCompleteResult(item);
		missingData ||= item.data === undefined || item.data === null;
		if (labels.length === 0) schemaOverridden ||= overridden;
		for (const label of labels) {
			const shape = sectionShapes?.get(label);
			appendYieldSection(sections, sectionCounts, label, item.data, shape);
			if (shape === "scalar") {
				if (overridden) overriddenScalars.add(label);
				else overriddenScalars.delete(label);
			} else {
				schemaOverridden ||= overridden;
			}
		}
	}

	// A complete result stands unless sections sent after it replaced it.
	if (complete && !hasSections) {
		return {
			data: complete.data,
			schemaOverridden: complete.schemaOverridden === true,
			missingData: complete.data === null,
		};
	}

	// The sections sent since the last complete result, closed by a data-less finalize or not.
	if (hasSections) {
		return {
			data: sections,
			schemaOverridden: schemaOverridden || overriddenScalars.size > 0,
			missingData,
		};
	}

	// No complete result and no sections: report the last terminal yield as missing its data.
	const terminal = yieldItems.findLast(item => !isIncrementalYieldType(item.type));
	if (!terminal) return undefined;
	return {
		data: terminal.data,
		schemaOverridden: terminal.schemaOverridden === true,
		missingData: true,
	};
}
