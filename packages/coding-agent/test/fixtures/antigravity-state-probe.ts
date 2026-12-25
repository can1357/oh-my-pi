import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	accountsForRequest,
	clearAccountFailure,
	isAccountCooling,
	markAccountFailure,
	nextAccountReadyAt,
} from "../../src/antigravity/accounts";
import { accountsFile, accountsRoot } from "../../src/antigravity/cli";
import { rankAccounts, usageGroups } from "../../src/antigravity/usage";

const id = "abcdefabcdefabcdefabcdef";
const account = { id, email: "probe@example.com", home: path.join(accountsRoot, id) };
await Bun.write(accountsFile, JSON.stringify([account]));
const now = Date.now();
await Bun.write(path.join(accountsRoot, "cooldowns", `${id}.gemini.json`), JSON.stringify(now - 1));
await Promise.all([
	clearAccountFailure(id, "gemini"),
	markAccountFailure(id, 120_000, "gemini"),
	markAccountFailure(id, 30_000, "gemini"),
]);
const longest = await nextAccountReadyAt([account], "gemini");
await Bun.write(path.join(accountsRoot, "cooldowns.json"), JSON.stringify({ [`${id}:gemini`]: now + 20_000 }));
await accountsForRequest(undefined, undefined, "gemini");
const migrated = await nextAccountReadyAt([account], "gemini");

const candidates = ["exhausted", "unavailable", "available"].map(name => ({
	id: name,
	email: `${name}@example.com`,
	home: path.join(accountsRoot, name),
}));
for (const item of candidates) await fs.mkdir(item.home);
const ranked = await rankAccounts(candidates, "gemini-4-carbon");
const failed = candidates[1]!;
await Bun.write(path.join(failed.home, "recovered"), "");
const cached = await rankAccounts(candidates, "gemini-4-carbon");
const refreshed = await usageGroups(failed, undefined, true);
console.log(
	JSON.stringify({
		longestKept: longest !== undefined && longest >= now + 120_000 && migrated === longest,
		otherFamilyReady: !(await isAccountCooling(id, "claude")),
		ranked: ranked.map(item => item.id),
		cached: cached.map(item => item.id),
		refreshed: refreshed?.[0]?.buckets[0]?.remaining_fraction,
	}),
);
