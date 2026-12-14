/** Read-only header recognition for edit previews and saved transcripts; never validates operations. */
export type PatchInputDialect = "sloppy" | "historical_sloppy" | "apply_patch";

// Only the first section selects a dialect. Later markers of other dialects can be literal source.
const COLON_START = /^(?:[ \t]*\r?\n)*@@:(?:begin(?=\r?\n|$)|open(?= |\r?\n|$))/;
const STARRED_START =
	/^(?:[ \t]*\r?\n)*(?:\*{3}[ \t]+Begin Patch[ \t]*\r?\n(?:[ \t]*\r?\n)*)?\*{3}[ \t]+(Edit|Add|Update|Delete)[ \t]+File:/i;
// Like the apply_patch parser: an optional `<<EOF` wrapper (its closing `EOF` may still be streaming), then
// `*** Begin Patch`, and a first file header the parser trims before matching.
const APPLY_PATCH_START =
	/^\s*(?:<<(?:EOF|'EOF'|"EOF")\r?\n[ \t]*)?\*{3} Begin Patch[ \t]*\r?\n(?:[ \t]*\r?\n)*[ \t]*\*{3} (?:Add|Update|Delete) File:/;

export function patchInputDialect(input: string): PatchInputDialect | undefined {
	if (COLON_START.test(input)) return "sloppy";
	if (APPLY_PATCH_START.test(input)) return "apply_patch";
	const header = STARRED_START.exec(input);
	return header ? (header[1].toLowerCase() === "edit" ? "historical_sloppy" : "apply_patch") : undefined;
}

function decodePath(raw: string): string | undefined {
	if (!raw.startsWith('"')) return raw || undefined;
	try {
		const path: unknown = JSON.parse(raw);
		return typeof path === "string" && path !== "" ? path : undefined;
	} catch {
		return undefined;
	}
}

/** An unescaped column-zero @@:open header, including JSON-quoted paths. */
export function sloppyOpenPath(line: string): string | undefined {
	if (!line.startsWith("@@:open ")) return undefined;
	const raw = line.slice(8).trim();
	return /(?:^|\s)all$/i.test(raw) ? undefined : decodePath(raw);
}

/** File references only, not similarly spelled payload rows from another dialect. */
export function* patchInputPaths(input: string, dialect = patchInputDialect(input)): Generator<string, undefined> {
	if (dialect === "sloppy") {
		// JS multiline anchors also recognize bare CR, U+2028 and U+2029. Only LF separates edit rows.
		for (const match of input.matchAll(/(?:^|\n)(@@:open [^\n]*|@@:end\r?(?=\n|$))/g)) {
			if (match[1].startsWith("@@:end")) break;
			const path = sloppyOpenPath(match[1]);
			if (path !== undefined) yield path;
		}
	} else if (dialect === "historical_sloppy") {
		for (const match of input.matchAll(/(?:^|\n)\*{3}[ \t]+Edit[ \t]+File:[ \t]*([^\n]+)/gi)) {
			const path = decodePath(match[1].trim().replace(/\s+all$/i, ""));
			if (path !== undefined) yield path;
		}
	} else if (dialect === "apply_patch") {
		// The parser trims entry headers, but an update body ends only at a column-zero header, so indented
		// header-shaped rows inside an update are context lines. `Move to:` is only read at column zero.
		let inUpdate = false;
		for (const match of input.matchAll(/(?:^|\n)([ \t]*)\*\*\* (?:(Add|Update|Delete) File:|Move to:) ([^\n]+)/g)) {
			if (match[1] && (inUpdate || !match[2])) continue;
			if (match[2]) inUpdate = match[2] === "Update";
			const path = match[3].trim();
			if (path) yield path;
		}
	}
}
