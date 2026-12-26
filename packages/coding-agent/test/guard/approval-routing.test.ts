import { describe, expect, it } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import type { ToolTier } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { BUILTIN_TOOLS, createToolCommandState, HIDDEN_TOOLS, type ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { type ApprovalMode, resolveApproval } from "@oh-my-pi/pi-coding-agent/tools/approval";
import { approvalTargetKey } from "@oh-my-pi/pi-coding-agent/tools/approval-targets";
import { GlobTool } from "@oh-my-pi/pi-coding-agent/tools/glob";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";

const unreviewed = { policy: "allow", source: "mode" };
const reviewed = { policy: "prompt", source: "mode" };

interface RouteOptions {
	mode?: ApprovalMode;
	policies?: Record<string, unknown>;
	restricted?: string[];
	/** The session directory; `null` when it is unknown. */
	cwd?: string | null;
}

/** How guard mode, or `mode`, answers a call before any review. */
function route(tool: Parameters<typeof resolveApproval>[0], args: unknown = {}, options: RouteOptions = {}) {
	const { mode = "guard", policies, restricted = [], cwd = "/work" } = options;
	const restrictions = cwd === null ? undefined : { restrictedFolders: restricted, cwd };
	return resolveApproval(tool, args, mode, policies, undefined, restrictions);
}

/**
 * A tool that reports `targets` (paths relative to `cwd`, absolute paths or URLs) as what it writes and,
 * when given, names `touched` as the files it really rewrites.
 */
function writing(targets?: string[], { touched, cwd = "/work" }: { touched?: string[]; cwd?: string } = {}) {
	const key = (target: string) => (target.includes("://") ? target : approvalTargetKey(cwd, target)!);
	return {
		name: "write",
		approval: "write" as ToolTier,
		approvalCacheTargets: () => targets?.map(key),
		...(touched && { touchedFiles: () => touched.map(key) }),
	};
}

describe("reads in guard mode", () => {
	const session: ToolSession = {
		cwd: "/work",
		hasUI: true,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated(),
		isToolActive: name => name === "bash",
	};
	session.toolCommands = createToolCommandState(session, new Map(), new Set());
	const factories = { ...BUILTIN_TOOLS, ...HIDDEN_TOOLS };

	it.each([
		["read", { path: "src/a.ts:10-25" }],
		["read", { path: "local://notes.md;help://read" }],
		["grep", { pattern: "https://example.com", path: "src" }],
		["ast_grep", { pat: "log($A)" }],
		["glob", { pattern: "*.ts" }],
		["find", { query: "where is parsing?", grep_keywords: [] }],
		["video_read", { action: "metadata", video_id: "video-1" }],
		["ask", {}],
		["todo", {}],
		["bash", { command: 'reject "wrong file"' }],
	] as const)("runs a local read-tier %s without review", async (name, args) => {
		expect(route((await factories[name](session))!, args)).toMatchObject(unreviewed);
	});

	it.each([
		["read", { path: "https://example.com/doc:raw" }],
		["read", { path: "http://127.0.0.1:8123/" }],
		["read", { path: "README.md; www.example.com" }],
		["read", { path: "pr://12" }],
		["read", { path: "mcp://server/data" }],
		["read", { path: "custom://server/data" }],
		["grep", { path: '["src","https:\\/\\/example.com"]' }],
		["ast_grep", { paths: ["src", "https:/example.com"] }],
		["glob", { path: "src", pattern: "*.ts;pr://12" }],
		["find", { path: "mcp://server/data" }],
		["web_search", { query: "private query" }],
	] as const)("reviews a remote read-tier %s", async (name, args) => {
		expect(route((await factories[name](session))!, args)).toMatchObject(reviewed);
	});

	it.each(["read", "ask", "bash", "github", "external_lookup"])("reviews an undeclared read named %s", name => {
		expect(route({ name, approval: "read" }, { path: "src/a.ts" })).toMatchObject(reviewed);
	});

	it.each([undefined, "allow"])(
		"reviews a command that a built-in safety check matches, with bash set to %s",
		async bash => {
			const answer = route(
				(await factories.bash(session))!,
				{ command: "echo shutdown now" },
				{ policies: { bash } },
			);
			expect(answer).toMatchObject({ ...reviewed, override: false, reason: "Critical pattern detected" });
		},
	);

	it("reviews a relative glob delegated to a custom filesystem", () => {
		const glob = new GlobTool(session, { operations: { exists: () => true, glob: () => [] } });
		expect(route(glob, { path: "src" })).toMatchObject(reviewed);
	});
});

describe("writes in guard mode", () => {
	const outside = path.join(os.homedir(), ".zshrc");
	const scratch = path.join(os.tmpdir(), "scratch");

	it.each([
		["to the session and OS temp directories and a sandboxed URL", writing(["src/a.ts", scratch, "local://c.md"])],
		["to a URL that rewrites a file in the session directory", writing(["conflict://3"], { touched: ["src/a.ts"] })],
		["to a name that only resembles a protected one", writing(["docs/agents-guide.md", ".github/workflows/ci.yml"])],
	])("runs one %s without review", (_name, tool) => {
		expect(route(tool)).toMatchObject(unreviewed);
	});

	it.each([
		["outside the session directory", writing([outside])],
		["that leaves the session directory through ..", writing(["../sibling/a.ts"])],
		["with one target outside", writing(["a.ts", outside])],
		["without targets", writing()],
		["with an empty target list", writing([])],
		["to a URL that rewrites a file outside", writing(["conflict://3"], { touched: [outside] })],
		["to a protected name in the temp directory", writing([path.join(scratch, ".git", "config")])],
		["of exec tier in the session directory", { ...writing(["a.ts"]), approval: "exec" as const }],
		["of undeclared tier in the session directory", { ...writing(["a.ts"]), approval: undefined }],
	])("reviews one %s", (_name, tool) => {
		expect(route(tool)).toMatchObject(reviewed);
	});

	it.each([
		["input to a running service", "proc://example"],
		["a note in a vault", "vault://Notes/x.md"],
		["a setting", "cfg://tools.approvalMode"],
	])("reviews the write tool sending %s", (_name, url) => {
		const write = new WriteTool({ cwd: "/work" } as ToolSession);
		expect(route(write, { path: url, content: "text" })).toMatchObject(reviewed);
	});

	it("reviews one while the session directory is unknown", () => {
		expect(route(writing(["a.ts"]), {}, { cwd: null })).toMatchObject(reviewed);
	});

	it.each([
		".git/hooks/pre-commit",
		".omp/config.yml",
		".pi/settings.json",
		".claude/settings.json",
		".codex/config.toml",
		".cursor/rules/style.mdc",
		".agents/skills/deploy/SKILL.md",
		".agent/SYSTEM.md",
		".mcp.json",
		"nested/mcp.json",
		".envrc",
		".husky/pre-commit",
		"AGENTS.md",
		"packages/app/CLAUDE.md",
		"docs/GEMINI.md",
		"packages/app/agents.md",
	])("reviews one to %s in the session directory, naming the path", target => {
		expect(route(writing([target]))).toMatchObject({
			...reviewed,
			reason: expect.stringContaining(path.basename(target)),
		});
	});

	it("treats a checkout below an agent directory as an ordinary session directory", () => {
		const cwd = path.join(os.homedir(), ".cursor", "worktrees", "repo");
		expect(route(writing(["src/a.ts"], { cwd }), {}, { cwd })).toMatchObject(unreviewed);
		expect(route(writing([".git/config"], { cwd }), {}, { cwd })).toMatchObject(reviewed);
	});
});

describe("answers a guard review never replaces", () => {
	const exec = { name: "bash", approval: "exec" as const };
	const own = (policy: "allow" | "deny" | "prompt") => ({
		name: "bash",
		approval: () => ({ tier: "exec" as const, policy, override: true, reason: "pattern rule" }),
	});
	const read = { name: "bash", approval: () => ({ tier: "read" as const, policy: "allow" as const }) };
	const matched = { name: "bash", approval: () => ({ tier: "exec" as const, override: true }) };
	const restricted = { policy: "prompt", source: "restriction" };

	it.each<[string, Parameters<typeof route>[0], RouteOptions, object]>([
		["a user's deny", exec, { policies: { bash: "deny" } }, { policy: "deny", source: "user" }],
		["a user's prompt", exec, { policies: { bash: "prompt" } }, { policy: "prompt", source: "user" }],
		["a user's allow", exec, { policies: { bash: "allow" } }, { policy: "allow", source: "user" }],
		["a tool's own deny", own("deny"), {}, { policy: "deny", source: "tool" }],
		["a tool's own prompt", own("prompt"), {}, { policy: "prompt", source: "tool" }],
		["a tool's own allow", own("allow"), {}, { policy: "allow", source: "tool" }],
		["a user's prompt on a read", read, { policies: { bash: "prompt" } }, { policy: "prompt", source: "user" }],
		[
			"a user's prompt on a safety match",
			matched,
			{ policies: { bash: "prompt" } },
			{ policy: "prompt", source: "tool" },
		],
		["a restricted working directory", exec, { restricted: ["/work"] }, restricted],
		["a restricted target", writing(["secrets/key.pem"]), { restricted: ["/work/secrets"] }, restricted],
	])("keeps %s", (_name, tool, options, answer) => {
		expect(route(tool, {}, options)).toMatchObject(answer);
	});
});

it.each<[ApprovalMode, ToolTier, "allow" | "prompt", string[]]>([
	["always-ask", "read", "allow", []],
	["always-ask-cached", "read", "allow", []],
	["write", "read", "allow", []],
	["always-ask", "write", "prompt", ["a.ts"]],
	["write", "write", "allow", ["/elsewhere/a.ts"]],
	["yolo", "write", "allow", ["/elsewhere/a.ts"]],
])("%s mode answers a %s by its tier alone: %s", (mode, approval, policy, targets) => {
	expect(route({ ...writing(targets), approval }, {}, { mode })).toMatchObject({ policy, source: "mode" });
});
