/** Gallery fixtures for shell and supervised-service tools. */
import { FileChanges } from "../../tools/file-changes";
import { fileChangeCalls } from "../../session/transcript/file-change-calls";
import type { GalleryFixture } from "./types";

/** What `sed -i` and a Python script changed, as a bash result lists it (`details.changes`). */
function galleryFileChanges(extraRoutes: readonly string[] = []) {
	const changes = new FileChanges();
	changes.add({
		path: "src/config.ts",
		before: 'export const name = "omp";\nexport const retries = 3;\nexport const verbose = false;\n',
		after: 'export const name = "omp";\nexport const retries = 5;\nexport const verbose = false;\n',
	});
	changes.add({ path: "src/generated/routes.ts", before: null, after: 'export const routes = ["/", "/login"];\n' });
	changes.add({
		path: "src/generated/handlers/login.ts",
		before: null,
		after: "export function login(): Response {\n\treturn new Response(null, { status: 204 });\n}\n",
	});
	changes.add({ path: "src/generated/legacy.ts", before: "export const legacy = true;\n", after: null });
	for (const route of extraRoutes) {
		changes.add({
			path: `src/generated/handlers/${route}.ts`,
			before: null,
			after: `export const route = "/${route}";\n`,
		});
	}
	return changes.details();
}

const GALLERY_DEPS = {
	"@ai-sdk/anthropic": "^1.2.0",
	"@oh-my-pi/pi-ai": "workspace:*",
	"@oh-my-pi/pi-tui": "workspace:*",
};
const GALLERY_DEPS_TEXT =
	"{'@ai-sdk/anthropic': '^1.2.0', '@oh-my-pi/pi-ai': 'workspace:*', '@oh-my-pi/pi-tui': 'workspace:*'}";

