import { Database } from "bun:sqlite";
import { expect, it } from "bun:test";
import type { JudgmentRequest } from "@oh-my-pi/pi-ai";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { JudgmentCache, judgmentStateId } from "../src/judgment/cache";
import { migrateJudgmentCache } from "../src/judgment/cache-migration";
import { JUDGMENT_SAMPLES_PER_QUESTION } from "../src/judgment/cache-prune";
import { nameBatch, passageBatch } from "../src/tools/jfind/questions";

it("prunes an unindexed v2 cache across models without breaking v2 readers or pruning shared states", async () => {
	using temp = TempDir.createSync("omp-judgment-cap-");
	const path = temp.join("cache.db");
	JudgmentCache.open(path).close();
	using db = new Database(path);
	expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 2 });

	const n = JUDGMENT_SAMPLES_PER_QUESTION;
	const extra = 650; // Cross a maintenance batch boundary.
	const sharedAnswer = n + extra + 1;
	db.run(`DROP INDEX judgment_answer_samples;
INSERT INTO judgment_model VALUES(1,'one'),(2,'two');
INSERT INTO judgment_question VALUES(1,'a','noul','A?','null'),(2,'b','noul','B?','null');
WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<${n + extra})
INSERT INTO judgment_state SELECT i,randomblob(32),x'00',1 FROM seq;
INSERT INTO judgment_answer SELECT id,id,1+(id%2),1,'true',1 FROM judgment_state;
INSERT INTO judgment_answer VALUES(${sharedAnswer},2,1,2,'true',1);
INSERT INTO judgment_usage VALUES(1,1,'[1]','p','one',1,1,1,1),(2,2,'[2,${sharedAnswer}]','p','two',1,1,1,1)`);

	await migrateJudgmentCache(path, true);
	expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 2 });
	expect(
		db
			.query(
				"SELECT question,min(id) AS first,max(id) AS last,count(*) AS samples FROM judgment_answer GROUP BY question ORDER BY question",
			)
			.all(),
	).toEqual([
		{ question: 1, first: extra + 1, last: n + extra, samples: n },
		{ question: 2, first: sharedAnswer, last: sharedAnswer, samples: 1 },
	]);
	expect(db.query(`SELECT id FROM judgment_state WHERE id<=${extra}`).all()).toEqual([{ id: 2 }]);
	expect(db.query("SELECT state,results FROM judgment_usage").all()).toEqual([
		{ state: 2, results: `[2,${sharedAnswer}]` },
	]);
	const version = db.query("PRAGMA data_version").get();
	await migrateJudgmentCache(path, true);
	expect(db.query("PRAGMA data_version").get()).toEqual(version);
});

it("rekeys old find answers to current lookups, keeping an already billed current answer on conflict", async () => {
	using temp = TempDir.createSync("omp-judgment-find-rekey-");
	const path = temp.join("cache.db");
	const cache = JudgmentCache.open(path);
	try {
		using db = new Database(path);
		const query = 'how does "foo" work?\nCheck the parser.';
		const file = nameBatch("project", query, [{ path: "/p/parser.ts", rel: "parser.ts", size: 12 }]);
		const other = nameBatch("project", query, [{ path: "/p/index.ts", rel: "index.ts", size: 15 }]);
		const passage = passageBatch(query, "parser.ts", [{ start: 1, end: 1, text: "L1| parse();", score: 1 }]);
		const oldFile = (name: string) =>
			`Is the file tagged e000 ("${name}") likely to contain what this search is looking for: "${query}"? Judge by its name, size, and place in \`tree\`; apply \`criteria.file\`.`;
		const oldPassage = `Does \`passages.p00\` substantively implement, define, or explain part of "${query}"? Apply \`criteria\`.`;
		for (const [i, request] of [file, other, passage].entries()) {
			const cached = cache.lookup("model", request);
			db.query("INSERT INTO judgment_state VALUES(?,unhex(?),?,1)").run(
				i + 1,
				cached.stateId,
				Bun.zstdCompressSync(cached.state),
			);
		}
		db.run("INSERT INTO judgment_model VALUES(1,'model')");
		const question = db.query("INSERT INTO judgment_question VALUES(?,?,'noul',?,'null')");
		question.run(1, "e000", oldFile("parser.ts"));
		question.run(2, "e000", oldFile("index.ts"));
		question.run(3, "p00", oldPassage);
		question.run(4, "e000", file.questions.e000!.instructions);
		const answer = db.query("INSERT INTO judgment_answer VALUES(?,?,1,?,?,1)");
		answer.run(10, 1, 4, '{"type":"noul","noul":0.9}');
		answer.run(20, 1, 1, '{"type":"noul","noul":0.1}');
		answer.run(30, 2, 2, '{"type":"noul","noul":0.2}');
		answer.run(40, 3, 3, '{"type":"noul","noul":0.3}');
		db.run("INSERT INTO judgment_usage VALUES(1,1,'[20]','p','model',1,1,1,1)");
		expect(cache.lookup("model", other).answers).toEqual({});

		await migrateJudgmentCache(path, true);
		expect(cache.lookup("model", file).answers).toEqual({ e000: { type: "noul", noul: 0.9 } });
		expect(cache.lookup("model", other).answers).toEqual({ e000: { type: "noul", noul: 0.2 } });
		expect(cache.lookup("model", passage).answers).toEqual({ p00: { type: "noul", noul: 0.3 } });
		expect(db.query("SELECT count(*) AS questions FROM judgment_question").get()).toEqual({ questions: 2 });
		expect(db.query("SELECT results FROM judgment_usage").get()).toEqual({ results: "[10]" });
	} finally {
		cache.close();
	}
});

