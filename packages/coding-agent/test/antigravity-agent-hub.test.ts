import { expect, test } from "bun:test";
import { TempDir } from "@oh-my-pi/pi-utils";
import { subagentProfiles } from "../src/antigravity/profiles";
import { nativeSubagents } from "../src/antigravity/subagent";
import { loadBundledAgents } from "../src/task/agents";
import { getTestModel } from "./helpers/model-fixtures";

test("bundled roles and newly created project agents keep their prompts and constrained tools", async () => {
	await using tmp = await TempDir.create("agy-agents-");
	const model = { ...getTestModel("antigravity-cli"), provider: "antigravity" };
	const models = {
		list: () => [model],
		current: () => model,
		resolve: (name: string) => (name === "@smol" || name === "@example" ? model : undefined),
		family: () => "test",
	};
	const profiles = await subagentProfiles(tmp.path(), models);
	for (const agent of loadBundledAgents()) expect(profiles.get(agent.name)).toContain(agent.systemPrompt);
	expect(profiles.get("sonic")).toContain(`model: "${model.id}"`);
	expect(profiles.get("scout")).not.toContain("run_command");
	expect(profiles.get("reviewer")).not.toContain("model:");
	const file = tmp.join(".omp", "agents", "probe.md");
	await Bun.write(
		file,
		'---\nname: local-check\ndescription: "Custom: test"\nmodel: "@example"\ntools: [eval, bash, missing, read]\n---\nLocal only',
	);
	await Bun.write(
		tmp.join(".omp", "agents", "limited.md"),
		"---\nname: limited\ndescription: Unsupported only\ntools: lsp, ast_grep\n---\nNo execution",
	);
	await Bun.write(
		tmp.join(".omp", "agents", "unsafe.md"),
		"---\nname: ../unsafe\ndescription: Escape\n---\nNot a filename",
	);
	const updated = await subagentProfiles(tmp.path(), models);
	expect(updated.get("local-check")).toContain("Local only");
	expect(updated.get("local-check")).toContain(`model: "${model.id}"`);
	expect(updated.get("local-check")).toContain("tools: [run_command, view_file]");
	expect(updated.get("limited")).toContain("tools: []");
	expect(updated.has("../unsafe")).toBe(false);
});

test("native child logs resolve by conversation only, never an arbitrary path", () => {
	const id = crypto.randomUUID();
	const raw = {
		subagents: [
			{
				log_uri: `file:///home/user/.gemini/antigravity-cli/brain/${id}/.system_generated/logs/transcript.jsonl`,
				type_name: "browser",
			},
			{ conversation_id: "../outside" },
			{ log_uri: "file:///etc/passwd" },
		],
	};
	expect(nativeSubagents(JSON.stringify(raw))).toEqual([
		{ typeName: "browser", role: "browser", prompt: "", conversationId: id },
	]);
});
