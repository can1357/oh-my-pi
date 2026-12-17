import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	buildSkillPromptMessage,
	loadSkills,
	resetActiveSkillsForTests,
	type Skill,
	setActiveSkills,
} from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { parseInternalUrl } from "@oh-my-pi/pi-coding-agent/internal-urls/parse";
import { SkillProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/skill-protocol";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { TempDir } from "@oh-my-pi/pi-utils";
import { toolText } from "./helpers/tool-text";

function makeSkillMd(name: string, dir: string) {
	return `---\nname: ${name}\ndescription: ${name} skill.\n---\n\n# ${name} from ${dir}\n`;
}

const ALL_DEFAULT_SOURCES_DISABLED = {
	enableClaudeProject: false,
	enablePiUser: false,
	enablePiProject: false,
	enableAgentsUser: false,
	enableAgentsProject: false,
} as const;

describe("skill:// resolution honors skills.customDirectories (#7190)", () => {
	let temp: TempDir;
	let root: string;
	beforeEach(async () => {
		temp = TempDir.createSync("pi-skill-protocol-");
		root = await fs.realpath(temp.path());
	});
	afterEach(async () => {
		resetActiveSkillsForTests();
		await temp.remove();
	});

	async function writeSkill(dir: string, name: string, body = "", label = dir): Promise<string> {
		const file = path.join(dir, name, "SKILL.md");
		await Bun.write(file, `${makeSkillMd(name, label)}${body}`);
		return file;
	}

	async function activate(dirs: string[], cwd?: string) {
		const loaded = await loadSkills({
			...ALL_DEFAULT_SOURCES_DISABLED,
			customDirectories: dirs,
			cwd,
			enableClaudeProject: cwd !== undefined,
		});
		setActiveSkills(loaded.skills);
		return loaded;
	}

	const resolve = (name: string) => new SkillProtocolHandler().resolve(parseInternalUrl(`skill://${name}/`));
	function reader(cwd = root) {
		const session: ToolSession = {
			cwd,
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings: Settings.isolated(),
		};
		const tool = new ReadTool(session);
		return (path: string) => tool.execute("read-skill", { path });
	}
	const text = (result: { content: ReadonlyArray<{ type: string; text?: string }> }) =>
		result.content
			.flatMap(block => (block.type === "text" && typeof block.text === "string" ? [block.text] : []))
			.join("\n");

	it("resolves the custom skill and uses only the selected tail plus its context", async () => {
		const body = Array.from({ length: 30 }, (_, i) => `body-${i + 1}`).join("\n");
		const file = await writeSkill(root, "custom", `${body}\n`);
		await activate([root]);
		const resource = await resolve("custom");
		expect(resource.sourcePath).toBe(file);
		expect(resource.content).toContain(`from ${root}`);
		const tail = text(await reader()("skill://custom:-4"));
		expect(tail).not.toContain("body-25");
		for (let n = 26; n <= 30; n++) expect(tail).toContain(`body-${n}`);
		expect(tail).not.toContain("custom skill.");
	});

	it("exposes the file location for a helper in another plugin (#8740)", async () => {
		const skills: Skill[] = [];
		for (const [plugin, name] of [
			["plugin-a", "router"],
			["plugin-b", "helper"],
		]) {
			const containRoot = path.join(root, plugin);
			const filePath = await writeSkill(path.join(containRoot, "skills"), name, "Run scripts/helper.ts.\n", plugin);
			skills.push({
				name,
				description: name,
				filePath,
				baseDir: path.dirname(filePath),
				source: "agent-plugins:user",
				containRoot,
			});
		}
		const [router, helper] = skills;
		await Bun.write(
			path.join(helper.baseDir, "scripts", "helper.ts"),
			'process.stdout.write("helper from plugin-b");',
		);
		setActiveSkills(skills);
		expect((await buildSkillPromptMessage(router, { args: "" })).message).toContain(
			`[Skill directory: ${router.baseDir}]`,
		);
		const read = reader(router.baseDir);
		const result = await read("skill://helper");
		const source = text(result).match(/\[Skill file: (.+)\]/)?.[1];
		expect(source).toBe(helper.filePath);
		const proc = Bun.spawn([process.execPath, path.join(path.dirname(source!), "scripts/helper.ts")], {
			cwd: router.baseDir,
			stdout: "pipe",
			stderr: "pipe",
		});
		expect(await Promise.all([proc.exited, new Response(proc.stdout).text()])).toEqual([0, "helper from plugin-b"]);
		expect(result.details?.meta?.source).toEqual({ type: "internal", value: "skill://helper" });

		const args = { path: "skill://helper:9999" };
		const outOfRange = await read(args.path);
		expect(outOfRange.details?.displayContent).toBeUndefined();
		expect(text(outOfRange)).toContain(`[Skill file: ${helper.filePath}]`);
		for (const expanded of [false, true]) {
			expect(toolText({ name: "read", args, result: outOfRange, expanded })).toContain(
				"Line 9999 is beyond end of file",
			);
		}
		expect(text(await read("skill://helper:raw"))).toBe(await Bun.file(helper.filePath).text());
	});

	it.each(["skill", "history"])("reads semicolon-delimited %s URLs independently", async scheme => {
		const names = ["first-skill", "second-skill"];
		if (scheme === "skill") {
			for (const name of names) await writeSkill(root, name);
			await activate([root]);
		}
		const urls = names.map(name => `${scheme}://${name}:1-3`);
		const output = text(await reader()(urls.join("; ")));
		expect(output).toContain(`Note: interpreted as 2 paths: ${urls.join(", ")}`);
		for (const [index, name] of names.entries()) {
			expect(output).toContain(scheme === "skill" ? `${name} skill.` : `Could not read ${urls[index]}`);
		}
	});

	it("keeps the first custom directory on the bare name and namespaces the other", async () => {
		const name = "same-name";
		const first = path.join(root, "first");
		const second = path.join(root, "second");
		const a = await writeSkill(first, name);
		const b = await writeSkill(second, name);
		const { warnings } = await activate([first, second]);
		expect(warnings.some(warning => warning.message.includes("collision"))).toBe(true);
		expect((await resolve(name)).sourcePath).toBe(a);
		expect((await resolve(`second/${name}`)).sourcePath).toBe(b);
	});

	it.each([false, true])("lets a custom skill override the default path (identical=%s)", async identical => {
		const name = "shared-name";
		const custom = path.join(root, "custom");
		const fallback = await writeSkill(
			path.join(root, ".claude", "skills"),
			name,
			"",
			identical ? "custom" : "default",
		);
		const file = await writeSkill(custom, name, "", "custom");
		const { skills } = await activate([custom], root);
		const primary = await resolve(name);
		expect(primary.sourcePath).toBe(file);
		expect(primary.content).toContain("from custom");
		const namespaced = skills.find(skill => skill.name === `claude/${name}`);
		expect(namespaced?.filePath).toBe(identical ? undefined : fallback);
	});
});