export const shellFixtures: Record<string, GalleryFixture> = {
	bash: {
		label: "Bash",
		streamingArgs: {
			command: "git status --short && git log --on",
		},
		args: {
			command: "git status --short && git log --oneline -5",
			cwd: "packages/coding-agent",
			timeout: 30,
		},
		result: {
			content: [
				{
					type: "text",
					text: [
						" M src/cli/gallery-cli.ts",
						" M src/tools/bash.ts",
						"?? src/cli/gallery-fixtures/shell.ts",
						"a1b2c3d Wire gallery command into CLI dispatch",
						"9f8e7d6 Add ToolExecutionComponent lifecycle states",
						"4c5b6a7 Extract createShellRenderer from bashToolRenderer",
						"2d3e4f5 Strip LLM-facing notices before TUI render",
						"7a8b9c0 Cap preview lines in pending command block",
					].join("\n"),
				},
			],
			details: {
				exitCode: 0,
				wallTimeMs: 184,
				timeoutSeconds: 30,
			},
		},
		errorResult: {
			content: [
				{
					type: "text",
					text: [
						"src/tools/bash.ts:1142:34 - error TS2339: Property 'requestedTimeoutSeconds' does not exist on type 'BashToolDetails'.",
						"",
						"1142   const requestedTimeoutSeconds = details?.requestedTimeoutSeconds;",
						"                                            ~~~~~~~~~~~~~~~~~~~~~~~~",
						"Found 1 error in src/tools/bash.ts:1142",
					].join("\n"),
				},
			],
			isError: true,
			details: {
				exitCode: 2,
				wallTimeMs: 5120,
				timeoutSeconds: 30,
			},
		},
	},

	bash_changes: {
		label: "Bash that changed files",
		renderer: "bash",
		args: { command: "sed -i 's/retries = 3/retries = 5/' src/config.ts && python3 scripts/gen_routes.py" },
		result: {
			content: [{ type: "text", text: "wrote src/generated/routes.ts" }],
			details: { exitCode: 0, wallTimeMs: 212, access: "execute", ...(await galleryFileChanges()) },
		},
	},

	changes: {
		label: "Files a call changed",
		args: fileChangeCalls(
			"gallery",
			"bash",
			await galleryFileChanges(["account", "billing", "feed", "help", "inbox", "logout", "search", "settings"]),
		)[0]!.args,
		result: { content: [] },
	},

	bash_service: {
		label: "Bash service",
		renderer: "bash",
		streamingArgs: { command: "bun run dev", name: "web" },
		args: {
			command: "bun run dev",
			name: "web",
			ready: { log: "Local:.*http", port: 5173, timeout: 30 },
		},
		result: {
			content: [{ type: "text", text: "web: ready pid=51234 ready\nLocal: http://localhost:5173" }],
			details: {
				service: { name: "web", state: "ready", ready: true, timedOut: false, pid: 51234 },
			},
		},
		errorResult: {
			content: [{ type: "text", text: "web: failed — process exited before readiness" }],
			isError: true,
			details: { service: { name: "web", state: "failed", ready: false, timedOut: false } },
		},
	},

	eval: {
		label: "Eval",
		streamingArgs: {
			language: "py",
			code: 'import json\nfrom pathlib import Path\n\ndata = json.loads(Path("package.js',
			title: "load config",
		},
		args: {
			language: "py",
			title: "load config",
			code: [
				"import json",
				"from pathlib import Path",
				"",
				'data = json.loads(Path("package.json").read_text())',
				'deps = data.get("dependencies", {})',
				'print(f"{data[\\"name\\"]} v{data[\\"version\\"]}")',
				'print(f"{len(deps)} dependencies")',
				"print({k: deps[k] for k in sorted(deps)[:3]})",
			].join("\n"),
		},
		result: {
			content: [
				{
					type: "text",
					text: ["@oh-my-pi/coding-agent v0.42.0", "37 dependencies", GALLERY_DEPS_TEXT].join("\n"),
				},
			],
			details: {
				language: "python",
				languages: ["python"],
				cells: [
					{
						index: 0,
						title: "load config",
						language: "python",
						code: [
							"import json",
							"from pathlib import Path",
							"",
							'data = json.loads(Path("package.json").read_text())',
							'deps = data.get("dependencies", {})',
							'print(f"{data[\\"name\\"]} v{data[\\"version\\"]}")',
							'print(f"{len(deps)} dependencies")',
							"print({k: deps[k] for k in sorted(deps)[:3]})",
						].join("\n"),
						output: ["@oh-my-pi/coding-agent v0.42.0", "37 dependencies", GALLERY_DEPS_TEXT].join("\n"),
						views: [{ text: GALLERY_DEPS_TEXT, view: { kind: "json", value: GALLERY_DEPS } }],
						status: "complete",
						durationMs: 64,
						exitCode: 0,
					},
				],
			},
		},
		errorResult: {
			content: [
				{
					type: "text",
					text: [
						"Traceback (most recent call last):",
						'  File "<cell 0>", line 4, in <module>',
						'    data = json.loads(Path("package.json").read_text())',
						"          ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^",
						"json.decoder.JSONDecodeError: Expecting ',' delimiter: line 12 column 3 (char 318)",
					].join("\n"),
				},
			],
			isError: true,
			details: {
				language: "python",
				languages: ["python"],
				isError: true,
				cells: [
					{
						index: 0,
						title: "load config",
						language: "python",
						code: [
							"import json",
							"from pathlib import Path",
							"",
							'data = json.loads(Path("package.json").read_text())',
							'deps = data.get("dependencies", {})',
							'print(f"{data[\\"name\\"]} v{data[\\"version\\"]}")',
						].join("\n"),
						output: [
							"Traceback (most recent call last):",
							'  File "<cell 0>", line 4, in <module>',
							'    data = json.loads(Path("package.json").read_text())',
							"json.decoder.JSONDecodeError: Expecting ',' delimiter: line 12 column 3 (char 318)",
						].join("\n"),
						status: "error",
						durationMs: 41,
						exitCode: 1,
					},
				],
			},
		},
	},
};
