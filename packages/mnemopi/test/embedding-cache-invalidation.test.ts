import { Database } from "bun:sqlite";
import { afterEach, expect, it } from "bun:test";
import { remember } from "@oh-my-pi/pi-mnemopi/core/beam/store";
import { resetEmbeddingProviderForTests, setEmbeddingProviderForTests } from "@oh-my-pi/pi-mnemopi/core/embeddings";
import { beamState } from "./helpers/Umnemopi1";

afterEach(resetEmbeddingProviderForTests);

it.each([false, true])("invalidates cached ranking exactly once after a vector commits (commit=%s)", async commit => {
	using db = new Database(":memory:");
	const beam = beamState("embed-invalidate", db);
	const release = Promise.withResolvers<void>();
	const pending = new Set<Promise<void>>();
	beam.pendingExtractions = pending;
	const count = () => db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM memory_embeddings").get()?.count;
	const rowsAtInvalidation: (number | undefined)[] = [];
	(beam.caches as { queryCache?: { invalidate(): void } }).queryCache = {
		invalidate: () => {
			rowsAtInvalidation.push(count());
		},
	};
	setEmbeddingProviderForTests({
		async *embed(texts) {
			await release.promise;
			yield commit ? texts.map(() => [1, 0]) : [];
		},
		available: () => true,
	});
	try {
		remember(beam, "a memory with a pending embedding", { source: "conversation" });
		rowsAtInvalidation.length = 0; // Ignore remember()'s synchronous invalidation.
		expect(count()).toBe(0);
		release.resolve();
		await Promise.all(pending);
		expect(count()).toBe(commit ? 1 : 0);
		expect(rowsAtInvalidation).toEqual(commit ? [1] : []);
	} finally {
		release.resolve();
		await Promise.all(pending);
	}
});
