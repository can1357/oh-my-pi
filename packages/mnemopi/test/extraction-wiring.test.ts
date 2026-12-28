import { describe, expect, it, spyOn } from "bun:test";
import { embed } from "@oh-my-pi/pi-mnemopi/core/embeddings";
import { callRemoteLlm } from "@oh-my-pi/pi-mnemopi/core/local-llm";
import { Mnemopi, type MnemopiOptions } from "@oh-my-pi/pi-mnemopi/core/memory";
import { withMnemopiRuntimeOptions } from "@oh-my-pi/pi-mnemopi/core/runtime-options";
import { environment, owned } from "./helpers/Umnemopi1";

function memory(llm: MnemopiOptions["llm"]) {
	return owned(new Mnemopi({ sessionId: "extract-wiring", dbPath: ":memory:", llm, embeddings: false }));
}

const LLM_URL = "http://remote.test/v1";
const LLM_MODEL = "remote-model";
const llmResponse = (content: string) => Response.json({ choices: [{ message: { content } }] });
const stubFetch = (respond: () => Response) =>
	spyOn(globalThis, "fetch").mockImplementation(Object.assign(async () => respond(), { preconnect: () => {} }));

describe("background fact extraction", () => {
	it.each([false, true])("invokes the configured extractor only when extract=%s", async extract => {
		let calls = 0;
		using store = memory(() => {
			calls++;
			return "The user prefers dark roast coffee";
		});
		store.remember("I love dark roast coffee", { source: "test", extract });
		await store.flushExtractions();
		expect(calls).toBe(extract ? 1 : 0);
		const facts = store.beam.factRecall("dark roast coffee", 5).map(fact => fact.content);
		expect(facts).toEqual(extract ? ["The user prefers dark roast coffee"] : []);
	});

	it("stores every plain-line fact past the fifth", async () => {
		const lines = Array.from({ length: 8 }, (_, index) => `Runbook step ${index + 1} restarts the gateway`);
		using store = memory(() => lines.join("\n"));
		const id = store.remember("A long runbook memory with eight steps.", { extract: true });
		await store.flushExtractions();
		expect(store.conn.query("SELECT object FROM facts WHERE source_msg_id = ? ORDER BY rowid").all(id)).toEqual(
			lines.map(object => ({ object })),
		);
	});

	it("routes structured LLM categories into MEMORIA and KG tables", async () => {
		const triple = { subject: "Mnemopi", predicate: "uses", object: "SQLite" };
		const instruction = "Always use tabs";
		const preference = "Dislikes blur + fade without slide";
		const date = "2026-07-03";
		const description = `${date} launch rehearsal`;
		using store = memory(() =>
			JSON.stringify({
				facts: ["Ada works at Example Corp"],
				instructions: [instruction],
				preferences: [preference],
				timelines: [description],
				kg: [triple],
			}),
		);
		store.remember("Ada works at Example Corp and dislikes blur fades.", { extract: true });
		await store.flushExtractions();
		for (const [query, expected] of [
			["SELECT instruction FROM memoria_instructions", { instruction }],
			["SELECT preference FROM memoria_preferences", { preference }],
			["SELECT date, description FROM memoria_timelines", { date, description }],
			["SELECT subject, predicate, object FROM memoria_kg", triple],
			["SELECT subject, predicate, object FROM triples", triple],
		] as const)
			expect(store.conn.query(query).all()).toEqual([expected]);
		expect(
			store.conn.query("SELECT subject, predicate, object FROM facts WHERE object = ?").all(instruction),
		).toEqual([{ subject: "fact", predicate: "entity", object: instruction }]);
	});

	it("sends extractText instead of retained transcript to the extractor", async () => {
		const user = "I prefer tabs.";
		const assistant = "The parser never initializes.";
		let prompt = "";
		using store = memory(text => {
			prompt = text;
			return "The user prefers tabs";
		});
		const id = store.remember(`${user}\n${assistant}`, { extract: true, extractText: user });
		await store.flushExtractions();
		expect(prompt).toContain(user);
		expect(prompt).not.toContain(assistant);
		expect(store.get(id)).toMatchObject({ content: `${user}\n${assistant}` });
		expect(store.beam.factRecall("tabs", 5).map(fact => fact.content)).toEqual(["The user prefers tabs"]);
	});

	it("keeps a memory recallable when LLM extraction is disabled", async () => {
		using store = memory(false);
		const id = store.remember("Some opaque payload with no extractable facts: zzz qqq.", { extract: true });
		await store.flushExtractions();
		expect((await store.recall("opaque payload", 5)).map(row => row.id)).toContain(id);
	});

	it("uses the configured remote endpoint and model in background extraction", async () => {
		using _settings = environment({ MNEMOPI_LLM_ENABLED: "true", MNEMOPI_LLM_BASE_URL: undefined });
		const fact = "Remote runtime config fact";
		const request = stubFetch(() => llmResponse(JSON.stringify({ facts: [fact] })));
		try {
			using store = memory({ enabled: true, baseUrl: LLM_URL, model: LLM_MODEL });
			store.remember("I prefer deterministic tests.", { extract: true });
			await store.flushExtractions();
			expect(request).toHaveBeenCalledTimes(1);
			const [url, init] = request.mock.calls[0] ?? [];
			expect(String(url)).toBe(`${LLM_URL}/chat/completions`);
			expect(JSON.parse(String(init?.body))).toMatchObject({ model: LLM_MODEL });
			expect(store.beam.factRecall("runtime config", 5).map(row => row.content)).toEqual([fact]);
		} finally {
			request.mockRestore();
		}
	});
});

it.each(["embedding", "LLM"] as const)("checks remote authorization on every %s request", async kind => {
	let allowed = false;
	const request = stubFetch(() =>
		kind === "embedding" ? Response.json({ data: [{ embedding: [0.25, 0.75] }] }) : llmResponse("ok"),
	);
	try {
		const allowRemote = () => allowed;
		const embeddings = { model: "openai/text-embedding-test", apiUrl: "https://embedding.test/v1", allowRemote };
		const llm = { enabled: true, baseUrl: LLM_URL, model: LLM_MODEL, allowRemote };
		await withMnemopiRuntimeOptions({ embeddings, llm }, async () => {
			const run = (text: string) => (kind === "embedding" ? embed([text]) : callRemoteLlm(text, 0));
			expect(await run("first")).toBeNull();
			expect(request).not.toHaveBeenCalled();
			allowed = true;
			expect(await run("second")).toEqual(kind === "embedding" ? [new Float32Array([0.25, 0.75])] : "ok");
			expect(request).toHaveBeenCalledTimes(1);
			allowed = false;
			expect(await run("third")).toBeNull();
			expect(request).toHaveBeenCalledTimes(1);
		});
	} finally {
		request.mockRestore();
	}
});
