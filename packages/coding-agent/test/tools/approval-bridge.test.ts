import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as nodeUrl from "node:url";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { createArchivePrelude } from "@oh-my-pi/pi-coding-agent/archive/prelude-definition";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createDsmPrelude, releaseDsmReferences } from "@oh-my-pi/pi-coding-agent/disasm/prelude-definition";
import { type HostEvalPreludeDefinition, invokeEvalPrelude } from "@oh-my-pi/pi-coding-agent/eval/preludes";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type {
	Extension,
	ExtensionUIContext,
	ToolCallEvent,
	ToolCallEventResult,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import {
	authorizeBridgeSubject,
	ExtensionToolWrapper,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import { createReadToolDefinition } from "@oh-my-pi/pi-coding-agent/extensibility/legacy-pi-coding-agent-shim";
import { createRatchetPrelude } from "@oh-my-pi/pi-coding-agent/ratchet/prelude-definition";
import { SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets/obfuscator";
import { obfuscateToolArguments, obfuscateToolResult } from "@oh-my-pi/pi-coding-agent/secrets/message-transform";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { sessionDirForCwd } from "@oh-my-pi/pi-coding-agent/session/session-paths";
import type { Tool, ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import {
	type ApprovalSubject,
	approvalFolderCandidate,
	authorizeDirectSubject,
	hasApprovalCacheTargets,
	resolveApproval,
} from "@oh-my-pi/pi-coding-agent/tools/approval";
import { approvalDirectoryKey, getApprovalGrants } from "@oh-my-pi/pi-coding-agent/tools/approval-cache";
import { approvalTargetKey, approvalTreeSearchKey } from "@oh-my-pi/pi-coding-agent/tools/approval-targets";
import { createBrowserPreludeDefinition } from "@oh-my-pi/pi-coding-agent/tools/browser/prelude-definition";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import { __saveDirsForTests, getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils/dirs";
import { noopContextActions, noopExtensionActions } from "../helpers/sdk-bare-session";

let temp: TempDir;
let cwd: string;
let restricted: string;
let restoreDirs: () => void;

beforeEach(() => {
	temp = TempDir.createSync("omp-approval-bridge-");
	cwd = temp.path();
	restricted = path.join(cwd, "restricted");
	fs.mkdirSync(restricted, { recursive: true });
	fs.mkdirSync(path.join(cwd, "open"), { recursive: true });
	restoreDirs = __saveDirsForTests();
	setAgentDir(path.join(cwd, "agent"));
});

afterEach(() => {
	restoreDirs();
	temp.removeSync();
});

/** Builds a tool context with inert defaults; `overrides` supply the fields a case cares about. */
function makeToolContext(overrides: Partial<AgentToolContext> & Pick<AgentToolContext, "settings" | "sessionManager">) {
	return {
		isIdle: () => true,
		hasQueuedMessages: () => false,
		abort: () => {},
		...overrides,
	} as AgentToolContext;
}

/** An always-ask-cached session with a UI whose menu answers with the first option `pick` accepts. */
function cachedGrantHarness(
	pick: (option: string) => boolean,
	grantKind: string,
	buildPrelude: (
		session: ToolSession,
		invoke: () => Promise<{ content: { type: "text"; text: string }[] }>,
	) => HostEvalPreludeDefinition,
) {
	const select = vi.fn(async (_title: string, options: string[]) => {
		const choice = options.find(pick);
		if (!choice) throw new Error(`No ${grantKind} grant offered: ${options.join(" | ")}`);
		return choice;
	});
	const invoke = vi.fn(async () => ({ content: [{ type: "text" as const, text: "ok" }] }));
	const settings = Settings.isolated({ "tools.approvalMode": "always-ask-cached" });
	const sessionMgr = SessionManager.inMemory(cwd);
	const session: ToolSession = {
		cwd,
		hasUI: true,
		settings,
		getSessionFile: () => null,
		getSessionId: () => sessionMgr.getSessionId(),
		getSessionSpawns: () => "*",
		getEvalPreludes: () => [prelude],
	};
	const prelude = buildPrelude(session, invoke);
	const ctx = makeToolContext({
		hasUI: true,
		ui: { select } as unknown as ExtensionUIContext,
		settings,
		sessionManager: sessionMgr,
	});
	return { session, ctx, select, invoke };
}

describe("approvalTouchesFilesystem and bridge authorization", () => {
	it("skips implicit cwd restriction when approvalTouchesFilesystem returns false while keeping explicit restriction paths", () => {
		const sandboxTool: ApprovalSubject = {
			name: "eval",
			approval: "read",
			approvalTouchesFilesystem: () => false,
			approvalRestrictionPaths: args =>
				isRecord(args) && typeof args.extraPath === "string" ? [args.extraPath] : undefined,
		};

		const restrictions = { restrictedFolders: [cwd, restricted], cwd };
		expect(resolveApproval(sandboxTool, {}, "yolo", {}, undefined, restrictions).policy).toBe("allow");
		expect(
			resolveApproval(
				sandboxTool,
				{ extraPath: path.join(restricted, "secret.txt") },
				"yolo",
				{},
				undefined,
				restrictions,
			),
		).toMatchObject({ policy: "prompt", source: "restriction" });
	});

	it("authorizeBridgeSubject fails closed without UI under always-ask and restrictedFolders before execution", async () => {
		const execute = vi.fn(async () => ({ content: [{ type: "text" as const, text: "ran" }] }));
		const tool: AgentTool = {
			name: "probe",
			label: "Probe",
			description: "Probe tool",
			parameters: type({}),
			approval: "read",
			approvalCacheTargets: args =>
				isRecord(args) && typeof args.path === "string" ? [approvalTargetKey(cwd, args.path)!] : undefined,
			execute,
		};
		const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
		try {
			const modelRegistry = new ModelRegistry(authStorage);
			const sessionMgr = SessionManager.inMemory(cwd);
			const runner = new ExtensionRunner([], new ExtensionRuntime(), getAgentDir(), sessionMgr, modelRegistry);
			const wrapper = new ExtensionToolWrapper(tool, runner);
			const settings = Settings.isolated({
				"tools.approvalMode": "always-ask",
				"tools.restrictedFolders": [restricted],
			});
			const session = {
				cwd,
				settings,
				getSessionId: () => sessionMgr.getSessionId(),
				getExtensionRunner: () => runner,
			};

			await expect(
				authorizeBridgeSubject(
					wrapper,
					{ path: "restricted/secret.txt" },
					{
						session,
						toolCallId: "bridge-1",
						label: "probe",
						context: makeToolContext({ hasUI: false, settings, sessionManager: sessionMgr }),
					},
				),
			).rejects.toThrow(/requires approval/i);
			expect(execute).not.toHaveBeenCalled();

			const directExecSubject: ApprovalSubject = {
				name: "direct_probe",
				approval: "exec",
			};
			await expect(
				authorizeBridgeSubject(
					directExecSubject,
					{},
					{
						session,
						toolCallId: "bridge-2",
						label: "direct_probe",
						context: makeToolContext({ hasUI: false, settings, sessionManager: sessionMgr }),
					},
				),
			).rejects.toThrow(/requires approval/i);

			const restrictedDirectSubject: ApprovalSubject = {
				name: "direct_restricted",
				approval: "read",
				approvalRestrictionPaths: () => [path.join(restricted, "secret.txt")],
			};
			await expect(
				authorizeBridgeSubject(
					restrictedDirectSubject,
					{},
					{
						session,
						toolCallId: "bridge-3",
						label: "direct_restricted",
						context: makeToolContext({
							hasUI: false,
							settings: Settings.isolated({
								"tools.approvalMode": "yolo",
								"tools.restrictedFolders": [restricted],
							}),
							sessionManager: sessionMgr,
						}),
					},
				),
			).rejects.toThrow(/requires approval/i);
		} finally {
			authStorage.close();
		}
	});

	it("records always-ask-cached grants across invokeEvalPrelude calls via approvalCacheTargets", async () => {
		const targetFile = path.join(cwd, "open", "notes.txt");
		const siblingFile = path.join(cwd, "open", "sibling.txt");
		await Bun.write(targetFile, "hello\n");
		await Bun.write(siblingFile, "world\n");

		// Answer with the exact-file grant, not the directory grant the menu lists first.
		const { session, ctx, select, invoke } = cachedGrantHarness(
			option => option === "Approve File",
			"exact-file",
			(_session, invoke) => ({
				name: "notes",
				documentation: "Read notes.",
				javascript: "",
				python: "",
				exports: ["notes"],
				approval: "read",
				approvalCacheTargets: args => {
					const p = isRecord(args) && typeof args.path === "string" ? args.path : undefined;
					const key = p ? approvalTargetKey(cwd, p) : undefined;
					return key ? [key] : undefined;
				},
				invoke,
			}),
		);

		await invokeEvalPrelude("notes", { path: "open/notes.txt" }, { session, toolCallId: "p-1", context: ctx });
		await invokeEvalPrelude("notes", { path: "open/notes.txt" }, { session, toolCallId: "p-2", context: ctx });

		expect(select).toHaveBeenCalledTimes(1);
		expect(invoke).toHaveBeenCalledTimes(2);

		// A file grant covers that file only: a sibling in the same directory still prompts.
		await invokeEvalPrelude("notes", { path: "open/sibling.txt" }, { session, toolCallId: "p-3", context: ctx });
		expect(select).toHaveBeenCalledTimes(2);
		expect(invoke).toHaveBeenCalledTimes(3);
	});

	it("does not let an approved single-project archive call satisfy a later all-projects call", async () => {
		const openDir = path.join(cwd, "open");
		// The real archive prelude decides the cache targets; only the host call itself is stubbed.
		const { session, ctx, select, invoke } = cachedGrantHarness(
			option => option.startsWith("Approve Directory") || option === "Approve Once",
			"directory",
			(session, invoke) => ({ ...createArchivePrelude(session), invoke }),
		);

		await invokeEvalPrelude(
			"archive",
			{ action: "sessions", project: openDir },
			{ session, toolCallId: "a-1", context: ctx },
		);
		expect(select).toHaveBeenCalledTimes(1);

		// Repeating the same project is remembered.
		await invokeEvalPrelude(
			"archive",
			{ action: "sessions", project: openDir },
			{ session, toolCallId: "a-2", context: ctx },
		);
		expect(select).toHaveBeenCalledTimes(1);

		// All projects is a wider read than the granted one, so it prompts again.
		await invokeEvalPrelude(
			"archive",
			{ action: "sessions", project: "*" },
			{ session, toolCallId: "a-3", context: ctx },
		);
		expect(select).toHaveBeenCalledTimes(2);
		expect(invoke).toHaveBeenCalledTimes(3);
	});
});

/** A session carrying only what the approval and prelude definitions under test read. */
function makeSession(settings: Settings, sessionMgr: SessionManager = SessionManager.inMemory(cwd)): ToolSession {
	return {
		cwd,
		hasUI: true,
		settings,
		getSessionFile: () => null,
		getSessionId: () => sessionMgr.getSessionId(),
		getSessionSpawns: () => "*",
	};
}

/** `tools.restrictedFolders` as the call sees it when it runs in `cwd`. */
const restrictionsOf = (folders: readonly string[]) => ({ restrictedFolders: folders, cwd });

/** Direct authorization in `always-ask-cached` against a UI whose menu answers with the first option `pick` accepts. */
function cachedDirectApprover(pick: (option: string) => boolean) {
	const select = vi.fn(async (_title: string, options: string[]) => {
		const choice = options.find(pick);
		if (!choice) throw new Error(`No accepted choice offered: ${options.join(" | ")}`);
		return choice;
	});
	const settings = Settings.isolated({ "tools.approvalMode": "always-ask-cached" });
	const sessionMgr = SessionManager.inMemory(cwd);
	const context = makeToolContext({
		hasUI: true,
		ui: { select } as unknown as ExtensionUIContext,
		settings,
		sessionManager: sessionMgr,
	});
	const authorize = (subject: ApprovalSubject, args: unknown, toolCallId: string) =>
		authorizeDirectSubject(subject, args, {
			cwd,
			settings,
			sessionId: sessionMgr.getSessionId(),
			context,
			label: subject.name,
			toolCallId,
		});
	return { select, authorize };
}

/** One named secret and the `toolSecrets` that redact it, built on the production obfuscator. */
function namedSecret() {
	const secret = "vault-secret-9d41";
	const obfuscator = new SecretObfuscator([], "approval-bridge-test");
	obfuscator.registerNamedSecret("bridge_value", secret);
	const token = obfuscator.placeholderForNamedSecret("bridge_value");
	if (!token) throw new Error("named secret was not registered");
	const toolSecrets: NonNullable<AgentToolContext["toolSecrets"]> = {
		prepareArguments: args => args,
		sanitizeArguments: args => obfuscateToolArguments(obfuscator, args),
		transformResult: result => obfuscateToolResult(obfuscator, result),
		deliverUpdate: (update, _toolName, deliver) => deliver(obfuscateToolResult(obfuscator, update)),
		sanitizeText: text => obfuscator.obfuscate(text),
	};
	return { secret, token, toolSecrets };
}

describe("approvalRestrictionPaths and cache targets", () => {
	it("enforces approvalRestrictionPaths alongside non-empty approvalCacheTargets", () => {
		const openFile = path.join(cwd, "open", "notes.txt");
		const secretFile = path.join(restricted, "secret.txt");
		const subject = (extra: string | undefined): ApprovalSubject => ({
			name: "dual_target",
			approval: "read",
			approvalCacheTargets: () => [approvalTargetKey(cwd, openFile)!],
			approvalRestrictionPaths: () => (extra === undefined ? undefined : [extra]),
		});
		const restrictions = restrictionsOf([restricted]);

		expect(resolveApproval(subject(undefined), {}, "yolo", {}, undefined, restrictions).policy).toBe("allow");
		expect(resolveApproval(subject(secretFile), {}, "yolo", {}, undefined, restrictions)).toMatchObject({
			policy: "prompt",
			source: "restriction",
		});
	});

	it("does not let an approved commit tree grant (exec) allow a write to a file in the repository root", async () => {
		const root = path.join(cwd, "open");
		const commitLike: ApprovalSubject = {
			name: "commit",
			approval: "exec",
			approvalCacheTargets: () => [approvalTreeSearchKey(approvalDirectoryKey(root))],
		};
		const writeProbe: ApprovalSubject = {
			name: "write_probe",
			approval: "write",
			approvalCacheTargets: args =>
				isRecord(args) && typeof args.path === "string" ? [approvalTargetKey(root, args.path)!] : undefined,
		};
		// First match wins: the commit menu offers the target grant "Approve"; the write menu has no bare "Approve".
		const { select, authorize } = cachedDirectApprover(option => option === "Approve" || option === "Approve Once");

		await authorize(commitLike, {}, "c-1");
		expect(select).toHaveBeenCalledTimes(1);
		// The commit grant itself is remembered ...
		await authorize(commitLike, {}, "c-2");
		expect(select).toHaveBeenCalledTimes(1);

		// ... but it never reaches a write into that tree.
		await authorize(writeProbe, { path: path.join(root, "package.json") }, "w-1");
		expect(select).toHaveBeenCalledTimes(2);
	});

	it("reports no cache targets for a mixed-tier ReadTool list yet still enforces restrictedFolders on every part", () => {
		const notes = path.join(cwd, "open", "notes.txt");
		const pdf = path.join(restricted, "doc.pdf");
		fs.writeFileSync(notes, "hello\n");
		fs.writeFileSync(pdf, "%PDF-1.4\n");
		const settings = Settings.isolated({ "tools.restrictedFolders": [restricted] });
		const tool = new ReadTool(makeSession(settings));
		const mixed = { path: "open/notes.txt;restricted/doc.pdf:page-1.png" };

		expect(tool.approval(mixed)).toBe("exec");
		expect(tool.approvalCacheTargets(mixed)).toBeUndefined();
		expect(tool.approvalRestrictionPaths(mixed)).toContain(approvalTargetKey(cwd, "restricted/doc.pdf:page-1.png"));
		// The PDF behind the image member is checked too: it may be a symlink into a restricted folder.
		expect(tool.approvalRestrictionPaths(mixed)).toContain(approvalTargetKey(cwd, pdf));

		const restrictions = restrictionsOf([restricted]);
		// An exec-tier grant is never remembered for the plain text file: the call has nothing to remember.
		expect(hasApprovalCacheTargets(tool, mixed)).toBe(false);
		expect(
			resolveApproval(tool, mixed, "always-ask-cached", {}, getApprovalGrants(undefined, "sess"), undefined),
		).toMatchObject({ policy: "prompt", tier: "exec", source: "mode" });
		expect(resolveApproval(tool, mixed, "yolo", {}, undefined, restrictions)).toMatchObject({
			policy: "prompt",
			source: "restriction",
		});

		// Same-tier lists keep their targets and need no extra restriction paths.
		const plain = { path: "open/notes.txt;open/other.txt" };
		expect(tool.approval(plain)).toBe("read");
		expect(tool.approvalCacheTargets(plain)).toHaveLength(2);
		expect(tool.approvalRestrictionPaths(plain)).toBeUndefined();
		expect(resolveApproval(tool, plain, "yolo", {}, undefined, restrictions).policy).toBe("allow");
	});

	it("applies the same mixed-tier handling through the legacy createReadToolDefinition", () => {
		fs.writeFileSync(path.join(cwd, "open", "notes.txt"), "hello\n");
		fs.writeFileSync(path.join(restricted, "doc.pdf"), "%PDF-1.4\n");
		const definition = createReadToolDefinition(cwd);
		const { approvalRestrictionPaths } = definition as {
			approvalRestrictionPaths?: ApprovalSubject["approvalRestrictionPaths"];
		};
		const subject: ApprovalSubject = {
			name: definition.name,
			approval: definition.approval,
			approvalCacheTargets: definition.approvalCacheTargets,
			approvalRestrictionPaths,
		};
		const mixed = { path: "open/notes.txt;restricted/doc.pdf:page-1.png" };

		expect(resolveApproval(subject, mixed, "yolo", {}, undefined, undefined)).toMatchObject({
			policy: "allow",
			tier: "exec",
		});
		expect(subject.approvalCacheTargets?.(mixed)).toBeUndefined();
		expect(resolveApproval(subject, mixed, "yolo", {}, undefined, restrictionsOf([restricted]))).toMatchObject({
			policy: "prompt",
			source: "restriction",
		});
		// A list of plain files keeps its read tier and stays outside the restricted folder.
		expect(
			resolveApproval(
				subject,
				{ path: "open/notes.txt;open/other.txt" },
				"yolo",
				{},
				undefined,
				restrictionsOf([restricted]),
			),
		).toMatchObject({ policy: "allow", tier: "read" });
	});
});

describe("archive prelude approval keys", () => {
	it("keys a single-project grant on its session directory, never on the project's files or all projects", async () => {
		const project = path.join(cwd, "open");
		const projectFile = path.join(project, "notes.txt");
		await Bun.write(projectFile, "hello\n");
		const settings = Settings.isolated({ "tools.approvalMode": "always-ask-cached" });
		const prelude = createArchivePrelude(makeSession(settings));

		expect(prelude.approvalCacheTargets?.({ action: "sessions", project })).toEqual([
			approvalDirectoryKey(sessionDirForCwd(project)),
		]);
		expect(prelude.approvalCacheTargets?.({ action: "sessions", project: "*" })).not.toEqual(
			prelude.approvalCacheTargets?.({ action: "sessions", project }),
		);
		// Malformed arguments leave nothing to remember.
		expect(prelude.approvalCacheTargets?.({ action: "bogus" })).toBeUndefined();
		expect(prelude.approvalCacheTargets?.({ action: "sessions", project: 7 })).toBeUndefined();
		expect(prelude.approvalCacheTargets?.(undefined)).toBeUndefined();

		const { select, authorize } = cachedDirectApprover(
			option => option.startsWith("Approve Directory") || option === "Approve Once",
		);
		await authorize(prelude, { action: "sessions", project }, "arch-1");
		expect(select).toHaveBeenCalledTimes(1);
		await authorize(prelude, { action: "sessions", project }, "arch-2");
		expect(select).toHaveBeenCalledTimes(1);

		// The archive grant covers the session directory, not the project's own files.
		const readProbe: ApprovalSubject = {
			name: "read_probe",
			approval: "read",
			approvalCacheTargets: () => [approvalTargetKey(cwd, projectFile)!],
		};
		await authorize(readProbe, {}, "arch-read");
		expect(select).toHaveBeenCalledTimes(2);
		await authorize(prelude, { action: "sessions", project: "*" }, "arch-all");
		expect(select).toHaveBeenCalledTimes(3);
	});

	it("enforces restrictedFolders on a single project, also when the call omits its project", () => {
		const settings = Settings.isolated();
		const restrictions = restrictionsOf([restricted]);
		const prelude = createArchivePrelude(makeSession(settings));
		const sessions = (args: Record<string, unknown>) =>
			resolveApproval(prelude, { action: "sessions", ...args }, "yolo", {}, undefined, restrictions);

		expect(sessions({ project: restricted })).toMatchObject({ policy: "prompt", source: "restriction" });
		expect(sessions({ project: path.join(cwd, "open") }).policy).toBe("allow");
		// An omitted project means the session's own cwd.
		expect(sessions({}).policy).toBe("allow");
		const insideRestricted = createArchivePrelude({ ...makeSession(settings), cwd: restricted });
		expect(
			resolveApproval(insideRestricted, { action: "sessions" }, "yolo", {}, undefined, restrictions),
		).toMatchObject({ policy: "prompt", source: "restriction" });
	});

	it("keys all-project calls on archive:all and offers a plain Approve grant, never a file grant", async () => {
		const prelude = createArchivePrelude(
			makeSession(Settings.isolated({ "tools.approvalMode": "always-ask-cached" })),
		);
		expect(prelude.approvalCacheTargets?.({ action: "projects" })).toEqual(["archive:all"]);
		expect(prelude.approvalCacheTargets?.({ action: "session", id: "abc123" })).toEqual(["archive:all"]);

		const { select, authorize } = cachedDirectApprover(option => option === "Approve");
		await authorize(prelude, { action: "session", id: "abc123" }, "all-1");
		const offered = select.mock.calls[0]![1];
		expect(offered).toContain("Approve");
		expect(offered).toContain("Always Approve");
		expect(offered).not.toContain("Approve File");
		expect(offered).not.toContain("Always Approve File");
		expect(offered.some(option => option.startsWith("Approve Directory"))).toBe(false);
	});
});

describe("authorizeDirectSubject with toolSecrets", () => {
	it("prompts with redacted args, never persists a grant, and scrubs secrets from thrown errors", async () => {
		const { secret, token, toolSecrets } = namedSecret();
		const target = path.join(cwd, "open", "notes.txt");
		const subject: ApprovalSubject = {
			name: "secret_probe",
			approval: "exec",
			approvalCacheTargets: () => [approvalTargetKey(cwd, target)!],
		};
		const titles: string[] = [];
		const choicesSeen: string[][] = [];
		const select = vi.fn(async (title: string, options: string[]) => {
			titles.push(title);
			choicesSeen.push(options);
			return options.find(option => option === "Approve File" || option === "Approve") ?? "Deny";
		});
		const settings = Settings.isolated({ "tools.approvalMode": "always-ask-cached" });
		const sessionMgr = SessionManager.inMemory(cwd);
		const context = makeToolContext({
			hasUI: true,
			ui: { select } as unknown as ExtensionUIContext,
			settings,
			sessionManager: sessionMgr,
			toolSecrets,
		});
		const authorize = (args: unknown, toolCallId: string) =>
			authorizeDirectSubject(subject, args, {
				cwd,
				settings,
				sessionId: sessionMgr.getSessionId(),
				context,
				label: subject.name,
				toolCallId,
			});

		await authorize({ path: target, command: `echo ${secret}` }, "s-1");
		await authorize({ path: target, command: `echo ${secret}` }, "s-2");
		expect(select).toHaveBeenCalledTimes(2);
		expect(titles.join("\n")).not.toContain(secret);
		expect(titles[0]).toContain(token);
		// No grant of any kind is offered for a call carrying a secret.
		expect(choicesSeen[0]).toEqual(["Approve", "Deny"]);

		// Nothing was remembered: the same target without a secret still asks, and only then is remembered.
		await authorize({ path: target, command: "echo plain" }, "s-3");
		expect(select).toHaveBeenCalledTimes(3);
		expect(choicesSeen[2]).toContain("Approve File");
		await authorize({ path: target, command: "echo plain" }, "s-4");
		expect(select).toHaveBeenCalledTimes(3);

		// Thrown errors carry the placeholder, not the secret: tool deny, user denial, and no-UI restriction.
		const denySubject: ApprovalSubject = {
			name: "deny_probe",
			approval: () => ({ tier: "exec", policy: "deny", reason: `refusing ${secret}` }),
		};
		const denied = await authorizeDirectSubject(
			denySubject,
			{ command: `echo ${secret}` },
			{
				cwd,
				settings,
				sessionId: sessionMgr.getSessionId(),
				context,
				label: "deny_probe",
				toolCallId: "s-deny",
			},
		).then(
			() => undefined,
			(error: unknown) => error,
		);
		expect(denied).toBeInstanceOf(Error);
		expect((denied as Error).message).not.toContain(secret);
		expect((denied as Error).message).toContain(token);

		const refusing = makeToolContext({
			hasUI: true,
			ui: { select: async () => "Deny" } as unknown as ExtensionUIContext,
			settings,
			sessionManager: sessionMgr,
			toolSecrets,
		});
		const userDenied = await authorizeDirectSubject(
			{ name: "plain_probe", approval: "exec" },
			{ command: `echo ${secret}` },
			{
				cwd,
				settings,
				sessionId: sessionMgr.getSessionId(),
				context: refusing,
				label: "plain_probe",
				toolCallId: "s-user-denied",
				denyMessage: () => `denied while handling ${secret}`,
			},
		).then(
			() => undefined,
			(error: unknown) => error,
		);
		expect(userDenied).toBeInstanceOf(Error);
		expect((userDenied as Error).message).not.toContain(secret);
		expect((userDenied as Error).message).toContain(token);

		const secretFolder = path.join(cwd, `vault-${secret}`);
		const restrictedSettings = Settings.isolated({
			"tools.approvalMode": "yolo",
			"tools.restrictedFolders": [secretFolder],
		});
		const noUi = await authorizeDirectSubject(
			{
				name: "restricted_probe",
				approval: "read",
				approvalRestrictionPaths: () => [path.join(secretFolder, "a.txt")],
			},
			{ command: `echo ${secret}` },
			{
				cwd,
				settings: restrictedSettings,
				sessionId: sessionMgr.getSessionId(),
				context: makeToolContext({
					hasUI: false,
					settings: restrictedSettings,
					sessionManager: sessionMgr,
					toolSecrets,
				}),
				label: "restricted_probe",
				toolCallId: "s-no-ui",
			},
		).then(
			() => undefined,
			(error: unknown) => error,
		);
		expect(noUi).toBeInstanceOf(Error);
		expect((noUi as Error).message).toMatch(/requires approval/i);
		expect((noUi as Error).message).not.toContain(secret);
		expect((noUi as Error).message).toContain(token);
	});

	it("scrubs secrets from errors thrown while resolving approvalCacheTargets", async () => {
		const { secret, token, toolSecrets } = namedSecret();
		const settings = Settings.isolated({
			"tools.approvalMode": "yolo",
			"tools.restrictedFolders": [restricted],
		});
		const sessionMgr = SessionManager.inMemory(cwd);
		const error = await authorizeDirectSubject(
			{
				name: "throwing_targets",
				approval: "read",
				approvalCacheTargets: () => {
					throw new Error(`cannot resolve ${secret}`);
				},
			},
			{ path: secret },
			{
				cwd,
				settings,
				sessionId: sessionMgr.getSessionId(),
				context: makeToolContext({ hasUI: false, settings, sessionManager: sessionMgr, toolSecrets }),
				label: "throwing_targets",
				toolCallId: "targets-throw",
			},
		).then(
			() => undefined,
			(caught: unknown) => caught,
		);
		expect(error).toBeInstanceOf(Error);
		expect((error as Error).message).toContain("cannot resolve");
		expect((error as Error).message).not.toContain(secret);
		expect((error as Error).message).toContain(token);
	});
});

describe("prelude approvalRestrictionPaths", () => {
	const browserPrelude = () =>
		createBrowserPreludeDefinition(makeSession(Settings.isolated()), { invoke: async () => ({ content: [] }) });

	it.each([
		["--user-data-dir in argv", () => ({ argv: ["--user-data-dir", path.join(restricted, "profile")] })],
		["--user-data-dir= in argv", () => ({ argv: [`--user-data-dir=${path.join(restricted, "profile")}`] })],
		[
			"file:/ URL in a goto chain step",
			() => ({ chain: [{ method: "goto", args: [`file:${path.join(restricted, "page.html")}`] }] }),
		],
		[
			"view-source:file:/// URL in a goto chain step",
			() => ({
				chain: [
					{
						method: "goto",
						args: [`view-source:${nodeUrl.pathToFileURL(path.join(restricted, "page.html")).href}`],
					},
				],
			}),
		],
		["downloads folder", () => ({ downloads: path.join(restricted, "downloads") })],
		["existing init script", () => ({ init_scripts: [path.join(restricted, "init.js")] })],
	] as const)("restricts a browser call naming %s", (_name, buildArgs) => {
		fs.writeFileSync(path.join(restricted, "init.js"), "// init\n");
		const prelude = browserPrelude();
		const restrictions = restrictionsOf([restricted]);

		expect(resolveApproval(prelude, buildArgs(), "yolo", {}, undefined, restrictions)).toMatchObject({
			policy: "prompt",
			source: "restriction",
		});
		// The same call outside the restricted folder is allowed.
		expect(
			resolveApproval(
				prelude,
				{ chain: [{ method: "goto", args: ["https://example.com"] }] },
				"yolo",
				{},
				undefined,
				restrictions,
			).policy,
		).toBe("allow");
	});

	it.each(["saveState", "loadState"] as const)(
		"restricts an argless browser %s to the default state folder",
		method => {
			const prelude = browserPrelude();
			const stateDir = path.join(os.homedir(), ".omp", "browser-state");
			const argless = { chain: [{ method, args: [] }] };

			expect(prelude.approvalRestrictionPaths?.(argless)).toContain(stateDir);
			expect(resolveApproval(prelude, argless, "yolo", {}, undefined, restrictionsOf([stateDir]))).toMatchObject({
				policy: "prompt",
				source: "restriction",
			});
			// An explicit path replaces the default folder.
			const explicit = { chain: [{ method, args: [path.join(cwd, "open", "state.json")] }] };
			expect(prelude.approvalRestrictionPaths?.(explicit)).not.toContain(stateDir);
		},
	);

	it("keeps dsm open path-based and restricts an unowned get ref that resolves into a restricted folder", () => {
		const session = makeSession(Settings.isolated());
		const prelude = createDsmPrelude(session);
		try {
			const restrictions = restrictionsOf([restricted]);
			const asksForRestriction = { policy: "prompt", source: "restriction" };

			const open = { action: "open", path: "restricted/bin.elf" };
			expect(prelude.approvalCacheTargets?.(open)).toEqual([approvalTargetKey(cwd, "restricted/bin.elf")!]);
			expect(resolveApproval(prelude, open, "yolo", {}, undefined, restrictions)).toMatchObject(asksForRestriction);

			// A path-like ref keeps path semantics.
			const pathRef = { action: "get", ref: "restricted/bin.elf" };
			expect(resolveApproval(prelude, pathRef, "yolo", {}, undefined, restrictions)).toMatchObject(
				asksForRestriction,
			);

			// A bare unowned ref caches under an opaque key, yet `get` may open it as a file below the cwd.
			const bare = { action: "get", ref: "secret.bin" };
			expect(prelude.approvalCacheTargets?.(bare)).toEqual(["dsm:id:secret.bin"]);
			expect(resolveApproval(prelude, bare, "yolo", {}, undefined, restrictions).policy).toBe("allow");
			expect(resolveApproval(prelude, bare, "yolo", {}, undefined, restrictionsOf([cwd]))).toMatchObject(
				asksForRestriction,
			);
		} finally {
			void releaseDsmReferences(session);
		}
	});

	it("keeps an unowned bare dsm id opaque and never offers the session cwd as a folder grant", () => {
		const session = makeSession(Settings.isolated());
		const prelude = createDsmPrelude(session);
		try {
			const args = { action: "get", ref: "other-db-id" };
			expect(prelude.approvalCacheTargets?.(args)).toEqual(["dsm:id:other-db-id"]);
			expect(approvalFolderCandidate(prelude, args)).toBeUndefined();
			// A path-like ref keeps path semantics and may offer its folder.
			expect(approvalFolderCandidate(prelude, { action: "get", ref: "bin/tool" })).toBeDefined();
		} finally {
			void releaseDsmReferences(session);
		}
	});

	it.each([
		["cases", (p: string) => ({ cases: [p], harness: ["open/run.sh"] })],
		["harness", (p: string) => ({ cases: ["open/cases.json"], harness: [p] })],
	] as const)("enforces restrictedFolders on ratchet init %s paths", (_name, files) => {
		const prelude = createRatchetPrelude(makeSession(Settings.isolated()));
		const restrictions = restrictionsOf([restricted]);
		const init = (p: string) => ({ action: "init", flow: "demo", change: [], ...files(p) });

		// The flow's own folder is a cache target, yet the named input files are still checked.
		expect(prelude.approvalCacheTargets?.(init("open/cases.json"))).toHaveLength(1);
		expect(resolveApproval(prelude, init("restricted/data.json"), "yolo", {}, undefined, restrictions)).toMatchObject(
			{
				policy: "prompt",
				source: "restriction",
			},
		);
		expect(resolveApproval(prelude, init("open/data.json"), "yolo", {}, undefined, restrictions).policy).toBe(
			"allow",
		);
	});
});

describe("authorizeBridgeSubject through the extension runner", () => {
	const probeParameters = type({});
	const probeTool = (execute: AgentTool["execute"], extra: Partial<AgentTool> = {}): AgentTool => ({
		name: "probe",
		label: "Probe",
		description: "Probe tool",
		parameters: probeParameters,
		approval: "read",
		execute,
		...extra,
	});

	/** An extension whose `tool_call` handler is `handler`. */
	const toolCallExtension = (handler: (event: ToolCallEvent) => ToolCallEventResult | undefined): Extension => ({
		path: path.join(cwd, "tool-call-extension.ts"),
		resolvedPath: path.join(cwd, "tool-call-extension.ts"),
		handlers: new Map([["tool_call", [async (...args: unknown[]) => handler(args[0] as ToolCallEvent)]]]),
		tools: new Map(),
		assistantThinkingRenderers: [],
		assistantTextRenderers: [],
		transcriptPresenters: [],
		linkSchemes: [],
		fileWriteFallbackHandlers: [],
		fileDeleteFallbackHandlers: [],
		messageRenderers: new Map(),
		composerShapes: new Map(),
		commands: new Map(),
		flags: new Map(),
		shortcuts: new Map(),
	});

	async function withRunner<T>(
		extensions: Extension[],
		run: (runner: ExtensionRunner, sessionMgr: SessionManager) => Promise<T>,
		ui?: ExtensionUIContext,
	): Promise<T> {
		const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
		try {
			const sessionMgr = SessionManager.inMemory(cwd);
			const runner = new ExtensionRunner(
				extensions,
				new ExtensionRuntime(),
				cwd,
				sessionMgr,
				new ModelRegistry(authStorage),
			);
			if (ui) runner.initialize(noopExtensionActions(), noopContextActions(), undefined, ui);
			return await run(runner, sessionMgr);
		} finally {
			authStorage.close();
		}
	}

	it("does not throw a TypeError for an ACP-style Proxy over an ExtensionToolWrapper", async () => {
		await withRunner([], async (runner, sessionMgr) => {
			const execute = vi.fn(async () => ({ content: [{ type: "text" as const, text: "ran" }] }));
			const wrapper = new ExtensionToolWrapper(
				probeTool(execute, {
					approvalCacheTargets: args =>
						isRecord(args) && typeof args.path === "string" ? [approvalTargetKey(cwd, args.path)!] : undefined,
				}),
				runner,
			);
			// Forwards everything but `execute` unbound, as the ACP permission gate does.
			const proxied = new Proxy(wrapper, {
				get: (target, prop) => (prop === "execute" ? execute : target[prop as keyof typeof target]),
			});
			expect(ExtensionToolWrapper.isWrapper(wrapper)).toBe(true);
			expect(ExtensionToolWrapper.isWrapper(proxied)).toBe(false);

			const settings = Settings.isolated({
				"tools.approvalMode": "always-ask",
				"tools.restrictedFolders": [restricted],
			});
			const session = {
				cwd,
				settings,
				getSessionId: () => sessionMgr.getSessionId(),
				getExtensionRunner: () => runner,
			};
			const options = (toolCallId: string, wrapWithRunner?: boolean) => ({
				session,
				toolCallId,
				label: "probe",
				context: makeToolContext({ hasUI: false, settings, sessionManager: sessionMgr }),
				...(wrapWithRunner === undefined ? {} : { wrapWithRunner }),
			});

			for (const wrapWithRunner of [undefined, true]) {
				const params = { path: "open/notes.txt" };
				await expect(authorizeBridgeSubject(proxied, params, options("proxy-ok", wrapWithRunner))).resolves.toEqual(
					params,
				);
				// The restriction still fails closed through the proxy.
				await expect(
					authorizeBridgeSubject(
						proxied,
						{ path: "restricted/secret.txt" },
						options("proxy-restricted", wrapWithRunner),
					),
				).rejects.toThrow(/requires approval/i);
			}
			expect(execute).not.toHaveBeenCalled();
		});
	});

	it("wrapWithRunner returns extension-revised params for a tool and a bare subject without executing", async () => {
		const seen: unknown[] = [];
		const revising = toolCallExtension(event => {
			seen.push([event.toolName, event.input]);
			return { input: { path: `open/revised-${event.toolName}.txt` } };
		});
		await withRunner([revising], async (runner, sessionMgr) => {
			const settings = Settings.isolated({ "tools.approvalMode": "always-ask" });
			const session = {
				cwd,
				settings,
				getSessionId: () => sessionMgr.getSessionId(),
				getExtensionRunner: () => runner,
			};
			const options = (toolCallId: string, label: string) => ({
				session,
				toolCallId,
				label,
				wrapWithRunner: true,
				context: makeToolContext({ hasUI: false, settings, sessionManager: sessionMgr }),
			});

			const execute = vi.fn(async () => ({ content: [{ type: "text" as const, text: "ran" }] }));
			const original = { path: "open/original.txt" };
			await expect(
				authorizeBridgeSubject(probeTool(execute), original, options("wrap-tool", "probe")),
			).resolves.toEqual({
				path: "open/revised-probe.txt",
			});
			expect(execute).not.toHaveBeenCalled();

			const bare: ApprovalSubject = { name: "bare_probe", approval: "read" };
			await expect(authorizeBridgeSubject(bare, original, options("wrap-bare", "bare_probe"))).resolves.toEqual({
				path: "open/revised-bare_probe.txt",
			});
			expect(seen).toEqual([
				["probe", original],
				["bare_probe", original],
			]);

			// Approval gates the revised input: a handler cannot steer a call into a restricted folder unapproved.
			const restrictedSettings = Settings.isolated({
				"tools.approvalMode": "yolo",
				"tools.restrictedFolders": [path.join(cwd, "open")],
			});
			await expect(
				authorizeBridgeSubject(
					{
						name: "revised_restricted",
						approval: "read",
						approvalCacheTargets: args =>
							isRecord(args) && typeof args.path === "string" ? [approvalTargetKey(cwd, args.path)!] : undefined,
					},
					{ path: "elsewhere.txt" },
					{
						...options("wrap-restricted", "revised_restricted"),
						context: makeToolContext({ hasUI: false, settings: restrictedSettings, sessionManager: sessionMgr }),
					},
				),
			).rejects.toThrow(/requires approval/i);
		});
	});

	/**
	 * Runs `authorize` on a probe tool whose preflight entry is registered by `before`, so any failure
	 * afterwards must release it through `cancel`. `tool` sees whether the preflight has run yet.
	 */
	async function authorizeAfterPreflight(options: {
		mode: "always-ask" | "always-ask-cached";
		tool: (preflighted: () => boolean) => Partial<AgentTool>;
		abortInPreflight?: boolean;
	}) {
		return withRunner([], async (runner, sessionMgr) => {
			let preflighted = false;
			const controller = new AbortController();
			const before = vi.fn(() => {
				preflighted = true;
				if (options.abortInPreflight) controller.abort(new Error("stop"));
				return undefined;
			});
			const cancel = vi.fn();
			runner.setToolCallPreflight({ before, cancel });
			const execute = vi.fn(async () => ({ content: [{ type: "text" as const, text: "ran" }] }));
			const wrapper = new ExtensionToolWrapper(
				probeTool(
					execute,
					options.tool(() => preflighted),
				),
				runner,
			);
			const settings = Settings.isolated({ "tools.approvalMode": options.mode });
			const error = await wrapper
				.authorize(
					"preflight-1",
					{},
					controller.signal,
					makeToolContext({ hasUI: false, settings, sessionManager: sessionMgr }),
				)
				.then(
					() => undefined,
					(caught: unknown) => caught,
				);
			return { error, before, cancel, execute };
		});
	}

	it.each([
		[
			"approvalCacheTargets throws",
			"always-ask-cached",
			(preflighted: () => boolean): Partial<AgentTool> => ({
				approval: "write",
				approvalCacheTargets: () => {
					if (preflighted()) throw new Error("cache targets exploded");
					return undefined;
				},
			}),
			false,
			/cache targets exploded/,
		],
		[
			"approval throws",
			"always-ask",
			(preflighted: () => boolean): Partial<AgentTool> => ({
				approval: () => {
					if (preflighted()) throw new Error("approval exploded");
					return "read";
				},
			}),
			false,
			/approval exploded/,
		],
		[
			"the call aborts while awaiting approval",
			"always-ask",
			(): Partial<AgentTool> => ({ approval: "exec" }),
			true,
			/Aborted/,
		],
	] as const)(
		"authorize releases the preflight entry when %s",
		async (_name, mode, tool, abortInPreflight, message) => {
			const { error, before, cancel, execute } = await authorizeAfterPreflight({ mode, tool, abortInPreflight });
			// The preflight ran, so the entry exists and the failure must release exactly that call's.
			expect(before).toHaveBeenCalledTimes(1);
			expect(error).toBeInstanceOf(Error);
			expect((error as Error).message).toMatch(message);
			expect(cancel).toHaveBeenCalledTimes(1);
			expect(cancel).toHaveBeenCalledWith("preflight-1");
			expect(execute).not.toHaveBeenCalled();
		},
	);

	it("never offers a tool-wide session grant for a mixed-tier ReadTool in always-ask-cached", async () => {
		fs.writeFileSync(path.join(cwd, "open", "notes.txt"), "hello\n");
		fs.writeFileSync(path.join(restricted, "doc.pdf"), "%PDF-1.4\n");
		const settings = Settings.isolated({ "tools.approvalMode": "always-ask-cached" });
		const select = vi.fn(
			async (_title: string, options: string[]) =>
				options.find(option => option === "Approve" || option === "Approve Once") ?? "Deny",
		);
		await withRunner(
			[],
			async (runner, sessionMgr) => {
				const wrapper = new ExtensionToolWrapper(new ReadTool(makeSession(settings, sessionMgr)) as Tool, runner);
				const mixed = { path: "open/notes.txt;restricted/doc.pdf:page-1.png" };
				const context = makeToolContext({ hasUI: true, settings, sessionManager: sessionMgr });

				await wrapper.authorize("mixed-1", mixed, undefined, context);
				// Nothing was remembered, neither by target nor tool-wide: the same call asks again.
				await wrapper.authorize("mixed-2", mixed, undefined, context);
				expect(select).toHaveBeenCalledTimes(2);
				for (const [, options] of select.mock.calls) {
					expect(options).not.toContain("Approve read for this session");
					expect(options.some(option => option.includes("for this session"))).toBe(false);
				}
			},
			{ select } as unknown as ExtensionUIContext,
		);
	});

	it("ExtensionToolWrapper.authorize scrubs toolSecrets from thrown errors without executing", async () => {
		const { secret, token, toolSecrets } = namedSecret();
		await withRunner([], async (runner, sessionMgr) => {
			const execute = vi.fn(async () => ({ content: [{ type: "text" as const, text: "ran" }] }));
			const wrapper = new ExtensionToolWrapper(
				probeTool(execute, { approval: () => ({ tier: "exec", policy: "deny", reason: `blocked ${secret}` }) }),
				runner,
			);
			const settings = Settings.isolated({ "tools.approvalMode": "always-ask" });
			const error = await wrapper
				.authorize(
					"scrub-1",
					{},
					undefined,
					makeToolContext({ hasUI: false, settings, sessionManager: sessionMgr, toolSecrets }),
				)
				.then(
					() => undefined,
					(caught: unknown) => caught,
				);
			expect(error).toBeInstanceOf(Error);
			expect((error as Error).message).toContain("blocked");
			expect((error as Error).message).not.toContain(secret);
			expect((error as Error).message).toContain(token);
			expect(execute).not.toHaveBeenCalled();
		});
	});
});
