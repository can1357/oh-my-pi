import type { ImageContent } from "@oh-my-pi/pi-ai";
import type { EvalLanguage, EvalStatusEvent, EvalView } from "../tools/details/eval";
import { isRecord } from "@oh-my-pi/pi-utils/type-guards";
import { isBlobRef } from "@oh-my-pi/pi-ai/utils/blob-ref";

/** Kernel-defined tool metadata exposed to task subagents. */
export interface EvalToolDescriptor {
	name: string;
	description: string;
	parameters: Record<string, unknown>;
	language: EvalLanguage;
}

/** A kernel-defined tool and the eval session whose kernel defined it. A cold revive rebuilds the tool from this. */
export interface EvalToolSource extends EvalToolDescriptor {
	evalSessionId: string;
}

/** Valid tool descriptors and missing names from a kernel's `describe` reply; shared by the JS and Python kernels. */
export function parseEvalToolDescriptors(
	envelope: Record<string, unknown>,
	language: EvalLanguage,
): { tools: EvalToolDescriptor[]; missing: string[] } {
	const rawTools = Array.isArray(envelope.tools) ? envelope.tools : [];
	const tools: EvalToolDescriptor[] = [];
	for (const rawTool of rawTools) {
		if (!isRecord(rawTool)) continue;
		const { name, description, parameters } = rawTool;
		if (typeof name !== "string" || typeof description !== "string" || !isRecord(parameters)) continue;
		tools.push({ name, description, parameters, language });
	}
	const missing = Array.isArray(envelope.missing)
		? envelope.missing.filter((name): name is string => typeof name === "string")
		: [];
	return { tools, missing };
}

/** Result of invoking a kernel-defined tool. */
export type EvalToolInvokeResult = { ok: true; value: unknown } | { ok: false; error: string };

/** Image metadata accepted at the untyped JS/Python display boundary. */
export function evalImageMetadata(value: unknown): Pick<ImageContent, "detail" | "original" | "providerFile" | "url"> {
	const metadata: Pick<ImageContent, "detail" | "original" | "providerFile" | "url"> = {};
	if (!isRecord(value)) return metadata;
	if (value.detail === "auto" || value.detail === "low" || value.detail === "high" || value.detail === "original") {
		metadata.detail = value.detail;
	}
	if (typeof value.url === "string") metadata.url = value.url;
	if (typeof value.original === "string" && isBlobRef(value.original)) metadata.original = value.original;
	const file = value.providerFile;
	if (isRecord(file) && (file.provider === "openai" || file.provider === "anthropic" || file.provider === "google")) {
		metadata.providerFile = { provider: file.provider };
		if (typeof file.id === "string") metadata.providerFile.id = file.id;
		if (typeof file.uri === "string") metadata.providerFile.uri = file.uri;
		if (typeof file.expiresAt === "number" && Number.isFinite(file.expiresAt)) {
			metadata.providerFile.expiresAt = file.expiresAt;
		}
	}
	return metadata;
}

/**
 * Non-text output of an eval cell, from either backend:
 * - an image, sent to the model and shown to the user;
 * - a `view`: a pretty rendering of `text` the cell printed, for the user only
 *   (the model sees `text` in the output stream). `site` names the print
 *   statement that printed it; a `small` view (a short one-line structure) is
 *   kept only beside a full-size view of the same site, so a loop's values
 *   render alike;
 * - a helper `status` event for the UI.
 */
export type EvalDisplayOutput =
	| ImageContent
	| { type: "view"; text: string; view: EvalView; site?: string; small?: boolean }
	| { type: "status"; event: EvalStatusEvent };