const LEGACY_SCHEMA = `
CREATE TABLE states (id TEXT PRIMARY KEY, state TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE oracle (id INTEGER PRIMARY KEY AUTOINCREMENT, state TEXT REFERENCES states(id), model TEXT, name TEXT, type TEXT, instruction TEXT, criteria TEXT, answer TEXT, created_at INTEGER,
 UNIQUE(state,model,name,type,instruction,criteria));
CREATE TABLE usage (id INTEGER PRIMARY KEY AUTOINCREMENT, state TEXT REFERENCES states(id), results TEXT, provider TEXT, model TEXT, input_tokens INTEGER, output_tokens INTEGER, price REAL, created_at INTEGER);
CREATE INDEX idx_usage_state ON usage(state);`;

function seed(db: Database, state: string): JudgmentRequest {
	const request: JudgmentRequest = {
		state,
		questions: { a: { type: "noul", instructions: "A?" }, b: { type: "noul", instructions: "B?" } },
	};
	const hash = judgmentStateId(request);
	db.run(LEGACY_SCHEMA);
	db.query("INSERT INTO states VALUES(?,?,3)").run(hash, JSON.stringify(state));
	const answer = db.query("INSERT INTO oracle VALUES(?,?,'model',?,'noul',?,'null',?,4)");
	answer.run(90, hash, "a", "A?", '{"type":"noul","noul":0.6}');
	answer.run(100, hash, "b", "B?", '{"type":"noul","noul":0.4}');
	db.query("INSERT INTO usage VALUES(1,?,'[100,90]','provider','served-model',10,20,1.25,5)").run(hash);
	return request;
}

