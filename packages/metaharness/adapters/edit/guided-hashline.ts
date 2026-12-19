import { hashlineFileHash, hashlineFormatHeader } from "@oh-my-pi/pi-natives";
import {
	detectLineEnding,
	normalizeToLF,
	restoreLineEndings,
	stripBom,
} from "@oh-my-pi/pi-coding-agent/edit/normalize";
import { placementsFromDiff } from "@oh-my-pi/typescript-edit-benchmark/hunks";

/** An oracle patch for guided runs, not a prediction of model success. */
export function guidedHashlinePatch(file: string, actual: string, expected: string) {
	const before = stripBom(actual);
	const after = stripBom(expected);
	if (before.bom !== after.bom) return null;
	const source = normalizeToLF(before.text);
	const target = normalizeToLF(after.text);
	if (restoreLineEndings(target, detectLineEnding(before.text)) !== after.text) return null;
	if (source === target || (source && target && source.endsWith("\n") !== target.endsWith("\n"))) return null;
	const placements = placementsFromDiff(source, target);
	const lines = source.split("\n");
	if (lines.at(-1) === "") lines.pop();
	const header = hashlineFormatHeader(file, hashlineFileHash(source));
	const rows = [header];
	for (const { start, oldLen, newLines } of placements) {
		const first = start + 1;
		const anchor =
			oldLen === 0
				? start === lines.length
					? ">$"
					: `<${first}`
				: oldLen === 1
					? String(first)
					: `${first}.=${start + oldLen}`;
		if (newLines.length === 0) {
			rows.push(`CUT ${anchor}`);
			continue;
		}
		rows.push(`PUT ${anchor}:`);
		for (const line of newLines) rows.push(`+${line}`);
	}
	if (!source && target.endsWith("\n")) rows.push("+");
	return { input: rows.join("\n"), placements, lineCount: lines.length, header };
}
