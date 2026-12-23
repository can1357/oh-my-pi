/**
 * The daemon `predict` module with the real `ngram` `TextPredictor`, driven
 * through the module's `open`/`call`/`flush`/`stop` contract in a temp agent dir.
 *
 * The ngram engine ignores `feedback` by design (`crates/predict/src/ngram/mod.rs`:
 * accepted words are learned when the prompt is submitted), so learning is
 * observed through `history.db` ingestion.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { TextPredictor } from "@oh-my-pi/pi-natives";
import * as asyncUtils from "@oh-my-pi/pi-utils/async";
import type { ModuleClient, ModuleContext, ModuleUnit } from "../../src/daemon/module";
import { predictModule } from "../../src/daemon/modules/predict";
import { GLOBAL_SCOPE, type UnitSnapshot } from "../../src/daemon/protocol";
import * as foreignHistory from "../../src/predict/foreign-history";
import { PredictionHistory } from "../../src/predict/history-reader";
import type { HistoryReply, HistoryRequest } from "../../src/predict/history-worker";
import {
	type TextPredictCallMethod,
	type TextPredictCalls,
	type TextPredictReply,
	textPredictKey,
} from "../../src/predict/protocol";
import * as smollmWeights from "../../src/predict/smollm-weights";

const CLIENT: ModuleClient = { connectionId: "predict-test", pid: process.pid, build: "test" };
// The predict module uses no core services.
const CONTEXT = {} as ModuleContext;

/** Prompts teaching the non-dictionary word `zqorbit` (graduates after a few typed uses). */
const ZQORBIT_PROMPTS = [
	"please check the zqorbit value",
	"now check the zqorbit value again",
	"can you check the zqorbit value once more",
	"check the zqorbit value before the release",
];
const COMPLETE = { method: "ngram", before: "please check the ", prefix: "zq" } as const;

function appendHistory(agentDir: string, prompts: string[]): void {
	const db = new Database(path.join(agentDir, "history.db"));
	try {
		db.run(
			"CREATE TABLE IF NOT EXISTS history (id INTEGER PRIMARY KEY AUTOINCREMENT, prompt TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL DEFAULT 0)",
		);
		const insert = db.query("INSERT INTO history (prompt) VALUES (?)");
		for (const prompt of prompts) insert.run(prompt);
	} finally {
		db.close();
	}
}

function rawCall(unit: ModuleUnit, method: string, params: unknown): Promise<unknown> {
	return predictModule.call!(CONTEXT, method, params, CLIENT, {
		snapshot: { id: "predict-unit" } as UnitSnapshot,
		unit,
	});
}

async function call<M extends TextPredictCallMethod>(
	unit: ModuleUnit,
	method: M,
	params: TextPredictCalls[M]["params"],
): Promise<TextPredictCalls[M]["result"]> {
	const result = (await rawCall(unit, method, params)) as TextPredictReply<TextPredictCalls[M]["result"]>;
	if (!result.ok) throw new Error(result.error);
	return result.value;
}

async function suggestion(unit: ModuleUnit): Promise<string | undefined> {
	return (await call(unit, "complete", COMPLETE))?.suffix;
}