it("resumes previously committed answer batches before translating their billed references", async () => {
	using temp = TempDir.createSync("omp-judgment-resume-");
	const path = temp.join("cache.db");
	using db = new Database(path);
	seed(db, "resume");
	db.run(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<512)
INSERT INTO oracle SELECT 100+i,state,model,'q'||i,type,instruction,criteria,answer,created_at FROM n,oracle WHERE id=90;
UPDATE usage SET results='[90,612]'`);
	JudgmentCache.open(path).close();
	db.run(`CREATE TRIGGER stop_batch BEFORE INSERT ON judgment_answer WHEN (SELECT name FROM judgment_question WHERE id=new.question)='q512'
BEGIN SELECT raise(ABORT,'interrupted'); END`);
	await expect(migrateJudgmentCache(path, true)).rejects.toThrow("interrupted");
	db.run("DROP TRIGGER stop_batch");
	await migrateJudgmentCache(path, true);
	expect(
		db
			.query(`SELECT q.name FROM judgment_usage u, json_each(u.results) r JOIN judgment_answer a ON a.id=r.value
JOIN judgment_question q ON q.id=a.question ORDER BY r.key`)
			.all(),
	).toEqual([{ name: "a" }, { name: "q512" }]);
});

it("keeps billed requests whose legacy answers are missing, dropping only the unresolvable references", async () => {
	using temp = TempDir.createSync("omp-judgment-missing-");
	const path = temp.join("cache.db");
	using db = new Database(path);
	const hash = judgmentStateId(seed(db, "missing"));
	const usage = db.query("INSERT INTO usage VALUES(?,?,?,?,?,?,?,?,?)");
	usage.run(2, hash, "[100,7,90,8]", "partial", "model-2", 11, 21, 2.5, 6);
	usage.run(3, hash, "[7,8]", "none", "model-3", 12, 22, 5, 7);

	await migrateJudgmentCache(path, true);
	expect(
		db
			.query(`SELECT (SELECT json_group_array(q.name ORDER BY r.key) FROM json_each(u.results) r
 LEFT JOIN judgment_answer a ON a.id=r.value LEFT JOIN judgment_question q ON q.id=a.question) AS names,
 provider,model,input_tokens,output_tokens,price,created_at FROM judgment_usage u ORDER BY price`)
			.values(),
	).toEqual([
		['["b","a"]', "provider", "served-model", 10, 20, 1.25, 5],
		['["b","a"]', "partial", "model-2", 11, 21, 2.5, 6],
		["[]", "none", "model-3", 12, 22, 5, 7],
	]);
});

it("finishes a multi-batch migration when requests with missing answers precede intact ones", async () => {
	using temp = TempDir.createSync("omp-judgment-missing-batches-");
	const path = temp.join("cache.db");
	using db = new Database(path);
	seed(db, "batches");
	const bad = 600; // Cross a maintenance batch boundary.
	db.run(`UPDATE usage SET id=${bad + 1};
WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<${bad})
INSERT INTO usage SELECT i,state,'[7,8]',provider,model,input_tokens,output_tokens,price,created_at FROM n,usage WHERE id=${bad + 1}`);

	await migrateJudgmentCache(path, true);
	expect(
		db
			.query(
				"SELECT count(*) AS requests,sum(input_tokens) AS input,sum(output_tokens) AS output,sum(price) AS price FROM judgment_usage",
			)
			.get(),
	).toEqual({ requests: 601, input: 6010, output: 12020, price: 751.25 });
	expect(
		db
			.query(
				"SELECT json_array_length(results) AS answers,count(*) AS requests FROM judgment_usage GROUP BY 1 ORDER BY 1",
			)
			.all(),
	).toEqual([
		{ answers: 0, requests: bad },
		{ answers: 2, requests: 1 },
	]);
	expect(
		db
			.query(
				"SELECT name FROM sqlite_schema WHERE name IN ('states','oracle','usage','judgment_legacy_answer','judgment_vacuum_pending')",
			)
			.all(),
	).toEqual([]);
	expect(db.query("PRAGMA auto_vacuum").get()).toEqual({ auto_vacuum: 2 });

	const version = db.query("PRAGMA data_version").get();
	await migrateJudgmentCache(path, true);
	expect(db.query("PRAGMA data_version").get()).toEqual(version);
});

it("completes when a legacy state has no answers left, then prunes that state with its billed requests", async () => {
	using temp = TempDir.createSync("omp-judgment-missing-state-");
	const path = temp.join("cache.db");
	using db = new Database(path);
	const kept = judgmentStateId(seed(db, "answered"));
	const orphan = judgmentStateId({ state: "unanswered", questions: {} });
	db.query("INSERT INTO states VALUES(?,?,3)").run(orphan, JSON.stringify("unanswered"));
	db.query("INSERT INTO usage VALUES(2,?,'[7,8]','provider','served-model',10,20,1.25,5)").run(orphan);

	await migrateJudgmentCache(path, true);
	// Retention policy: a state without answers is dropped together with its billing rows.
	expect(
		db
			.query(
				"SELECT lower(hex(s.hash)) AS state,u.price FROM judgment_state s LEFT JOIN judgment_usage u ON u.state=s.id",
			)
			.all(),
	).toEqual([{ state: kept, price: 1.25 }]);
	expect(db.query("SELECT count(*) AS requests FROM judgment_usage").get()).toEqual({ requests: 1 });
	expect(
		db
			.query("SELECT name FROM sqlite_schema WHERE name IN ('states','oracle','usage','judgment_vacuum_pending')")
			.all(),
	).toEqual([]);
});

it("migrates and compacts old judgments without losing billed references or hiding later legacy writes", async () => {
	using temp = TempDir.createSync("omp-judgment-migrate-");
	const path = temp.join("cache.db");
	using db = new Database(path);
	const first = seed(db, "first");
	const cache = JudgmentCache.open(path);
	try {
		expect(cache.lookup("model", first).answers).toEqual({});
		const hash = judgmentStateId(first);
		// A newer client already billed this answer while the daemon was offline.
		db.query("INSERT INTO judgment_state VALUES(7,unhex(?),?,10)").run(
			hash,
			Bun.zstdCompressSync(JSON.stringify(first.state)),
		);
		db.run(`INSERT INTO judgment_model VALUES(8,'model'); INSERT INTO judgment_question VALUES(9,'a','noul','A?','null');
INSERT INTO judgment_answer VALUES(12,7,8,9,'{"type":"noul","noul":0.9}',10)`);
		expect(cache.lookup("model", first).answers).toEqual({ a: { type: "noul", noul: 0.9 } });
		await migrateJudgmentCache(path, true);
		expect(cache.lookup("model", first).answers).toEqual({
			a: { type: "noul", noul: 0.9 },
			b: { type: "noul", noul: 0.4 },
		});
		const billed = db.query<
			{ name: string; answer: string; price: number },
			[]
		>(`SELECT q.name,a.answer,u.price FROM judgment_usage u, json_each(u.results) r
JOIN judgment_answer a ON a.id=r.value JOIN judgment_question q ON q.id=a.question ORDER BY u.id,r.key`);
		expect(billed.all()).toEqual([
			{ name: "b", answer: '{"type":"noul","noul":0.4}', price: 1.25 },
			{ name: "a", answer: '{"type":"noul","noul":0.9}', price: 1.25 },
		]);
		expect(db.query("PRAGMA auto_vacuum").get()).toEqual({ auto_vacuum: 2 });
		const version = db.query("PRAGMA data_version").get();
		await migrateJudgmentCache(path, true);
		expect(db.query("PRAGMA data_version").get()).toEqual(version);

		// Old builds recreate v1 with reused primary keys; their billed results still refer to the new state.
		const late = seed(db, "another state");
		await migrateJudgmentCache(path, true);
		expect(cache.lookup("model", late).answers).toEqual({
			a: { type: "noul", noul: 0.6 },
			b: { type: "noul", noul: 0.4 },
		});
		expect(billed.all().slice(2)).toEqual([
			{ name: "b", answer: '{"type":"noul","noul":0.4}', price: 1.25 },
			{ name: "a", answer: '{"type":"noul","noul":0.6}', price: 1.25 },
		]);
		const row = db
			.query<{ content: Uint8Array }, [string]>("SELECT content FROM judgment_state WHERE hash=unhex(?)")
			.get(judgmentStateId(late));
		expect(Bun.zstdDecompressSync(row!.content).toString()).toBe(JSON.stringify(late.state));
	} finally {
		cache.close();
	}
});

it("keeps over-limit answers, unanswered states and billed requests with pruning off, until it is turned on", async () => {
	using temp = TempDir.createSync("omp-judgment-keep-");
	const path = temp.join("cache.db");
	using db = new Database(path);
	const answered = judgmentStateId(seed(db, "answered"));
	const orphan = judgmentStateId({ state: "unanswered", questions: {} });
	db.query("INSERT INTO states VALUES(?,?,3)").run(orphan, JSON.stringify("unanswered"));
	db.query("INSERT INTO usage VALUES(2,?,'[7,8]','partial','model-2',11,21,2.5,6)").run(orphan);
	JudgmentCache.open(path).close();
	// Together with the legacy answer to the same question, one more than the retention limit.
	db.run(`INSERT INTO judgment_model VALUES(1,'model');
INSERT INTO judgment_question VALUES(1,'a','noul','A?','null');
WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<${JUDGMENT_SAMPLES_PER_QUESTION})
INSERT INTO judgment_state SELECT i,randomblob(32),x'00',1 FROM seq;
INSERT INTO judgment_answer SELECT id,id,1,1,'true',1 FROM judgment_state;
INSERT INTO judgment_usage VALUES(1,1,'[1]','oldest','model',1,1,1,1)`);
	const kept = () => ({
		answers: db.query("SELECT count(*) AS n FROM judgment_answer WHERE question=1").values()[0]![0],
		billed: db
			.query(`SELECT u.provider,u.results='[]' AS empty,u.model,u.input_tokens,u.output_tokens,u.price,u.created_at
