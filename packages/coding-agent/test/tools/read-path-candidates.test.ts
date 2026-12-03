import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { readPathCandidates, resolveReadPath } from "../../src/tools/path-utils";

const resolveWin32 = (filePath: string) => path.win32.resolve("C:\\work", filePath);
const resolvePosix = (filePath: string) => path.posix.resolve("/work", filePath);

describe("readPathCandidates shell-unescaped fallback", () => {
	test.each([
		["C:\\\\Photos\\\\My\\ Shot.png", "C:\\Photos\\My\\ Shot.png", "C:\\Photos\\My Shot.png"],
		["C:\\\\Photos\\\\a\\,b.png", "C:\\Photos\\a\\,b.png", "C:\\Photos\\a,b.png"],
		// Four leading `\` are a drive-relative root to Windows, not a UNC one.
		[
			"\\\\\\\\server\\\\share\\\\My\\ Shot.png",
			"C:\\server\\share\\My\\ Shot.png",
			"\\\\server\\share\\My Shot.png",
		],
		[".\\\\shots\\\\My\\ Shot.png", "C:\\work\\shots\\My\\ Shot.png", "C:\\work\\shots\\My Shot.png"],
		["C:/shots/image\\,\\ 1.png", "C:\\shots\\image\\,\\ 1.png", "C:\\shots\\image, 1.png"],
		// `printf %q` of the current-drive `\Shot,draft.png`; as written it is the UNC share `\\Shot\,draft.png`.
		["\\\\Shot\\,draft.png", "\\\\Shot\\,draft.png\\", "C:\\Shot,draft.png"],
		// A separator that looks like an escape is still tried as a separator first.
		["shots\\,draft\\image.png", "C:\\work\\shots\\,draft\\image.png", "C:\\work\\shots,draft\\image.png"],
		["./shots\\,draft\\image.png", "C:\\work\\shots\\,draft\\image.png", "C:\\work\\shots,draft\\image.png"],
		["/shots\\#draft\\image.png", "C:\\shots\\#draft\\image.png", "C:\\shots#draft\\image.png"],
	])("on Windows tries %s as %s, then %s", (pasted, literal, unescaped) => {
		expect([...readPathCandidates(pasted, resolveWin32)].slice(0, 2)).toEqual([literal, unescaped]);
	});

	test.each([
		["/tmp/Shot\\ 2026-12-02\\,\\ at\\ 1.28.04\\ PM.png", "/tmp/Shot 2026-12-02, at 1.28.04 PM.png"],
		["Shot\\ 1\\,\\ draft.png", "/work/Shot 1, draft.png"],
	])("on POSIX tries %s literally, then as %s", (pasted, unescaped) => {
		expect([...readPathCandidates(pasted, resolvePosix)].slice(0, 2)).toEqual([resolvePosix(pasted), unescaped]);
	});

	// Windows forbids `:` in a file name, so the `local\:` directory exists only on POSIX.
	test.skipIf(process.platform === "win32")(
		"finds a file whose escaped name would unescape into an internal URL",
		async () => {
			const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-read-candidates-"));
			try {
				const image = path.join(cwd, "local\\:", "image.png");
				await fs.mkdir(path.dirname(image));
				await fs.writeFile(image, "");
				expect(await resolveReadPath("local\\:/image.png", cwd)).toBe(image);
			} finally {
				await fs.rm(cwd, { recursive: true, force: true });
			}
		},
	);
});
