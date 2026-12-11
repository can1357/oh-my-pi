import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { clearLinterClientCache, getLinterClient } from "../../src/lsp/clients";
import { BiomeClient } from "../../src/lsp/clients/biome-client";
import * as biomeProcess from "../../src/lsp/clients/biome-process";
import { getServersForFile, loadConfig } from "../../src/lsp/config";
import type { ServerConfig } from "../../src/lsp/types";
import { writeFakeExecutable } from "../helpers/fake-executable";

let temp: TempDir;
let root: string;
const owned: BiomeClient[] = [];

beforeEach(async () => {
	temp = TempDir.createSync("omp-biome-routing-");
	root = await fs.realpath(temp.path());
});
afterEach(async () => {
	await Promise.all(owned.splice(0).map(client => client.dispose()));
	await clearLinterClientCache(root);
	vi.restoreAllMocks();
	await temp.remove();
});

function config(command = process.execPath): ServerConfig {
	return { command, fileTypes: [".ts"], rootMarkers: ["biome.json", "biome.jsonc"], createClient: BiomeClient.create };
}

describe("Biome report validation", () => {
	test.each([
		{ output: "", code: 0, reason: /no JSON report/ },
		{ output: "{broken", code: 0, reason: /malformed JSON/ },
		{ output: "{}", code: 0, reason: /diagnostics array/ },
		{ output: '{"diagnostics":[]}', code: 1, reason: /without target lint findings/ },
		{ output: '{"diagnostics":[]}', code: 7, reason: /code 7/ },
		{ output: '{"diagnostics":[]}', code: null, reason: /code null/ },
		{
			output: '{"diagnostics":[{"message":"schema drift","severity":"error"}]}',
			code: 0,
			reason: /location/,
		},
		{
			output:
				'{"diagnostics":[{"message":"wrong target","severity":"error","location":{"path":"other.ts","start":{"line":1,"column":1}}}]}',
			code: 0,
			reason: /requested target/,
		},
	])("rejects unusable report $output at exit $code instead of reporting clean", async ({ output, code, reason }) => {
		const target = path.join(root, "target.ts");
		await Bun.write(target, "export const value = 1;\n");
		vi.spyOn(biomeProcess, "runBiome").mockResolvedValue({
			stdout: output,
			stderr: "native diagnostic attempt",
			exitCode: code,
			ok: code === 0,
		});
		const client = new BiomeClient(config(), root);
		owned.push(client);
		await expect(client.lint(target)).rejects.toThrow(reason);
	});

	test("accepts valid empty success and attributes exit-1 findings to the requested target", async () => {
		const target = path.join(root, "target.ts");
		await Bun.write(target, "export const value = 1;\n");
		const run = vi.spyOn(biomeProcess, "runBiome");
		run.mockResolvedValueOnce({ stdout: '{"diagnostics":[]}', stderr: "", exitCode: 0, ok: true });
		const client = new BiomeClient(config(), root);
		owned.push(client);
		expect(await client.lint(target)).toEqual([]);
		run.mockResolvedValueOnce({
			stdout: JSON.stringify({
				diagnostics: [
					{
						message: "Use strict equality",
						severity: "error",
						category: "lint/suspicious/noDoubleEquals",
						location: { path: "target.ts", start: { line: 2, column: 7 }, end: { line: 2, column: 9 } },
					},
				],
			}),
			stderr: "",
			exitCode: 1,
			ok: false,
		});
		expect(await client.lint(target)).toEqual([
			{
				message: "Use strict equality",
				severity: 1,
				source: "biome",
				code: "lint/suspicious/noDoubleEquals",
				range: { start: { line: 1, character: 6 }, end: { line: 1, character: 8 } },
			},
		]);
		expect(run).toHaveBeenCalledTimes(2);
	});
});

