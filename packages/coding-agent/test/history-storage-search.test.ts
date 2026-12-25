import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { HistoryStorage } from "@oh-my-pi/pi-coding-agent/session/history-storage";
import { wordQuery } from "@oh-my-pi/pi-coding-agent/session/search-query";
import { TempDir } from "@oh-my-pi/pi-utils";

let tempDir: TempDir | null = null;

async function freshStorage(): Promise<HistoryStorage> {
	tempDir = TempDir.createSync("omp-history-search-");
	HistoryStorage.close();
	return HistoryStorage.open(tempDir.join("history.db"));
}

async function seed(storage: HistoryStorage, prompts: string[]): Promise<void> {
	const writes = prompts.map(prompt => storage.add(prompt, "/tmp/test"));
	vi.advanceTimersByTime(100);
	await Promise.all(writes);
}

beforeEach(() => {
	HistoryStorage.close();
	vi.useFakeTimers();
});

afterEach(async () => {
	HistoryStorage.close();
	vi.useRealTimers();
	if (tempDir) {
		await Bun.sleep(0);
		await tempDir.remove().catch(() => {});
		tempDir = null;
	}
});

describe("HistoryStorage.search", () => {
	it("removes deleted prompts from search and permits reinserting them", async () => {
		const storage = await freshStorage();
		await seed(storage, ["commit one", "commit two"]);
		const deleted = storage.search("commit one", 10)[0]!;
		storage.delete(deleted.id);
		expect(storage.getRecent(10).map(entry => entry.prompt)).toEqual(["commit two"]);
		expect(storage.search("commit", 10).map(entry => entry.prompt)).toEqual(["commit two"]);
		await seed(storage, ["commit one"]);
		expect(storage.search("commit", 10).map(entry => entry.prompt)).toEqual(["commit one", "commit two"]);
	});

	it("removes a deleted prompt at once although only the full-text index folds the query onto it", async () => {
		const storage = await freshStorage();
		// The lowercase query ends in a final sigma, the prompt has a medial one there.
		await seed(storage, ["διόρθωσε το οδοστρωμα"]);
		const query = "ΟΔΟΣ";
		const found = storage.search(query, 5);
		expect(found.map(entry => entry.prompt)).toEqual(["διόρθωσε το οδοστρωμα"]);
		void storage.delete(found[0]!.id);
		expect(storage.search(query, 5)).toEqual([]);
		expect(storage.searchWords(wordQuery(query)!, 5)).toEqual([]);
	});

	it.each([
		[
			"tokenizes punctuation",
			"git-commit",
			["run git commit --amend now", "noise"],
			["run git commit --amend now"],
			10,
		],
		[
			"matches the parts of a punctuated term together",
			"a/b",
			["see a/b path", "alpha and beta note"],
			["see a/b path"],
			10,
		],
		["rejects separately occurring parts", "git-commit", ["commit to git"], [], 10],
		["matches infix case-insensitively", "MIT", ["Recommit The Patch", "noise"], ["Recommit The Patch"], 10],
		[
			"ANDs every infix token",
			"mit amend",
			["commit and amend", "commit only", "amend only"],
			["commit and amend"],
			10,
		],
		[
			"merges FTS and infix results by recency",
			"commit",
			["commit the changes", "precommit hook fix"],
			["precommit hook fix", "commit the changes"],
			10,
		],
		[
			"limits globally sorted results",
			"commit",
			["commit one", "commit two", "precommit three", "precommit four"],
			["precommit four", "precommit three"],
			2,
		],
		["rejects queries without tokens", "---", ["whatever"], [], 10],
		["matches a short token", "go", ["go run main", "node script"], ["go run main"], 10],
		[
			"ANDs a short token and an infix",
			"go mit",
			["go commit changes", "go run main", "commit changes"],
			["go commit changes"],
			10,
		],
	] as const)("%s", async (_name, query, prompts, matches, limit) => {
		const storage = await freshStorage();
		await seed(storage, [...prompts]);
		expect(storage.search(query, limit).map(row => row.prompt)).toEqual([...matches]);
	});
});
