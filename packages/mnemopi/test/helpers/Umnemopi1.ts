import { afterEach, beforeEach } from "bun:test";
import type { Database } from "bun:sqlite";
import type { CliContext } from "@oh-my-pi/pi-mnemopi/cli";
import { initBeam } from "@oh-my-pi/pi-mnemopi/core/beam/schema";
import type { BeamConfig, BeamMemoryState } from "@oh-my-pi/pi-mnemopi/core/beam/types";
import { VeracityConsolidator } from "@oh-my-pi/pi-mnemopi/core/veracity-consolidation";
import { openDatabase } from "@oh-my-pi/pi-mnemopi/db";
import { TempDir } from "@oh-my-pi/pi-utils";

export function owned<T extends { close(): void }>(resource: T): T & Disposable {
	return Object.assign(resource, { [Symbol.dispose]: () => resource.close() });
}

export function environment(overrides: Record<string, string | undefined>): Disposable {
	const saved = Object.entries(overrides).map(([key, value]) => {
		const previous = process.env[key];
		set(key, value);
		return [key, previous] as const;
	});
	return {
		[Symbol.dispose]: () => {
			for (const [key, value] of saved) set(key, value);
		},
	};
}

function set(key: string, value: string | undefined): void {
	if (value === undefined) delete process.env[key];
	else process.env[key] = value;
}

export function beamState(
	sessionId: string,
	db: Database = openDatabase(":memory:"),
	config: Partial<BeamConfig> = {},
): BeamMemoryState {
	initBeam(db);
	return {
		db,
		dbPath: ":memory:",
		sessionId,
		channelId: sessionId,
		authorId: null,
		authorType: null,
		useCloud: false,
		pluginManager: null,
		annotations: null,
		triples: null,
		episodicGraph: null,
		veracityConsolidator: null,
		caches: { timestampParse: new Map(), extractionBuffer: [] },
		config: {
			workingMemoryLimit: 1000,
			workingMemoryTtlHours: 24,
			recencyHalflifeHours: 72,
			vecWeight: 0.5,
			ftsWeight: 0.3,
			importanceWeight: 0.2,
			useCloud: false,
			localLlmEnabled: false,
			maxEpisodeChars: 100_000,
			...config,
		},
	};
}

export function withDb<T>(fn: (path: string, cons: VeracityConsolidator) => T): T {
	using root = TempDir.createSync("mnemopi-veracity-");
	const path = root.join("facts.db");
	const cons = new VeracityConsolidator(path);
	using _connection = cons.conn;
	return fn(path, cons);
}

export function capture(overrides: CliContext = {}) {
	let stdout = "";
	let stderr = "";
	return {
		context: {
			...overrides,
			stdout: { write: (data: string) => (stdout += data) },
			stderr: { write: (data: string) => (stderr += data) },
		},
		get stdout() {
			return stdout;
		},
		get stderr() {
			return stderr;
		},
	};
}

export const LOCAL_EMBEDDING_ENV = {
	NODE_ENV: undefined,
	BUN_ENV: undefined,
	MNEMOPI_NO_EMBEDDINGS: undefined,
	MNEMOPI_EMBEDDING_MODEL: "BAAI/bge-small-en-v1.5",
	MNEMOPI_EMBEDDING_API_URL: undefined,
	MNEMOPI_EMBEDDING_API_KEY: undefined,
	OPENROUTER_BASE_URL: undefined,
	OPENROUTER_API_KEY: undefined,
	OPENAI_API_KEY: undefined,
};

export function isolatedDataDir(overrides: Record<string, string | undefined> = {}): () => string {
	let root: TempDir;
	let settings: Disposable;
	beforeEach(() => {
		root = TempDir.createSync("mnemopi-cli-");
		settings = environment({ MNEMOPI_NO_EMBEDDINGS: "1", MNEMOPI_DATA_DIR: root.path(), ...overrides });
	});
	afterEach(() => {
		settings[Symbol.dispose]();
		root.removeSync();
	});
	return () => root.path();
}

export interface EmbeddingRequest {
	input: string[];
	model: string;
	input_type?: string;
}

export function embeddingServer(
	respond: (request: EmbeddingRequest, call: number) => Response | undefined = () => undefined,
) {
	const requests: EmbeddingRequest[] = [];
	const server = Bun.serve({
		port: 0,
		async fetch(req) {
			const request = (await req.json()) as EmbeddingRequest;
			requests.push(request);
			return (
				respond(request, requests.length) ??
				Response.json({
					data: request.input.map((text, index) => ({ index, embedding: [Number(text) || 0, 1, 0] })),
				})
			);
		},
	});
	return {
		url: `http://127.0.0.1:${server.port}/v1`,
		requests,
		[Symbol.dispose]: () => {
			server.stop(true);
		},
	};
}
