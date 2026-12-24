import type { Model } from "../types";
import { isRecord } from "@oh-my-pi/pi-utils/type-guards";
import { resolveCatalogPolicy } from "./catalog-policy";

/** What a wire API accepts as one inline recording (`audio-input` rules). */
export interface AudioInputRule {
	/** Names the contract in transcode notes and limit errors. */
	label: string;
	/** Short formats (`wav`, `m4a`, ...) taken as they are. */
	formats: readonly string[];
	/** Formats a rejected or oversized recording is transcoded to, most preferred first. */
	transcode: readonly string[];
	/** Longest recording the API accepts, where it documents one. */
	maxDurationSec?: number;
	/** Largest `data:<mime>;base64,…` length of one recording. Unset: the request's inline media budget. */
	maxEncodedBytes?: number;
}

/** The `audio-input` rule of `model`'s wire API, or undefined when none describes it. */
export function resolveAudioInputRule(model: Model): AudioInputRule | undefined {
	const raw = resolveCatalogPolicy(model).audioInput;
	if (!isRecord(raw) || typeof raw.label !== "string") return undefined;
	if (typeof raw.formats !== "string" || typeof raw.transcode !== "string") return undefined;
	return {
		label: raw.label,
		formats: raw.formats.split(","),
		transcode: raw.transcode.split(","),
		...(typeof raw.maxDurationSec === "number" && { maxDurationSec: raw.maxDurationSec }),
		...(typeof raw.maxEncodedBytes === "number" && { maxEncodedBytes: raw.maxEncodedBytes }),
	};
}
