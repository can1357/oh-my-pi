import { expect, it } from "bun:test";
import { loadExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { TempDir } from "@oh-my-pi/pi-utils";

it("remaps plugin imports to the same bundled module instance (#973)", async () => {
	await using dir = await TempDir.create("@pi-scope-aliases-");
	const plugin = dir.join("alias-probe-plugin");
	const entry = dir.join("alias-probe-plugin/dist/extension.ts");
	await Bun.write(
		`${plugin}/package.json`,
		JSON.stringify({ name: "alias-probe-plugin", version: "1.0.0", pi: { extensions: ["./dist/extension.ts"] } }),
	);
	const imports: string[] = [];
	const checks: string[] = [];
	const cases = [
		["@oh-my-pi", "pi-utils", "logger"],
		["@oh-my-pi", "pi-coding-agent", "isToolCallEventType"],
		["@mariozechner", "pi-coding-agent/extensibility/extensions", "isToolCallEventType"],
		["@mariozechner", "pi-ai/oauth", "refreshOAuthToken"],
	] as const;
	for (const [index, [scope, module, symbol]] of cases.entries()) {
		const alias = `${scope}/${module}`;
		const canonical = Bun.resolveSync(`@oh-my-pi/${module}`, import.meta.dir);
		imports.push(`import { ${symbol} as alias${index} } from ${JSON.stringify(alias)};`);
		imports.push(`import { ${symbol} as bundled${index} } from ${JSON.stringify(canonical)};`);
		checks.push(
			`if (alias${index} !== bundled${index}) throw new Error(${JSON.stringify(`Duplicate module: ${alias}`)});`,
		);
	}
	await Bun.write(entry, [...imports, ...checks, "export default function () {}"].join("\n"));

	const result = await loadExtensions([entry], dir.path());
	expect(result.errors).toEqual([]);
	expect(result.extensions.map(extension => extension.path)).toEqual([entry]);
});