FROM judgment_usage u JOIN judgment_state s ON s.id=u.state ORDER BY u.price`)
			.values(),
		states: db.query("SELECT hash FROM judgment_state WHERE hash IN (unhex(?),unhex(?))").all(answered, orphan)
			.length,
	});

	await migrateJudgmentCache(path, false);
	const everything = {
		answers: JUDGMENT_SAMPLES_PER_QUESTION + 1,
		billed: [
			["oldest", 0, "model", 1, 1, 1, 1],
			["provider", 0, "served-model", 10, 20, 1.25, 5],
			["partial", 1, "model-2", 11, 21, 2.5, 6],
		],
		states: 2,
	};
	expect(kept()).toEqual(everything);
	expect(
		db
			.query("SELECT name FROM sqlite_schema WHERE name IN ('states','oracle','usage','judgment_vacuum_pending')")
			.all(),
	).toEqual([]);
	expect(db.query("PRAGMA auto_vacuum").get()).toEqual({ auto_vacuum: 2 });
	await migrateJudgmentCache(path, false);
	expect(kept()).toEqual(everything);

	await migrateJudgmentCache(path, true);
	expect(kept()).toEqual({
		answers: JUDGMENT_SAMPLES_PER_QUESTION,
		billed: [["provider", 0, "served-model", 10, 20, 1.25, 5]],
		states: 1,
	});
});
