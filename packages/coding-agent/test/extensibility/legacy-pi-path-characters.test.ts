// Extensions under paths with URL-significant characters load and reload via the loader's raw-path
// `?mtime=<n>` specifier form; a `file://` URL would serve stale modules since Bun ignores its query.
// Entry, relative, `#alias/*` and extension-local bare imports are all edited between loads.
import { expect, it } from "bun:test";
import * as path from "node:path";
import { dep, extEntry, loadLegacy, rewrite, useFixtureDirs } from "../helpers/tcodingagen27";

const writeRoot = useFixtureDirs("omp-legacy-path-chars-");
const NAMES = ["entry", "relative", "alias", "bare"] as const;
const tagged = (name: string, version: string) => `export const ${name} = ${JSON.stringify(`${name}-${version}`)};\n`;

const files = (version: string): Record<string, string> => ({
	"package.json": JSON.stringify({ name: "path-characters-ext", type: "module", imports: { "#lib/*": "./lib/*.ts" } }),
	"index.ts": extEntry(
		'export { relative } from "./helper.ts";',
		'export { alias } from "#lib/alias";',
		'export { bare } from "localdep";',
		tagged("entry", version),
	),
	"helper.ts": tagged("relative", version),
	"lib/alias.ts": tagged("alias", version),
	...dep(
		"localdep",
		{ type: "module", main: "index.js" },
		{ "index.js": 'export { bare } from "./helper.js";\n', "helper.js": tagged("bare", version) },
	),
});

// `%41` would decode to `A`.
it.each([
	["plain", "plain"],
	["#", "h#x"],
	["%", "p%41x"],
	["a space", "s x"],
	["'", "a'x"],
])("an extension under a path holding %s loads and reloads every edited module", async (_label, dirname) => {
	const dir = path.join(await writeRoot(), dirname, "ext");
	const expectVersion = async (version: string) =>
		expect(await loadLegacy(dir)).toMatchObject(Object.fromEntries(NAMES.map(name => [name, `${name}-${version}`])));
	const v1 = files("v1");
	for (const rel in v1) await Bun.write(path.join(dir, rel), v1[rel]);
	await expectVersion("v1");

	const v2 = files("v2");
	for (const rel in v2) await rewrite(path.join(dir, rel), v2[rel]);
	await expectVersion("v2");
});
