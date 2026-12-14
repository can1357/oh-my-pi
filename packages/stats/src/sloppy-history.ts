import { sloppyOpenPath } from "@oh-my-pi/pi-utils/edit-input-paths";

// Case and column zero are significant, even in source code that resembles a patch.
const ESCAPED_CONTROL = /^\\+@@:(?:begin|end|find|repn?|before|after|open(?: [^\n]*)?)$/;
const ESCAPED_CODEX_END = /^\\+\*{3}[ \t][ \t\r\f]*end[ \t\r\f]+patch[ \t\r\f]*$/i;

/** Visit a colon-dialect transcript. Never treat archived patch syntax in its raw rows as an operation. */
export function visitSloppyHistory(
	input: string,
	visitor: {
		file?(path: string): void;
		action?(): void;
		find?(path: string, lines: string[], all: boolean): void;
	},
): void {
	let path: string | undefined;
	let finding = false;
	let source: string[] | undefined;
	for (let start = 0, end: number; start < input.length; start = end + 1) {
		const lf = input.indexOf("\n", start);
		end = lf < 0 ? input.length : lf;
		// Summaries need only control rows; payloads can be much larger than the headers.
		if (input[start] !== "@" && !source) continue;
		const row = input.slice(start, lf >= 0 && input[end - 1] === "\r" ? end - 1 : end);
		if (row === "@@:end") break;
		if (row.startsWith("@@:open ") || row === "@@:open") {
			path = sloppyOpenPath(row);
			if (path !== undefined) visitor.file?.(path);
		} else if (row === "@@:find") {
			finding = true;
			source = visitor.find ? [] : undefined;
			continue;
		} else if (row === "@@:rep" || row === "@@:repn" || row === "@@:before" || row === "@@:after") {
			if (path !== undefined && finding) {
				visitor.action?.();
				if (source?.length) visitor.find?.(path, source, row === "@@:repn");
			}
		} else if (row !== "@@:begin") {
			if (source) source.push(ESCAPED_CONTROL.test(row) || ESCAPED_CODEX_END.test(row) ? row.slice(1) : row);
			continue;
		}
		finding = false;
		source = undefined;
	}
}