describe("Biome applicable project and source policy", () => {
	test("reselects enclosing, independent nested and outside-session projects before caching", async () => {
		const session = path.join(root, "session");
		const nested = path.join(session, "nested");
		const outside = path.join(root, "outside");
		await Bun.write(path.join(session, "biome.json"), "{}\n");
		await Bun.write(path.join(nested, "biome.json"), '{"root":false,"extends":"//"}\n');
		await Bun.write(path.join(outside, "biome.json"), "{}\n");
		const target = path.join(nested, "target.ts");
		const external = path.join(outside, "target.ts");
		await Bun.write(target, "export const value = 1;\n");
		await Bun.write(external, "export const value = 1;\n");
		const cwdOf = async (file: string) => {
			const client = await getLinterClient("biome", config(), session, file);
			await client.lint(file);
		};
		const seen: string[] = [];
		vi.spyOn(biomeProcess, "runBiome").mockImplementation(async (_args, cwd) => {
			seen.push(cwd);
			return { stdout: '{"diagnostics":[]}', stderr: "", exitCode: 0, ok: true };
		});
		try {
			await cwdOf(target);
			await Bun.write(path.join(nested, "biome.json"), '{"root":true}\n');
			await cwdOf(target);
			await cwdOf(external);
			expect(seen).toEqual([session, nested, outside]);
			const unsupported = path.join(root, "loose.ts");
			await Bun.write(unsupported, "export const value = 1;\n");
			await expect(getLinterClient("biome", config(), session, unsupported)).rejects.toThrow(
				/applicable Biome project/,
			);
			expect(seen).toHaveLength(3);
		} finally {
			await clearLinterClientCache(session);
		}
	});

	test("does not execute external local binaries or bypass an operator's PATH-only policy", async () => {
		const session = path.join(root, "session");
		const external = path.join(root, "external");
		const name = "omp-biome-local-policy-fixture";
		for (const project of [session, external]) {
			await Bun.write(path.join(project, "biome.json"), "{}\n");
			await Bun.write(path.join(project, "package.json"), "{}\n");
			await Bun.write(path.join(project, "target.ts"), "export const value = 1;\n");
			const bin = path.join(project, "node_modules", ".bin");
			await fs.mkdir(bin, { recursive: true });
			writeFakeExecutable(bin, name, "process.exit(73);\n");
		}
		const selected = config(name);
		const inSession = path.join(session, "target.ts");
		try {
			const allowed = await getLinterClient("biome", selected, session, inSession);
			const run = vi.spyOn(biomeProcess, "runBiome").mockResolvedValue({
				stdout: '{"diagnostics":[]}',
				stderr: "",
				exitCode: 0,
				ok: true,
			});
			await allowed.lint(inSession);
			expect(run.mock.calls[0]?.[2]).toContain(path.join(session, "node_modules", ".bin", name));
			await expect(
				getLinterClient("biome", selected, session, inSession, {
					projectConfig: true,
					localBinaries: false,
				}),
			).rejects.toThrow(/executable not found/);
			await expect(getLinterClient("biome", selected, session, path.join(external, "target.ts"))).rejects.toThrow(
				/executable not found/,
			);
			expect(run).toHaveBeenCalledTimes(1);
		} finally {
			await clearLinterClientCache(session);
		}
	});

	test.each(["separate", "equals"] as const)(
		"honors a relative command override and %s config-path arguments after project selection",
		async syntax => {
			await Bun.write(path.join(root, "biome.json"), "{}\n");
			const project = path.join(root, "nested");
			await Bun.write(path.join(project, "biome.json"), "{}\n");
			const target = path.join(project, "target.ts");
			await Bun.write(target, "export const value = 1;\n");
			await Bun.write(path.join(root, "override.json"), '{"marker":"configured project rule"}\n');
			const command = writeFakeExecutable(
				root,
				"biome-override",
				`
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args.includes("lsp-proxy")) process.exit(7);
const index = args.indexOf("--config-path");
const configPath = index >= 0 ? args[index + 1] : args.find(arg => arg.startsWith("--config-path=")).slice(14);
const marker = JSON.parse(fs.readFileSync(configPath, "utf8")).marker;
console.log(JSON.stringify({diagnostics:[{message: marker, severity:"warning",
	location:{path:args.at(-1),start:{line:1,column:1},end:{line:1,column:2}}}]}));
`,
			);
			const selected = config(`.${path.sep}${path.basename(command)}`);
			selected.args =
				syntax === "separate"
					? ["lsp-proxy", "--config-path", "override.json"]
					: ["lsp-proxy", "--config-path=override.json"];
			const client = await getLinterClient("biome", selected, root, target);
			expect((await client.lint(target)).map(diagnostic => diagnostic.message)).toEqual(["configured project rule"]);
		},
	);

	test("discovers an enclosing Biome config without loading disabled project LSP sources", async () => {
		await Bun.write(path.join(root, "biome.json"), "{}\n");
		const cwd = path.join(root, "src");
		await Bun.write(path.join(cwd, "target.ts"), "export const value = 1;\n");
		await Bun.write(path.join(cwd, ".omp", "lsp.json"), '{"servers":{"biome":{"disabled":true}}}');
		const loaded = loadConfig(cwd, { projectConfig: false, localBinaries: false });
		expect(getServersForFile(loaded, path.join(cwd, "target.ts")).map(([name]) => name)).toContain("biome");
		expect(getServersForFile(loadConfig(cwd), path.join(cwd, "target.ts")).map(([name]) => name)).not.toContain(
			"biome",
		);
	});
});