describe("daemon predict module", () => {
	let root: string;
	const open: ModuleUnit[] = [];

	beforeEach(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-predict-module-"));
		// Empty-state engines would otherwise learn this machine's Claude Code / Codex prompts.
		vi.spyOn(foreignHistory, "readForeignPrompts").mockResolvedValue([]);
	});

	afterEach(async () => {
		for (const unit of open.splice(0)) await unit.stop("test done");
		vi.restoreAllMocks();
		await fs.rm(root, { recursive: true, force: true });
	});

	/** An agent dir seeded with `prompts` in its history. */
	async function agentDir(name: string, prompts: string[]): Promise<string> {
		const dir = path.join(root, name);
		await fs.mkdir(dir, { recursive: true });
		appendHistory(dir, prompts);
		return dir;
	}

	async function openUnit(agentDir: string): Promise<ModuleUnit> {
		const unit = await predictModule.open(CONTEXT, {
			unitId: `predict-${open.length}`,
			scope: GLOBAL_SCOPE,
			key: textPredictKey(agentDir),
			params: {
				agentDir,
				historyDbPath: path.join(agentDir, "history.db"),
				modelDir: path.join(agentDir, "models", "smollm"),
				stateDirs: {
					ngram: path.join(agentDir, "predict", "ngram"),
					smollm: path.join(agentDir, "predict", "smollm"),
					apple: path.join(agentDir, "predict", "apple"),
				},
			},
			client: CLIENT,
		});
		open.push(unit);
		return unit;
	}

	it("`sync` learns history rows added after open, ingesting only rows past the cursor", async () => {
		const dir = await agentDir("learn", ["start the build"]);
		const unit = await openUnit(dir);
		// The first call opens the engine, which ingests the existing rows.
		expect(await suggestion(unit)).not.toBe("orbit");
		expect(await call(unit, "sync", {})).toEqual({ ingested: 0 });

		// Re-feeding history would skew counts.
		appendHistory(dir, ZQORBIT_PROMPTS);
		expect(await call(unit, "sync", {})).toEqual({ ingested: ZQORBIT_PROMPTS.length });
		expect(await call(unit, "sync", {})).toEqual({ ingested: 0 });
		expect(await suggestion(unit)).toBe("orbit");
	});

	it("lets the daemon release a history lock while a sync is waiting for it", async () => {
		const dir = await agentDir("locked", []);
		const unit = await openUnit(dir);
		expect(await suggestion(unit)).not.toBe("orbit");
		appendHistory(dir, ZQORBIT_PROMPTS);

		using db = new Database(path.join(dir, "history.db"));
		db.run("BEGIN EXCLUSIVE");
		// A synchronous SQLite reader on this event loop times out before the commit can run.
		const unlock = setImmediate(() => db.run("COMMIT"));
		try {
			expect(await call(unit, "sync", {})).toEqual({ ingested: ZQORBIT_PROMPTS.length });
			expect(await suggestion(unit)).toBe("orbit");
		} finally {
			clearImmediate(unlock);
		}
	});

	it("refuses new history reads until a timed-out page replies, even with an error", async () => {
		const dir = await agentDir("timeout", ["first", "second"]);
		const history = new PredictionHistory(path.join(dir, "history.db"));
		try {
			const withTimeout = asyncUtils.withTimeout;
			let reply!: () => void;
			{
				using post = vi.spyOn(Worker.prototype, "postMessage").mockImplementationOnce(function (
					this: Worker,
					{ id }: HistoryRequest,
				) {
					const data: HistoryReply = { id, error: "locked" };
					reply = () => this.dispatchEvent(new MessageEvent("message", { data }));
				});
				using _timeout = vi
					.spyOn(asyncUtils, "withTimeout")
					.mockImplementationOnce((promise, _ms, timeout) => withTimeout(promise, 0, timeout));
				await expect(history.read(0, 1)).rejects.toThrow(/timed out/);
				await expect(history.read(0, 1)).rejects.toThrow(/busy/);
				expect(post).toHaveBeenCalledTimes(1);
			}

			reply();
			expect(await Promise.all([history.read(0, 1), history.read(1, 1)])).toEqual([
				{ cursor: 1, prompts: ["first"] },
				{ cursor: 2, prompts: ["second"] },
			]);
		} finally {
			history.close();
		}
	});

	it("keeps two agent dirs isolated: one dir's history never leaks into the other's suggestions", async () => {
		const taught = await agentDir("taught", ZQORBIT_PROMPTS);
		const fresh = await agentDir("fresh", ["start the build"]);
		expect(textPredictKey(taught)).not.toBe(textPredictKey(fresh));
		expect(await suggestion(await openUnit(taught))).toBe("orbit");
		expect(await suggestion(await openUnit(fresh))).not.toBe("orbit");
	});

	it("returns engine and request failures as `{ ok: false }` instead of rejecting", async () => {
		const unit = await openUnit(await agentDir("errors", []));
		expect(await rawCall(unit, "complete", { method: "ngram", before: COMPLETE.before })).toEqual({
			ok: false,
			error: "predict: prefix must be a string",
		});
		expect(await rawCall(unit, "rewind", {})).toEqual({ ok: false, error: "predict: unknown call rewind" });
	});

	it("keeps serving and learning n-gram completions when a ready SmolLM worker stops, then retries", async () => {
		const dir = await agentDir("smollm-stops", ZQORBIT_PROMPTS);
		const unit = await openUnit(dir);
		// Open the real n-gram engine before simulating a SmolLM worker that
		// loads successfully but stops on its first prediction.
		expect(await suggestion(unit)).toBe("orbit");
		vi.spyOn(smollmWeights, "smolLmWeightsReady").mockResolvedValue(true);
		const now = Date.now();
		const clock = vi.spyOn(Date, "now").mockReturnValue(now);
		let stopsOnComplete = true;
		vi.spyOn(TextPredictor.prototype, "ready").mockImplementation(async function (this: TextPredictor) {
			const willStop = stopsOnComplete;
			stopsOnComplete = false;
			let stopped = false;
			const stoppedError = new Error("text prediction engine stopped");
			this.complete = async () => {
				if (!willStop) return { suffix: "uibble", confidence: 1 };
				stopped = true;
				throw stoppedError;
			};
			this.observe = this.persist = async () => {
				if (stopped) throw stoppedError;
			};
		});

		const query: TextPredictCalls["complete"]["params"] = { ...COMPLETE, method: "smollm" };
		expect((await call(unit, "complete", query))?.suffix).toBe("orbit");
		appendHistory(dir, ["check the zqorbit calculation twice"]);
		expect(await call(unit, "sync", {})).toEqual({ ingested: 1 });
		expect((await call(unit, "complete", query))?.suffix).toBe("orbit");

		clock.mockReturnValue(now + 60_000);
		expect((await call(unit, "complete", query))?.suffix).toBe("uibble");
	});

	it("`stop` frees its native engines instead of leaving them to GC", async () => {
		const unit = await openUnit(await agentDir("frees", ZQORBIT_PROMPTS));
		const predictors: TextPredictor[] = [];
		const ready = TextPredictor.prototype.ready;
		vi.spyOn(TextPredictor.prototype, "ready").mockImplementation(function (this: TextPredictor) {
			predictors.push(this);
			return ready.call(this);
		});
		expect(await suggestion(unit)).toBe("orbit");
		expect(predictors).toHaveLength(1);

		await unit.stop("ps stop");
		await expect(predictors[0].complete(COMPLETE.before, COMPLETE.prefix)).rejects.toThrow(
			"text prediction engine stopped",
		);
	});

	it.each(["flush", "stop"] as const)(
		"`%s` persists learned state: a reopened unit completes the same without re-ingesting",
		async how => {
			const dir = await agentDir(`persist-${how}`, ZQORBIT_PROMPTS);
			const first = await openUnit(dir);
			const before = await call(first, "complete", COMPLETE);
			expect(before?.suffix).toBe("orbit");
			if (how === "flush") await first.flush!();
			else {
				await first.stop("idle");
				open.splice(open.indexOf(first), 1);
			}
			// Without history the only source of `zqorbit` is the persisted state.
			await fs.rm(path.join(dir, "history.db"));

			const reopened = await openUnit(dir);
			expect(await call(reopened, "complete", COMPLETE)).toEqual(before);
			expect(await call(reopened, "sync", {})).toEqual({ ingested: 0 });
		},
	);
});
