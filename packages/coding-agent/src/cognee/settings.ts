/**
 * Settings declared by this domain (see `config/registry.ts`). Declaration order is the
 * settings-panel order; `config/all-settings.ts` registers every domain.
 */
import { register } from "../config/registry";

export const COGNEE_SEARCH_TYPES = [
	"HYBRID_COMPLETION",
	"GRAPH_COMPLETION",
	"RAG_COMPLETION",
	"CHUNKS",
	"SUMMARIES",
] as const;

export const COGNEE_DEFAULT_TOP_K = 10;
export const COGNEE_DEFAULT_RECALL_MAX_CHARS = 8000;
export const COGNEE_DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
export const COGNEE_DEFAULT_REFLECT_TIMEOUT_MS = 120_000;

// Cognee knowledge-graph memory server (self-hosted or Cognee Cloud).
export const cfgCogneeApiUrl = register({
	id: "cognee.apiUrl",
	env: "COGNEE_BASE_URL",
	type: "string",
	default: "http://localhost:8000",
	ui: {
		tab: "memory",
		group: "Cognee",
		label: "Cognee API URL",
		description:
			"Cognee server URL: self-hosted (http://localhost:8000) or a Cognee Cloud tenant. Project settings cannot set this",
		condition: "cogneeApiUrlActive",
	},
});

export const cfgCogneeApiKey = register({
	id: "cognee.apiKey",
	env: "COGNEE_API_KEY",
	type: "string",
	credential: true,
	default: undefined,
	ui: {
		tab: "memory",
		group: "Cognee",
		label: "Cognee API Key",
		description: "Sent as X-Api-Key; optional for unauthenticated local servers. Project settings cannot set this",
		condition: "cogneeApiKeyActive",
	},
});

export const cfgCogneeDataset = register({
	id: "cognee.dataset",
	type: "string",
	default: "omp",
	ui: {
		tab: "memory",
		group: "Cognee",
		label: "Cognee Dataset",
		description:
			"Base dataset name: per-project scoping appends _<project>; global and per-project-tagged use it as the shared dataset. Project settings cannot set this",
		condition: "cogneeDatasetActive",
	},
});

export const cfgCogneeScoping = register({
	id: "cognee.scoping",
	type: "enum",
	values: ["global", "per-project", "per-project-tagged"] as const,
	default: "per-project",
	ui: {
		tab: "memory",
		group: "Cognee",
		label: "Cognee Scoping",
		description:
			"global = one shared dataset; per-project = one dataset per project; per-project-tagged = project writes plus shared-dataset recall. Project settings cannot set this",
		options: [
			{
				value: "global",
				label: "Global",
				description: "One shared Cognee dataset for every project",
			},
			{
				value: "per-project",
				label: "Per project",
				description: "Isolated Cognee dataset per project",
			},
			{
				value: "per-project-tagged",
				label: "Per project (tagged)",
				description: "Write to a project dataset and recall from both the project and shared datasets",
			},
		],
		condition: "cogneeScopingActive",
	},
});

export const cfgCogneeAutoRecall = register({
	id: "cognee.autoRecall",
	type: "boolean",
	default: true,
	ui: {
		tab: "memory",
		group: "Cognee",
		label: "Cognee Auto Recall",
		description: "Recall memories on the first turn of each session",
		condition: "cogneeActive",
	},
});

export const cfgCogneeAutoCapture = register({
	id: "cognee.autoCapture",
	type: "boolean",
	default: true,
	ui: {
		tab: "memory",
		group: "Cognee",
		label: "Cognee Auto Capture",
		description: "Store each finished turn (prompt and answer, secrets redacted) in Cognee session memory",
		condition: "cogneeActive",
	},
});

export const cfgCogneeImproveOnSessionEnd = register({
	id: "cognee.improveOnSessionEnd",
	type: "boolean",
	default: true,
	ui: {
		tab: "memory",
		group: "Cognee",
		label: "Cognee Improve On Session End",
		description: "Distill captured turns into the knowledge graph when a session ends or switches",
		condition: "cogneeActive",
	},
});

export const cfgCogneeSearchType = register({
	id: "cognee.searchType",
	type: "enum",
	values: COGNEE_SEARCH_TYPES,
	default: "HYBRID_COMPLETION",
	ui: {
		tab: "memory",
		group: "Cognee",
		label: "Cognee Search Type",
		description: "Retriever for automatic recall and the recall tool",
		options: [
			{
				value: "HYBRID_COMPLETION",
				label: "HYBRID_COMPLETION",
				description: "Passages, entities and facts",
			},
			{
				value: "GRAPH_COMPLETION",
				label: "GRAPH_COMPLETION",
				description: "Knowledge-graph triplets",
			},
			{
				value: "RAG_COMPLETION",
				label: "RAG_COMPLETION",
				description: "Text chunks",
			},
			{
				value: "CHUNKS",
				label: "CHUNKS",
				description: "Raw matching chunks; works without an LLM-built graph",
			},
			{
				value: "SUMMARIES",
				label: "SUMMARIES",
				description: "Document summaries",
			},
		],
		condition: "cogneeActive",
	},
});

export const cfgCogneeTopK = register({
	id: "cognee.topK",
	type: "number",
	default: COGNEE_DEFAULT_TOP_K,
});

export const cfgCogneeRecallMaxChars = register({
	id: "cognee.recallMaxChars",
	type: "number",
	default: COGNEE_DEFAULT_RECALL_MAX_CHARS,
});

export const cfgCogneeRequestTimeoutMs = register({
	id: "cognee.requestTimeoutMs",
	type: "number",
	default: COGNEE_DEFAULT_REQUEST_TIMEOUT_MS,
});

export const cfgCogneeReflectTimeoutMs = register({
	id: "cognee.reflectTimeoutMs",
	type: "number",
	default: COGNEE_DEFAULT_REFLECT_TIMEOUT_MS,
});
