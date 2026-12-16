/**
 * First-turn automatic recall is optional context: an embedder that is busy (here, holding
 * every request the way a saturated embed worker does during a resumed rebuild) must not
 * hold the first model request. Recall gives up on the query embedding at its deadline and
 * ranks by keyword, while the rebuild's own embeddings still land once the embedder answers.
 */
import { afterEach, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { loadMnemopiConfig } from "@oh-my-pi/pi-coding-agent/mnemopi/config";
import { Database } from "bun:sqlite";
import { loadMnemopi, loadMnemopiCore } from "@oh-my-pi/pi-coding-agent/mnemopi/module";
import { MnemopiSessionState } from "@oh-my-pi/pi-coding-agent/mnemopi/state";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

// Mnemopi is lazy-loaded at runtime; preload it for synchronous state construction.
await Promise.all([loadMnemopi(), loadMnemopiCore()]);

const MEMORY = "The deploy runbook lives in the ops wiki";
const EMBEDDING_DIM = 1536;

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** An OpenAI-compatible `/embeddings` endpoint that answers nothing until released. */
function heldEmbedder(): { url: string; arrived: Promise<void>; pending: () => number; release: () => void } {
	const held: Array<() => void> = [];
	const arrival = Promise.withResolvers<void>();
	let released = false;
	const answer = async (request: Request): Promise<Response> => {
		const { input } = (await request.json()) as { input: string[] };
		return Response.json({
			data: input.map(() => ({ embedding: Array.from({ length: EMBEDDING_DIM }, () => 0.1) })),
		});
	};
	const server = Bun.serve({
		port: 0,
		fetch(request) {
			if (released) return answer(request);
			const { promise, resolve } = Promise.withResolvers<Response>();
			held.push(() => resolve(answer(request)));
			arrival.resolve();
			return promise;
		},
	});
	const release = () => {
		released = true;
		for (const resume of held.splice(0)) resume();
	};
	cleanups.push(() => {
		release();
		server.stop(true);
	});
	return { url: `http://127.0.0.1:${server.port}/v1`, arrived: arrival.promise, pending: () => held.length, release };
}

function openState(dir: TempDir, overrides: Record<string, unknown>, automaticRecallTimeoutMs?: number) {
	const settings = Settings.isolated({
		"memory.backend": "mnemopi",
		"mnemopi.scoping": "global",
		"mnemopi.dbPath": dir.join("mnemopi.db"),
		"mnemopi.llmMode": "none",
		"mnemopi.autoRecall": true,
		"mnemopi.recallRelevance": "off",
		...overrides,
	});
	const sessionManager = SessionManager.create(dir.path(), dir.join("sessions"));
	const state = new MnemopiSessionState({
		sessionId: sessionManager.getSessionId(),
		config: loadMnemopiConfig(settings, dir.path()),
		session: {
			sessionId: sessionManager.getSessionId(),
			settings,
			sessionManager,
			modelRegistry: { getApiKeyForProvider: async () => undefined, resolver: () => async () => undefined },
			emitNotice: () => {},
			getHindsightSessionState: () => undefined,
			subscribe: () => () => {},
		} as never,
		automaticRecallTimeoutMs,
	});
	cleanups.push(() => state.dispose({ consolidate: false }));
	return state;
}

it("recalls by keyword instead of waiting on an embedder busy with a resumed rebuild", async () => {
	const dir = TempDir.createSync("mnemopi-first-turn-deadline-");
	cleanups.push(() => dir.remove());
	// A bank whose memories have no vectors: opening it with embeddings on resumes the rebuild.
	const writer = openState(dir, { "mnemopi.noEmbeddings": true });
	await writer.memory.remember(MEMORY);
	await writer.dispose({ consolidate: false });

	const embedder = heldEmbedder();
	const state = openState(
		dir,
		{
			"mnemopi.embeddingModel": "openai/text-embedding-3-small",
			"mnemopi.embeddingApiUrl": embedder.url,
			"mnemopi.embeddingApiKey": "test-key",
		},
		50,
	);

	const preparation = await state.beforeAgentStartPrompt("where is the deploy runbook?");

	expect(preparation?.context).toContain(MEMORY);
	// Recall has returned without the embedder's answer. On a loaded runner its request can still be on the way.
	await embedder.arrived;
	expect(embedder.pending()).toBeGreaterThan(0);

	embedder.release();
	await state.memory.flushExtractions();
	using db = new Database(state.memory.dbPath!);
	const vectors = db.query("SELECT COUNT(*) AS n FROM memory_embeddings").get() as { n: number };
	expect(vectors.n).toBe(1);
});
