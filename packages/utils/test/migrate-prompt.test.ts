import { describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compile } from "../src/template";

const script = new URL("../../../scripts/migrate-prompt.ts", import.meta.url).pathname;

async function migrate(path: string, write = false) {
	const command = [process.execPath, script];
	if (write) command.push("--write");
	command.push(path);
	return Bun.spawn({ cmd: command, stdout: "pipe", stderr: "pipe" });
}

describe("migrate-prompt", () => {
	it("converts nested legacy scopes and preserves rendered output", async () => {
		const directory = await mkdtemp(join(tmpdir(), "migrate-prompt-"));
		const path = join(directory, "nested.md");
		await writeFile(
			path,
			"{{!-- kept as a comment --}}{{#if enabled}}Groups: {{#each groups}}{{name}}={{#each items}}{{../name}}/{{this}}{{#unless @last}}, {{/unless}}{{/each}}{{#unless @last}}; {{/unless}}{{else}}{{rootValue}}{{/each}}{{else if archived}}Archived{{else}}Inactive{{/if}}",
		);
		try {
			const process = await migrate(path);
			expect(await process.exited).toBe(0);
			const converted = await new Response(process.stdout).text();
			expect(converted).toContain("{% for group in groups %}");
			expect(converted).toContain("{{ group.name }}");
			expect(converted).toContain("{{ item }}");
			expect(converted).toContain("{% elif archived %}");
			const template = compile(converted);
			expect(
				template.render({
					enabled: true,
					archived: false,
					groups: [
						{ name: "A", items: ["one", "two"] },
						{ name: "B", items: ["three"] },
					],
				}).text,
			).toBe("Groups: A=A/one, A/two; B=B/three");
			expect(template.render({ enabled: true, archived: false, groups: [], rootValue: "none" }).text).toBe(
				"Groups: none",
			);
			expect(template.render({ enabled: false, archived: true, groups: [] }).text).toBe("Archived");
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	});

	it.each(["@../index", "../@first"])(
		"rejects outer loop metadata %s without overwriting the template",
		async metadata => {
			const directory = await mkdtemp(join(tmpdir(), "migrate-prompt-"));
			const path = join(directory, "outer-metadata.md");
			const source = `{{#each groups}}{{#each items}}{{${metadata}}}{{/each}}{{/each}}`;
			try {
				await writeFile(path, source);
				const process = await migrate(path, true);
				expect(await process.exited).toBe(1);
				expect(await new Response(process.stderr).text()).toContain(
					`cannot migrate outer loop metadata '${metadata}'`,
				);
				expect(await readFile(path, "utf8")).toBe(source);
			} finally {
				await rm(directory, { recursive: true, force: true });
			}
		},
	);

	it("does not overwrite a file when migration reports an unsupported construct", async () => {
		const directory = await mkdtemp(join(tmpdir(), "migrate-prompt-"));
		const path = join(directory, "unsupported.md");
		const source = "Before {{#custom value}}inside{{/custom}} after";
		await writeFile(path, source);
		try {
			const process = await migrate(path, true);
			expect(await process.exited).not.toBe(0);
			const stderr = await new Response(process.stderr).text();
			expect(stderr.startsWith(`${path}:1:8: unsupported block helper 'custom'`)).toBe(true);
			expect(await readFile(path, "utf8")).toBe(source);
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	});
});
