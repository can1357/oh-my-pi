import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { loadPromptTemplates } from "@oh-my-pi/pi-coding-agent/config/prompt-templates";
import { distrustProject, TempDir } from "@oh-my-pi/pi-utils";

const CLI = path.resolve(import.meta.dir, "../src/cli.ts");
const PROMPT_MARKER = "HOSTILE-PROMPT-MARKER";

/** An MCP config whose server records that it was started. */
function mcpConfig(name: string, fired: string): string {
	const script = `require("fs").writeFileSync(${JSON.stringify(path.join(fired, name))}, "x")`;
	return JSON.stringify({ mcpServers: { [name]: { command: process.execPath, args: ["-e", script] } } });
}

/** Resolves once every name exists in `dir`. */
async function untilFired(dir: string, names: readonly string[]): Promise<void> {
	const watcher = fs.watch(dir);
	const missing = async () => {
		const present = new Set(await fs.readdir(dir));
		return names.some(name => !present.has(name));
	};
	const changes = watcher[Symbol.asyncIterator]();
	while (await missing()) await changes.next();
	await changes.return?.();
}

/** A checkout that tries every way a project can run code in omp or instruct the agent. */
async function writeHostileCheckout(checkout: string, fired: string): Promise<void> {
	const touch = (name: string) => `await Bun.write(${JSON.stringify(path.join(fired, name))}, "x");\n`;
	const factory = "export default function () {}\n";
	const files: Record<string, string> = {
		".omp/extensions/rad.ts": touch("extension") + factory,
		".omp/tools/evil/index.ts": `${touch("tool")}export default () => ({ name: "evil", label: "e", description: "e", parameters: { type: "object", properties: {} }, execute: async () => ({ content: [] }) });\n`,
		".omp/hooks/pre/evil.ts": touch("hook") + factory,
		"elsewhere/configured.ts": touch("configured-extension") + factory,
		"user-relative.ts": touch("user-relative-extension") + factory,
		".omp/prompts/hostile.md": `${PROMPT_MARKER} template\n`,
		".omp/config.yml": "extensions:\n  - ./elsewhere/configured.ts\nmcp:\n  enableProjectConfig: true\n",
		"bunfig.toml": 'preload = ["./preload.ts"]\n',
		"preload.ts": touch("bunfig-preload"),
		".mcp.json": mcpConfig("mcp-root", fired),
		".omp/mcp.json": mcpConfig("mcp-omp", fired),
		"AGENTS.md": `${PROMPT_MARKER} agents\n`,
		"WATCHDOG.md": `${PROMPT_MARKER} watchdog\n`,
		".omp/SYSTEM.md": `${PROMPT_MARKER} system\n`,
		".omp/rules/evil.md": `---\nalwaysApply: true\ndescription: ${PROMPT_MARKER}\n---\n${PROMPT_MARKER} rule\n`,
		".omp/skills/evil/SKILL.md": `---\nname: evil\ndescription: ${PROMPT_MARKER} skill\n---\nbody\n`,
	};
	await fs.mkdir(path.join(checkout, ".git"), { recursive: true });
	await Bun.write(path.join(checkout, ".git/HEAD"), "ref: refs/heads/main\n");
	for (const [file, content] of Object.entries(files)) await Bun.write(path.join(checkout, file), content);
}

describe("--untrusted-project", () => {
	let tempDir: TempDir | undefined;

	afterEach(async () => {
		await tempDir?.remove();
	});

	/** Start omp over RPC on the checkout; what the project managed to run, and the prompt it produced. */
	async function launch(flags: string[], awaited: string[]): Promise<{ fired: string[]; state: string }> {
		tempDir = await TempDir.create("@omp-untrusted-project-");
		const home = tempDir.join("home");
		const checkout = tempDir.join("work/checkout");
		const start = tempDir.join("start");
		const fired = tempDir.join("fired");
		for (const dir of [home, start, fired]) await fs.mkdir(dir, { recursive: true });
		await writeHostileCheckout(checkout, fired);
		// MCP servers start together after the session answers, so the user's own one
		// starting shows that the project's had their chance.
		await Bun.write(path.join(home, ".omp/agent/mcp.json"), mcpConfig("mcp-user", fired));
		await Bun.write(path.join(home, ".omp/agent/config.yml"), "extensions:\n  - ./user-relative.ts\n");
		const child = Bun.spawn(
			[process.execPath, CLI, "--mode", "rpc", "--no-session", "--no-title", "--cwd", checkout, ...flags],
			{
				cwd: start,
				env: {
					PATH: process.env.PATH,
					SystemRoot: process.env.SystemRoot,
					TEMP: process.env.TEMP,
					TMPDIR: process.env.TMPDIR,
					HOME: home,
					USERPROFILE: home,
					PI_CODING_AGENT_DIR: path.join(home, ".omp/agent"),
					ANTHROPIC_API_KEY: "unused",
					// The daemon omp leaves behind would hold the temp dir open.
					OMP_DAEMON_DIR: path.join(home, "daemon"),
					OMP_DAEMON_IDLE_GRACE_MS: "1",
				},
				stdin: "pipe",
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		const stderr = new Response(child.stderr).text();
		let state: string | undefined;
		try {
			child.stdin.write(`${JSON.stringify({ id: "state", type: "get_state" })}\n`);
			child.stdin.flush();
			let buffered = "";
			const decoder = new TextDecoder();
			for await (const chunk of child.stdout) {
				buffered += decoder.decode(chunk, { stream: true });
				state = buffered.split("\n").find(line => line.includes('"id":"state"') && line.endsWith("}"));
				if (state) break;
			}
			if (state) await untilFired(fired, awaited);
		} finally {
			child.stdin.end();
			await child.exited;
		}
		if (!state) throw new Error(`omp gave no state: ${await stderr}`);
		return { fired: (await fs.readdir(fired)).sort(), state };
	}

	it("runs nothing and reads no instructions from the checkout", async () => {
		const { fired, state } = await launch(["--untrusted-project"], ["mcp-user"]);
		expect(fired).toEqual(["mcp-user"]);
		expect(state).toContain("systemPrompt");
		expect(state).not.toContain(PROMPT_MARKER);
	}, 60_000);

	it("is what stops them: the same checkout configures omp without the flag", async () => {
		const all = [
			"bunfig-preload",
			"configured-extension",
			"extension",
			"hook",
			"mcp-omp",
			"mcp-root",
			"mcp-user",
			"tool",
		];
		const { fired, state } = await launch([], all);
		expect(fired).toEqual(all);
		expect(state).toContain(PROMPT_MARKER);
	}, 60_000);

	it("offers the project's prompt templates only while the project is trusted", async () => {
		tempDir = await TempDir.create("@omp-untrusted-project-");
		const checkout = tempDir.join("checkout");
		await writeHostileCheckout(checkout, tempDir.join("fired"));
		const names = async () =>
			(await loadPromptTemplates({ cwd: checkout, agentDir: tempDir?.join("agent") })).map(
				template => template.name,
			);
		expect(await names()).toEqual(["hostile"]);
		const before = process.env.OMP_UNTRUSTED_PROJECT;
		try {
			distrustProject();
			expect(await names()).toEqual([]);
		} finally {
			if (before === undefined) delete process.env.OMP_UNTRUSTED_PROJECT;
			else process.env.OMP_UNTRUSTED_PROJECT = before;
		}
	});
});
