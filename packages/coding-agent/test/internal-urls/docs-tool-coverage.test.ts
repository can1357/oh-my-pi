import { expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { BUILTIN_TOOL_NAMES } from "@oh-my-pi/pi-coding-agent/tools/builtin-names";

const docsToolsDir = path.resolve(import.meta.dir, "../../../../docs/tools");

// This SDK-injected tool is not registered in BUILTIN_TOOL_NAMES.
const customTools = ["generate_media"];

it.each([...BUILTIN_TOOL_NAMES, ...customTools])("documents tool %s", name => {
	const candidates = [name, name.replaceAll("_", "-")].map(stem => path.join(docsToolsDir, `${stem}.md`));
	expect(
		candidates.some(candidate => fs.existsSync(candidate)),
		`Missing docs for ${name}: ${candidates.join(", ")}`,
	).toBe(true);
});
