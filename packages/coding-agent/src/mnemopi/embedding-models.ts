/**
 * The local embedding models behind Mnemopi memory search, by the name
 * `omp tiny-models download` takes. fastembed's own id is `fast-<key>`.
 */
import type { MissingLocalModel } from "../downloads/missing-model";
import type { MnemopiEmbedModelId } from "./embed-protocol";

export interface LocalEmbeddingModelSpec {
	key: string;
	/** Bytes fetched: the ONNX weights plus the tokenizer files. */
	bytes: number;
}

export const LOCAL_EMBEDDING_MODELS: readonly LocalEmbeddingModelSpec[] = [
	{ key: "bge-base-en-v1.5", bytes: 218_538_245 },
	{ key: "multilingual-e5-large", bytes: 2_252_994_762 },
	{ key: "bge-small-en-v1.5", bytes: 67_179_163 },
	{ key: "all-MiniLM-L6-v2", bytes: 91_102_036 },
	{ key: "bge-small-zh-v1.5", bytes: 95_221_432 },
	{ key: "bge-small-en", bytes: 133_596_043 },
	{ key: "bge-base-en", bytes: 436_314_078 },
];

/** The local model a configured embedding model id (`BAAI/bge-base-en-v1.5`) or bare key names. */
export function findLocalEmbeddingModel(name: string): LocalEmbeddingModelSpec | undefined {
	const key = name.slice(name.lastIndexOf("/") + 1);
	return LOCAL_EMBEDDING_MODELS.find(model => model.key === key);
}

/** fastembed's id for a local embedding model. */
export function fastembedModelId(spec: LocalEmbeddingModelSpec): MnemopiEmbedModelId {
	return `fast-${spec.key}`;
}

/** The hint for an embedding model that is not on disk. */
export function missingEmbeddingModel(model: MnemopiEmbedModelId): MissingLocalModel {
	const key = model.replace(/^fast-/, "");
	return { id: `embed:${key}`, label: `Memory search model ${key}`, command: `omp tiny-models download ${key}` };
}
