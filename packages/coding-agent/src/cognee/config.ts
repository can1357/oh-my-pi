import * as path from "node:path";
import type { Settings } from "../config/settings";
import { cfgMemoryBackend } from "../memory-backend/settings";
import { projectBankSegment } from "../mnemopi/config";
import {
	COGNEE_DEFAULT_RECALL_MAX_CHARS,
	COGNEE_DEFAULT_REFLECT_TIMEOUT_MS,
	COGNEE_DEFAULT_REQUEST_TIMEOUT_MS,
	COGNEE_DEFAULT_TOP_K,
	type COGNEE_SEARCH_TYPES,
	cfgCogneeApiKey,
	cfgCogneeApiUrl,
	cfgCogneeAutoCapture,
	cfgCogneeAutoRecall,
	cfgCogneeDataset,
	cfgCogneeImproveOnSessionEnd,
	cfgCogneeRecallMaxChars,
	cfgCogneeReflectTimeoutMs,
	cfgCogneeRequestTimeoutMs,
	cfgCogneeScoping,
	cfgCogneeSearchType,
	cfgCogneeTopK,
} from "./settings";

export type CogneeScoping = "global" | "per-project" | "per-project-tagged";
export type CogneeSearchType = (typeof COGNEE_SEARCH_TYPES)[number];

export const COGNEE_DEFAULT_DATASET = "omp";

export interface CogneeConfig {
	apiUrl: string;
	apiKey: string | undefined;
	dataset: string;
	scoping: CogneeScoping;
	autoRecall: boolean;
	autoCapture: boolean;
	improveOnSessionEnd: boolean;
	searchType: CogneeSearchType;
	topK: number;
	recallMaxChars: number;
	requestTimeoutMs: number;
	reflectTimeoutMs: number;
}

export interface CogneeDatasetScope {
	readonly datasetName: string;
	readonly globalDatasetName: string | undefined;
	readonly recallDatasetNames: readonly string[];
}

function positiveInt(value: number | undefined, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 1 ? Math.floor(value) : fallback;
}

export function sanitizeCogneeDatasetName(value: string | undefined, fallback: string): string {
	const trimmed = value?.trim() ?? "";
	if (!trimmed) return fallback;
	const sanitized = trimmed.replace(/[ .]+/g, "_");
	if (/^_+$/.test(sanitized) && !/^_+$/.test(trimmed)) return fallback;
	return sanitized;
}

export function isCogneeOperatorEnabled(settings: Settings): boolean {
	return cfgMemoryBackend.get(settings.grantAuthority()) === "cognee";
}

export function loadCogneeConfig(settings: Settings): CogneeConfig {
	const authority = settings.grantAuthority();
	const rawUrl = cfgCogneeApiUrl.get(authority);
	const apiUrl = rawUrl ? rawUrl.trim().replace(/\/+$/, "") : "";
	const rawKey = cfgCogneeApiKey.get(authority);
	const trimmedKey = rawKey?.trim();
	const apiKey = trimmedKey ? trimmedKey : undefined;

	return {
		apiUrl,
		apiKey,
		dataset: sanitizeCogneeDatasetName(cfgCogneeDataset.get(authority), COGNEE_DEFAULT_DATASET),
		scoping: cfgCogneeScoping.get(authority),
		autoRecall: cfgCogneeAutoRecall.get(authority) && cfgCogneeAutoRecall.get(settings),
		autoCapture: cfgCogneeAutoCapture.get(authority) && cfgCogneeAutoCapture.get(settings),
		improveOnSessionEnd: cfgCogneeImproveOnSessionEnd.get(authority) && cfgCogneeImproveOnSessionEnd.get(settings),
		searchType: cfgCogneeSearchType.get(settings),
		topK: positiveInt(cfgCogneeTopK.get(settings), COGNEE_DEFAULT_TOP_K),
		recallMaxChars: positiveInt(cfgCogneeRecallMaxChars.get(settings), COGNEE_DEFAULT_RECALL_MAX_CHARS),
		requestTimeoutMs: positiveInt(cfgCogneeRequestTimeoutMs.get(settings), COGNEE_DEFAULT_REQUEST_TIMEOUT_MS),
		reflectTimeoutMs: positiveInt(cfgCogneeReflectTimeoutMs.get(settings), COGNEE_DEFAULT_REFLECT_TIMEOUT_MS),
	};
}

export function isCogneeConfigured(config: CogneeConfig): boolean {
	return config.apiUrl.length > 0;
}

export function computeCogneeDatasetScope(config: CogneeConfig, cwd: string): CogneeDatasetScope {
	const base = sanitizeCogneeDatasetName(config.dataset, COGNEE_DEFAULT_DATASET);
	const project = `${base}_${projectBankSegment(path.resolve(cwd || "."))}`;
	switch (config.scoping) {
		case "global":
			return { datasetName: base, globalDatasetName: base, recallDatasetNames: [base] };
		case "per-project":
			return { datasetName: project, globalDatasetName: undefined, recallDatasetNames: [project] };
		case "per-project-tagged":
			return { datasetName: project, globalDatasetName: base, recallDatasetNames: [project, base] };
	}
}
