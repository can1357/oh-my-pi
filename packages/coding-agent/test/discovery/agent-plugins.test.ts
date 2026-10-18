import { beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { loadCapability } from "@oh-my-pi/pi-coding-agent/capability";
import type { MCPServer } from "@oh-my-pi/pi-coding-agent/capability/mcp";
import type { Skill } from "@oh-my-pi/pi-coding-agent/capability/skill";
import * as agentPluginFormat from "@oh-my-pi/pi-coding-agent/discovery/agent-plugin-format";
import {
	AGENT_PLUGIN_MANIFEST_SCHEMA,
	AGENT_PLUGIN_MCP_SCHEMA,
	parseAgentPluginManifest,
	parseAgentPluginMcp,
} from "@oh-my-pi/pi-coding-agent/discovery/agent-plugin-format";
import {
	clearPluginRootsAndCaches,
	injectPluginDirRoots,
	listClaudePluginRoots,
	preloadPluginRoots,
} from "@oh-my-pi/pi-coding-agent/discovery/helpers";
import { configFileSources } from "@oh-my-pi/pi-coding-agent/utils/config-file-sources";
import { loadSkills } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { getPluginsDir } from "@oh-my-pi/pi-utils";
import "@oh-my-pi/pi-coding-agent/discovery/agent-plugins";
import "@oh-my-pi/pi-coding-agent/discovery/claude-plugins";
import {
	clearDiscoveryCaches,
	skillMd,
	useTempHome,
	writeFiles,
	writeRegistry,
} from "../helpers/tcodingagen30-discovery-plugins";

// Concatenation avoids the noTemplateCurlyInString lint on literal placeholder names.
const PLUGIN_ROOT_VAR = "$" + "{PLUGIN_ROOT}";
const PLUGIN_DATA_VAR = "$" + "{PLUGIN_DATA}";
const HOME_VAR = "$" + "{HOME}";

const manifest = (fields: Record<string, unknown>) =>
	JSON.stringify({ $schema: AGENT_PLUGIN_MANIFEST_SCHEMA, ...fields });
const mcp = (servers: Record<string, unknown>, top: Record<string, unknown> = {}) =>
	JSON.stringify({ $schema: AGENT_PLUGIN_MCP_SCHEMA, mcpServers: servers, ...top });

describe("parseAgentPluginManifest", () => {
	test("accepts a minimal manifest and keeps metadata and extensions", () => {
		expect(parseAgentPluginManifest(manifest({ name: "minimal-plugin" }))).toEqual({
			status: "valid",
			manifest: { name: "minimal-plugin" },
			warnings: [],
		});
		const full = parseAgentPluginManifest(
			manifest({
				name: "acme.tools",
				version: "1.2.0",
				author: { name: "A", email: "a@example.com", url: "https://example.com" },
				keywords: ["k1", "k2"],
				extensions: { "com.example.client": { setting: true } },
			}),
		);
		expect(full).toMatchObject({
			status: "valid",
			manifest: { version: "1.2.0", extensions: { "com.example.client": { setting: true } } },
		});
	});

	test.each([
		// Unimplemented namespaces are never validated, even with non-object values (§8.1/§11.1).
		[{ name: "a", extensions: { "com.example": "flat" } }, []],
		[{ name: "a", extensions: "nope" }, [`Ignoring non-object "extensions" field`]],
	])("valid manifest %j warns %j", (fields, warnings) => {
		expect(parseAgentPluginManifest(manifest(fields))).toMatchObject({ status: "valid", warnings });
	});

	test("classifies names, schema versions and schema violations", () => {
		for (const name of ["my-plugin", "acme.tools", "lint3r", "a"]) {
			expect(parseAgentPluginManifest(manifest({ name })).status).toBe("valid");
		}
		const invalid = [
			...["My-Plugin", "-start", "has--double", "too.many..dots", "", "a".repeat(65)].map(name => ({ name })),
			{ name: "a", version: 2 },
			{ name: "a", keywords: [1] },
			{ name: "a", author: { name: "x", extra: "y" } },
			{ name: "a", author: "someone" },
		];
		for (const fields of invalid) expect(parseAgentPluginManifest(manifest(fields)).status).toBe("invalid");

		const v2 = parseAgentPluginManifest(
			JSON.stringify({ $schema: "https://agent-plugins.org/schemas/2.0.0/plugin.schema.json", name: "a" }),
		);
		expect(v2.status === "invalid" && v2.reason).toContain("unsupported Agent Plugins version");

		// Documents without an Agent Plugins $schema are not claimed.
		for (const doc of [
			JSON.stringify({ name: "claude-style" }),
			JSON.stringify({ $schema: "https://json.schemastore.org/x", name: "a" }),
			"not json",
		]) {
			expect(parseAgentPluginManifest(doc).status).toBe("none");
		}
	});
});

describe("parseAgentPluginMcp", () => {
	const ctx = useTempHome("agent-plugin-mcp-");
	const parse = (doc: string) =>
		parseAgentPluginMcp(doc, { pluginRoot: ctx.home, pluginData: path.join(ctx.home, "data-dir") });
	const parseOk = async (servers: Record<string, unknown>) => {
		const result = await parse(mcp(servers));
		if (result.status !== "ok") throw new Error(`expected ok, got ${result.status}`);
		return result;
	};

	test("resolves a stdio server with placeholder expansion and reserved env", async () => {
		const pluginData = path.join(ctx.home, "data-dir");
		const result = await parseOk({
			validator: {
				type: "stdio",
				command: "./bin/validator",
				args: ["--data", `${PLUGIN_DATA_VAR}/validator`, `${HOME_VAR}/literal`],
				env: { CONFIG: `${PLUGIN_ROOT_VAR}/config.json` },
				cwd: PLUGIN_ROOT_VAR,
			},
			db: { type: "stdio", command: "npx" },
		});
		expect(result.warnings).toEqual([]);
		const [validator, db] = result.servers;
		expect(validator).toMatchObject({
			transport: "stdio",
			command: path.join(ctx.home, "bin", "validator"),
			// Unrecognized placeholder-like text stays literal (§9.2).
			args: ["--data", `${pluginData}/validator`, `${HOME_VAR}/literal`],
			env: { CONFIG: `${ctx.home}/config.json`, PLUGIN_ROOT: ctx.home, PLUGIN_DATA: pluginData },
			cwd: ctx.home,
		});
		// Bare commands stay unresolved; cwd defaults to the plugin root.
		expect([db.command, db.cwd]).toEqual(["npx", ctx.home]);
	});

	test.each([
		["missing $schema", JSON.stringify({ mcpServers: {} })],
		[
			"mismatched $schema",
			JSON.stringify({ $schema: "https://agent-plugins.org/schemas/2.0.0/mcp.schema.json", mcpServers: {} }),
		],
		["unknown top-level field", mcp({}, { servers: {} })],
		["invalid JSON", "not json"],
	])("disables MCP for %s", async (_label, doc) => {
		expect((await parse(doc)).status).toBe("disabled");
	});

	test("skips invalid server entries while keeping valid siblings", async () => {
		const result = await parseOk({
			"unknown-field": { type: "stdio", command: "ok", timeout: 5 },
			"escaping-command": { type: "stdio", command: "../bin/server" },
			"relative-command": { type: "stdio", command: "bin/server" },
			"reserved-env": { type: "stdio", command: "ok", env: { PLUGIN_ROOT: "/x" } },
			"bad-cwd": { type: "stdio", command: "ok", cwd: "data" },
			"escaping-cwd": { type: "stdio", command: "ok", cwd: "./.." },
			"data-escape": { type: "stdio", command: "ok", cwd: `${PLUGIN_DATA_VAR}/../outside` },
			"unknown-type": { type: "websocket", url: "wss://example.com" },
			good: { type: "stdio", command: "ok" },
			"data-cwd": { type: "stdio", command: "ok", cwd: `${PLUGIN_DATA_VAR}/work` },
		});
		expect(result.servers.map(server => server.name)).toEqual(["good", "data-cwd"]);
		expect(result.servers[1].cwd).toBe(path.join(ctx.home, "data-dir", "work"));
		expect(result.warnings).toHaveLength(8);
	});

	test("enforces remote URL and header requirements", async () => {
		const result = await parseOk({
			https: { type: "streamable-http", url: "https://deploy.example.com/mcp", headers: { "X-Tenant": "t" } },
			loopback: { type: "streamable-http", url: "http://localhost:8080/mcp" },
			"loopback-ip": { type: "sse", url: "http://127.0.0.1/sse" },
			"plain-http": { type: "streamable-http", url: "http://deploy.example.com/mcp" },
			userinfo: { type: "streamable-http", url: "https://user:pw@example.com/mcp" },
			fragment: { type: "streamable-http", url: "https://example.com/mcp#frag" },
			"dup-headers": {
				type: "streamable-http",
				url: "https://example.com/mcp",
				headers: { "x-a": "1", "X-A": "2" },
			},
		});
		expect(result.servers.map(server => server.name).sort()).toEqual(["https", "loopback", "loopback-ip"]);
		expect(result.servers.find(server => server.name === "https")).toMatchObject({
			transport: "http",
			headers: { "X-Tenant": "t" },
		});
		expect(result.servers.find(server => server.name === "loopback-ip")?.transport).toBe("sse");
	});
});

describe("agent-plugins discovery", () => {
	const ctx = useTempHome("agent-plugins-test-");
	let pluginPath = "";
	const loadSkillsCap = () => loadCapability<Skill>("skills", { cwd: ctx.home });
	const loadMcps = () => loadCapability<MCPServer>("mcps", { cwd: ctx.home });
	/** Writes the std-plugin package (manifest + files) and registers it. */
	const installStd = async (files: Record<string, string>, fields: Record<string, unknown> = {}) => {
		await writeFiles(pluginPath, { "plugin.json": manifest({ name: "std-plugin", ...fields }), ...files });
		await writeRegistry(ctx.home, { "std-plugin@market": pluginPath });
	};
	const DEPLOY = { "skills/deploy/SKILL.md": skillMd("name: deploy\ndescription: Deploy things") };

	beforeEach(async () => {
		pluginPath = path.join(ctx.home, "plugins", "std-plugin");
		await fs.mkdir(pluginPath, { recursive: true });
	});

	test("discovers skills and MCP servers from a standard plugin", async () => {
		await installStd({
			...DEPLOY,
			"bin/.keep": "",
			"mcp.json": mcp({
				validator: { type: "stdio", command: "./bin/validator", args: ["--cfg", `${PLUGIN_ROOT_VAR}/cfg.json`] },
				api: { type: "streamable-http", url: "https://deploy.example.com/mcp" },
			}),
		});

		const deploys = (await loadSkillsCap()).all.filter(skill => skill.name === "deploy");
		// The standard governs the package: only agent-plugins loads it, and skills carry
		// the resolved root so skill:// access enforces realpath containment (§4.1).
		expect(deploys).toHaveLength(1);
		expect(deploys[0]).toMatchObject({ _source: { provider: "agent-plugins" }, containRoot: pluginPath });

		const mcps = (await loadMcps()).all;
		const validator = mcps.find(server => server.name === "std-plugin:validator");
		expect(validator).toMatchObject({
			transport: "stdio",
			command: path.join(pluginPath, "bin", "validator"),
			args: ["--cfg", `${pluginPath}/cfg.json`],
			cwd: pluginPath,
			env: { PLUGIN_ROOT: pluginPath },
		});
		// Instance-keyed data dir: manifest-name prefix plus identity digest, created before launch (§9.1).
		const pluginData = validator?.env?.PLUGIN_DATA ?? "";
		expect(pluginData.startsWith(path.join(getPluginsDir(ctx.home), "data", "std-plugin-"))).toBe(true);
		expect((await fs.stat(pluginData)).isDirectory()).toBe(true);
		expect(mcps.find(server => server.name === "std-plugin:api")).toMatchObject({
			transport: "http",
			url: "https://deploy.example.com/mcp",
		});
	});

	test.each([
		// A fatally invalid manifest loads nothing, not even via legacy providers (§5.2).
		["fatally invalid manifest", { name: "Bad--Name" }, false, "Rejected plugin"],
		["unknown manifest field", { commands: "./commands" }, true, `unknown plugin.json field "commands"`],
	])("%s", async (_label, fields, loads, warning) => {
		await installStd(DEPLOY, fields);
		const skills = await loadSkillsCap();
		expect(skills.all.some(skill => skill.name === "deploy")).toBe(loads);
		expect(skills.warnings.some(w => w.includes(warning))).toBe(true);
	});

	test("keeps loading skills when mcp.json is invalid", async () => {
		await installStd({ ...DEPLOY, "mcp.json": "not json" });

		expect((await loadSkillsCap()).all.some(skill => skill.name === "deploy")).toBe(true);
		const mcps = await loadMcps();
		expect(mcps.all.filter(server => server.name.startsWith("std-plugin:"))).toEqual([]);
		expect(mcps.warnings.some(warning => warning.includes("MCP disabled"))).toBe(true);
	});

	test("validates each skill independently against the closed six-field frontmatter schema", async () => {
		await installStd({
			"skills/good/SKILL.md": skillMd("name: good\ndescription: Good skill"),
			"skills/full/SKILL.md": skillMd(
				"name: full\ndescription: ok\nlicense: MIT\ncompatibility: Requires git\nmetadata:\n  author: example\nallowed-tools: Read Bash(git:*)",
			),
			// Only immediate children of skills/ are searched.
			"skills/group/nested/SKILL.md": skillMd("name: nested\ndescription: Nested"),
			// Leading HTML comment: only the lenient comment-stripping repair would accept it.
			"skills/commented/SKILL.md": `<!-- note -->\n${skillMd("name: commented\ndescription: Hidden")}`,
		});
		const invalid: Record<string, [string, string]> = {
			"no-description": ["name: no-description", `missing required "description"`],
			"no-name": ["description: Anonymous skill", `missing required "name"`],
			"dir-mismatch": ["name: other-name\ndescription: x", `does not match directory "dir-mismatch"`],
			"bad-pattern": ["name: Bad--Pattern\ndescription: x", `"name" must be lowercase`],
			"long-description": [
				`name: long-description\ndescription: ${"x".repeat(1025)}`,
				`"description" exceeds 1024 characters`,
			],
			"long-compat": [
				`name: long-compat\ndescription: ok\ncompatibility: ${"y".repeat(501)}`,
				`"compatibility" exceeds 500 characters`,
			],
			"bad-metadata": [
				"name: bad-metadata\ndescription: ok\nmetadata:\n  version: 2",
				`"metadata.version" must be a string`,
			],
			"unknown-field": [
				"name: unknown-field\ndescription: ok\nenabled: false",
				`unexpected frontmatter field "enabled"`,
			],
			"bad-tools": ["name: bad-tools\ndescription: ok\nallowed-tools: 5", `"allowed-tools" must be a string`],
			"camel-alias": [
				"name: camel-alias\ndescription: ok\nallowedTools: Read",
				`unexpected frontmatter field "allowedTools"`,
			],
			// Strict YAML rejects the unquoted nested colon the lenient repair would quote.
			repairable: [
				"name: repairable\ndescription: Use when: extracting text",
				`"repairable": malformed YAML frontmatter`,
			],
		};
		for (const dir in invalid)
			await Bun.write(path.join(pluginPath, "skills", dir, "SKILL.md"), skillMd(invalid[dir][0]));
		const expectedWarnings = [`"commented": missing required "name"`];
		for (const dir in invalid) expectedWarnings.push(invalid[dir][1]);

		const skills = await loadSkillsCap();
		const fromPlugin = skills.all.filter(skill => skill._source.provider === "agent-plugins");
		expect(fromPlugin.map(skill => skill.name).sort()).toEqual(["full", "good"]);
		for (const needle of expectedWarnings) expect(skills.warnings.some(w => w.includes(needle))).toBe(true);
	});

	test.each([
		["plugin.json", "manifest.json", manifest({ name: "std-plugin" }), "plugin.json resolves outside"],
		["skills/evil", "evil", skillMd("name: evil\ndescription: Escaped"), "SKILL.md resolves outside"],
		["mcp.json", "mcp.json", mcp({ escaped: { type: "stdio", command: "server" } }), "mcp.json resolves outside"],
	])("isolates an escaping %s symlink without consuming outside content", async (link, target, content, warning) => {
		// Every outside target is fully valid: consuming it would load the skill/server.
		const outside = path.join(ctx.home, "outside");
		await Bun.write(path.join(outside, target === "evil" ? "evil/SKILL.md" : target), content);
		await writeFiles(
			pluginPath,
			link === "plugin.json" ? DEPLOY : { ...DEPLOY, "plugin.json": manifest({ name: "std-plugin" }) },
		);
		await fs.mkdir(path.dirname(path.join(pluginPath, link)), { recursive: true });
		await fs.symlink(path.join(outside, target), path.join(pluginPath, link));
		await writeRegistry(ctx.home, { "std-plugin@market": pluginPath });

		const skills = await loadSkillsCap();
		const mcps = await loadMcps();
		const names = skills.all.map(skill => skill.name).filter(name => name === "deploy" || name === "evil");
		expect(names).toEqual(link === "plugin.json" ? [] : ["deploy"]);
		expect(mcps.all.filter(server => server.name.startsWith("std-plugin:"))).toEqual([]);
		expect([...skills.warnings, ...mcps.warnings].some(w => w.includes(warning))).toBe(true);
	});

	test("treats missing component locations as valid absence", async () => {
		await installStd({});

		const skills = await loadSkillsCap();
		const mcps = await loadMcps();
		// §6.2: absent fixed locations are not errors.
		expect([...skills.warnings, ...mcps.warnings].filter(w => w.includes("[agent-plugins]"))).toEqual([]);
		expect(mcps.all.filter(server => server.name.startsWith("std-plugin:"))).toEqual([]);
	});

	test("names --plugin-dir roots from the manifest, falling back to the dir name when it escapes", async () => {
		const named = path.join(ctx.home, "plugins", "some-dir");
		const escaping = path.join(ctx.home, "plugins", "escape-dir");
		await writeFiles(ctx.home, {
			"plugins/some-dir/plugin.json": manifest({ name: "renamed-plugin" }),
			"plugins/some-dir/skills/greet/SKILL.md": skillMd("name: greet\ndescription: Greet the user"),
			"outside/manifest.json": manifest({ name: "renamed-plugin" }),
		});
		await fs.mkdir(escaping, { recursive: true });
		await fs.symlink(path.join(ctx.home, "outside", "manifest.json"), path.join(escaping, "plugin.json"));

		try {
			await injectPluginDirRoots(ctx.home, [named, escaping], ctx.home);
			const { roots } = await listClaudePluginRoots(ctx.home, ctx.home);
			expect(roots.find(root => root.path === named)?.plugin).toBe("renamed-plugin");
			expect(roots.find(root => root.path === escaping)?.plugin).toBe("escape-dir");
			const greet = (await loadSkillsCap()).all.find(skill => skill.name === "greet");
			expect(greet?._source.provider).toBe("agent-plugins");
		} finally {
			await injectPluginDirRoots(ctx.home, []);
		}
	});

	test("names a --plugin-dir root from its standard manifest even beside a Claude manifest (§5.1)", async () => {
		const dirPath = path.join(ctx.home, "plugins", "dual-dir");
		await writeFiles(ctx.home, {
			"plugins/dual-dir/plugin.json": manifest({ name: "standard-name" }),
			"plugins/dual-dir/.claude-plugin/plugin.json": JSON.stringify({ name: "claude-name" }),
		});

		try {
			await injectPluginDirRoots(ctx.home, [dirPath], ctx.home);
			const { roots } = await listClaudePluginRoots(ctx.home, ctx.home);
			expect(roots.find(root => root.path === dirPath)?.plugin).toBe("standard-name");
		} finally {
			await injectPluginDirRoots(ctx.home, []);
		}
	});

	test("revalidates injected LSP/DAP config immediately on refresh and restores repaired packages", async () => {
		const valid = path.join(ctx.home, "plugins", "valid-dir");
		const changing = path.join(ctx.home, "plugins", "changing-dir");
		await writeFiles(ctx.home, {
			"plugins/valid-dir/plugin.json": manifest({ name: "valid-plugin" }),
			"plugins/valid-dir/lsp.json": JSON.stringify({ servers: {} }),
			"plugins/changing-dir/plugin.json": manifest({ name: "changing-plugin" }),
			"plugins/changing-dir/lsp.json": JSON.stringify({ servers: {} }),
		});

		const readLspPaths = () =>
			configFileSources("lsp", ctx.home, (_content, filePath) => filePath)
				.map(source => source.read())
				.filter(filePath => filePath !== null);

		try {
			await injectPluginDirRoots(ctx.home, [valid, changing], ctx.home);
			expect(readLspPaths()).toContain(path.join(changing, "lsp.json"));

			await Bun.write(
				path.join(changing, "plugin.json"),
				JSON.stringify({ $schema: AGENT_PLUGIN_MANIFEST_SCHEMA, name: "Bad--Name" }),
			);
			clearPluginRootsAndCaches();
			// No await: synchronous consumers must see the new rejection immediately,
			// while an unchanged valid package remains available.
			expect(readLspPaths()).toContain(path.join(valid, "lsp.json"));
			expect(readLspPaths()).not.toContain(path.join(changing, "lsp.json"));
			await preloadPluginRoots(ctx.home, ctx.home);
			expect(readLspPaths()).not.toContain(path.join(changing, "lsp.json"));

			await Bun.write(
				path.join(changing, "plugin.json"),
				JSON.stringify({ $schema: AGENT_PLUGIN_MANIFEST_SCHEMA, name: "changing-plugin" }),
			);
			clearPluginRootsAndCaches();
			expect(readLspPaths()).toContain(path.join(valid, "lsp.json"));
			expect(readLspPaths()).toContain(path.join(changing, "lsp.json"));
			await preloadPluginRoots(ctx.home, ctx.home);
			expect(readLspPaths()).toContain(path.join(changing, "lsp.json"));
		} finally {
			await injectPluginDirRoots(ctx.home, []);
		}
	});

	test("an older asynchronous preload cannot restore config rejected by a later refresh", async () => {
		await Bun.write(path.join(pluginPath, "plugin.json"), manifest({ name: "std-plugin" }));
		await Bun.write(path.join(pluginPath, "lsp.json"), JSON.stringify({ servers: {} }));
		await injectPluginDirRoots(ctx.home, [pluginPath], ctx.home);
		const admitted = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const original = agentPluginFormat.legacyProviderAllowed;
		const spy = spyOn(agentPluginFormat, "legacyProviderAllowed").mockImplementationOnce(async (root, surface) => {
			const allowed = await original(root, surface);
			admitted.resolve();
			await release.promise;
			return allowed;
		});
		const oldPreload = preloadPluginRoots(ctx.home, ctx.home);
		try {
			await admitted.promise;
			await Bun.write(path.join(pluginPath, "plugin.json"), manifest({ name: "Bad--Name" }));
			clearPluginRootsAndCaches();
			await preloadPluginRoots(ctx.home, ctx.home);
			release.resolve();
			await oldPreload;

			const paths = configFileSources("lsp", ctx.home, (_content, filePath) => filePath).map(source =>
				source.read(),
			);
			expect(paths).not.toContain(path.join(pluginPath, "lsp.json"));
		} finally {
			spy.mockRestore();
			release.resolve();
			await oldPreload;
			await injectPluginDirRoots(ctx.home, []);
		}
	});
	test("gives same-name installs distinct, stable persistent data directories", async () => {
		const otherPath = path.join(ctx.home, "plugins", "std-plugin-b");
		const server = (name: string) => mcp({ [name]: { type: "stdio", command: "server" } });
		await writeFiles(ctx.home, {
			"plugins/std-plugin/plugin.json": manifest({ name: "std-plugin" }),
			"plugins/std-plugin/mcp.json": server("a"),
			"plugins/std-plugin-b/plugin.json": manifest({ name: "std-plugin" }),
			"plugins/std-plugin-b/mcp.json": server("b"),
		});
		await writeRegistry(ctx.home, { "std-plugin@market1": pluginPath, "std-plugin@market2": otherPath });

		const dataDirs = async () => {
			const mcps = (await loadMcps()).all;
			return ["a", "b"].map(name => mcps.find(item => item.name === `std-plugin:${name}`)?.env?.PLUGIN_DATA);
		};
		const [first, second] = await dataDirs();
		// §9.1: each installed instance gets its own data dir even when manifest names collide.
		expect(first).toEqual(expect.any(String));
		expect(second).toEqual(expect.any(String));
		expect(first).not.toBe(second);
		// Stable across reloads so persisted state survives.
		clearDiscoveryCaches();
		expect(await dataDirs()).toEqual([first, second]);
	});

	test("namespaces colliding plugin skills by manifest name, stable across version bumps (#12151)", async () => {
		const installBoth = async (versions: Record<string, string>) => {
			const registry: Record<string, Record<string, unknown>[]> = {};
			for (const plugin in versions) {
				const version = versions[plugin];
				const root = path.join(ctx.home, "plugins", "cache", "market", plugin, version);
				await writeFiles(root, {
					"plugin.json": manifest({ name: plugin }),
					"skills/tdd/SKILL.md": skillMd(`name: tdd\ndescription: ${plugin} TDD`),
				});
				registry[`${plugin}@market`] = [{ scope: "user", installPath: root, version }];
			}
			await writeRegistry(ctx.home, registry);
			clearDiscoveryCaches();
			const { skills } = await loadSkills({ cwd: ctx.home });
			return skills
				.filter(skill => skill._source?.provider === "agent-plugins")
				.map(skill => skill.name)
				.sort();
		};

		const before = await installBoth({ superpowers: "1.2.0", "agent-skills": "4.0.3" });
		// Namespaced by plugin name, never by the version directory owning skills/.
		expect([
			["agent-skills/tdd", "tdd"],
			["superpowers/tdd", "tdd"],
		]).toContainEqual(before);
		expect(await installBoth({ superpowers: "1.3.0", "agent-skills": "4.1.0" })).toEqual(before);
	});
});
