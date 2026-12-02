import type { Database } from "bun:sqlite";
import type { BeamConfig, BeamMemoryState } from "../../src/core/beam/types";

export function closing<T extends { close(): void }>(resource: T): T & Disposable {
	return Object.assign(resource, { [Symbol.dispose]: () => resource.close() });
}

export function env(updates: Record<string, string | undefined>): Disposable {
	const previous: Record<string, string | undefined> = {};
	const apply = (key: string, value: string | undefined) => {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	};
	for (const key in updates) {
		previous[key] = process.env[key];
		apply(key, updates[key]);
	}
	return {
		[Symbol.dispose]() {
			for (const key in previous) apply(key, previous[key]);
		},
	};
}

export function beamState(db: Database, sessionId: string, config: Partial<BeamConfig> = {}): BeamMemoryState {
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
