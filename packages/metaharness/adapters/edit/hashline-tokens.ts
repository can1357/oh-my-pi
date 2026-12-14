/** Offline oracle replay. Counts wire text, not provider framing, reasoning or cache charges. */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EditTool, resolveEditToolDescription } from "@oh-my-pi/pi-coding-agent/edit";
import { textContent } from "@oh-my-pi/pi-coding-agent/session/transcript/transcript-entry";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { mergeLineRanges } from "@oh-my-pi/pi-coding-agent/tools/line-ranges";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { countTokens, Encoding } from "@oh-my-pi/pi-natives";
import { TempDir } from "@oh-my-pi/pi-utils";
import { guidedHashlinePatch } from "./guided-hashline";

const { values } = parseArgs({ options: { ranges: { type: "boolean" }, "long-form": { type: "boolean" } } });
const margin = 3;

const archive = new Bun.Archive(
	await Bun.file(join(import.meta.dir, "../../../typescript-edit-benchmark/fixtures.tar.gz")).arrayBuffer(),
);
const files = await archive.files();
const encodings = [Encoding.O200kBase, Encoding.ClaudeV5, Encoding.Qwen3, Encoding.DeepSeekV3];
await using dir = await TempDir.create("omp-hashline-");
const base: ToolSession = {
	cwd: dir.path(),
	hasUI: false,
	hasEditTool: true,
	enableLsp: false,
	getSessionFile: () => null,
	getSessionSpawns: () => null,
	settings: Settings.isolated({ "edit.mode": "hashline", "edit.enforceSeenLines": true }),
};
const readPrompt = new ReadTool({ ...base }).description;
const full = resolveEditToolDescription("hashline", { applyPatchToolType: "function" });
const compact = resolveEditToolDescription("hashline", { editPromptVariant: "compact" });
const counts = encodings.map(encoding => ({
	encoding,
	perRequest: {
		read: countTokens(readPrompt, encoding),
		edit: countTokens(full, encoding),
		compactEdit: countTokens(compact, encoding),
	},
	totals: { readArgs: 0, readReply: 0, editArgs: 0, editReply: 0 },
}));
const diffSha256: Record<string, string> = {};
let edits = 0;
for (const [path, entry] of files) {
	const match = /^fixtures\/([^/]+)\/input\/(.+)$/.exec(path);
	if (!match) continue;
	const [, task, file] = match;
	const target = files.get(`fixtures/${task}/expected/${file}`);
	if (!target) throw new Error(`Missing expected file: ${path}`);
	const actual = Buffer.from(await entry.arrayBuffer());
	const expected = Buffer.from(await target.arrayBuffer());
	if (actual.equals(expected)) continue;
	const patch = guidedHashlinePatch(file, actual.toString(), expected.toString());
	if (!patch) throw new Error(`No patch for ${path}`);
	const ranges = mergeLineRanges(
		patch.placements.map(({ start, oldLen }) => ({
			startLine: Math.max(1, start + 1 - margin),
			endLine: Math.max(1, Math.min(patch.lineCount, start + oldLen + margin)),
		})),
	);
	const selector = values.ranges
		? ranges.map(r => `${r.startLine}-${r.endLine}`).join(",")
		: `${ranges[0].startLine}-${ranges.at(-1)!.endLine}`;
	const destination = dir.join(file);
	await Bun.write(destination, actual);
	const host = { ...base };
	const readArgs = { path: `${file}:${selector}` };
	const readReply = textContent((await new ReadTool(host).execute("read", readArgs)).content, "\n");
	if (!readReply.startsWith(`${patch.header}\n`)) throw new Error(`Missing read anchor: ${path}`);
	const input = values["long-form"] ? patch.input.replace(/^(PUT|CUT) (\d+)(?=:?$)/gm, "$1 $2.=$2") : patch.input;
	const result = await new EditTool(host, "hashline").execute("edit", { input });
	const reply = textContent(result.content, "\n");
	if (result.isError || !(await readFile(destination)).equals(expected)) throw new Error(`${path}: ${reply}`);
	if (!result.details?.diff || result.details.diffOmitted) throw new Error(`Missing full diff: ${path}`);
	diffSha256[`${task}/${file}`] = new Bun.CryptoHasher("sha256").update(result.details.diff).digest("hex");
	const readJson = JSON.stringify(readArgs);
	const editJson = JSON.stringify({ input });
	for (const { encoding, totals } of counts) {
		totals.readArgs += countTokens(readJson, encoding);
		totals.readReply += countTokens(readReply, encoding);
		totals.editArgs += countTokens(editJson, encoding);
		totals.editReply += countTokens(reply, encoding);
	}
	edits++;
}
if (!edits) throw new Error("No changed fixtures");
console.log(JSON.stringify({ edits, counts, diffSha256 }, null, 2));
