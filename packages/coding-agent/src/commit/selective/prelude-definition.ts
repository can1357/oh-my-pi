import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import type { VcsHookExit, VcsHookRun } from "@oh-my-pi/pi-natives";
import { sessionShellEnv } from "../../exec/bash-executor";
import { ToolError } from "../../tools/tool-errors";
import type { EvalPreludeContext, HostEvalPreludeDefinition } from "../../eval/preludes";
import { execContained } from "../../exec/exec";
import commitDocumentation from "../../prompts/tools/commit.md" with { type: "text" };
import commitGuidance from "../../prompts/tools/commit-guidance.md" with { type: "text" };
import { AgentRegistry, MAIN_AGENT_ID } from "../../registry/agent-registry";
import type { ToolSession } from "../../tools";
import { resolveOutputMaxColumns } from "../../tools/output-meta";
import { resolveToCwd } from "../../tools/path-utils";
import { owningSessionId } from "../../tools/session-id";
import { cfgCommitEnabled } from "../../tools/settings";
import { sessionSandboxWritableRoots } from "../../internal-urls/context";
import { isWithin } from "../../sandbox/platform";
import { renderSandboxDenialNotice } from "../../sandbox/denial-notice";
import { containedProcessEnv } from "../../sandbox/env";
import { SandboxRuntime } from "../../sandbox/runtime";
import type { SandboxResultMeta } from "../../sandbox/types";
import { type CommitOutcome, commitSelection } from "./apply";
import { createDraft, type Draft, type ScopeSpec } from "./draft";
import { ChangeJournal } from "./journal";
import commitJavascript from "./prelude.js" with { type: "text" };
import commitPython from "./prelude.py" with { type: "text" };
import { formatPatchPreview } from "./preview";

/** Drafts kept per session; older ones expire. */
const MAX_DRAFTS = 8;
/** File text, in characters, a session's kept drafts may hold together; past it older ones expire, never the newest. */
const MAX_DRAFT_CHARS = 32 * 1024 * 1024;

const paramsSchema = type({
	action: "'draft'",
	"agents?": "string | string[]",
	"repo?": "string > 0",
	/** The eval process's directory. Overlapping cells share it, so a `chdir` there may be another cell's. */
	"processCwd?": "string > 0",
	"+": "reject",
})
	.or({ action: "'show'", draft: "string > 0", "path?": "string > 0", "+": "reject" })
	.or({
		action: "'take' | 'drop'",
		draft: "string > 0",
		"path?": "string > 0",
		"units?": "string[]",
		"grep?": "string > 0",
		"+": "reject",
	})
	.or({ action: "'only'", draft: "string > 0", globs: "string[]", "+": "reject" })
	.or({ action: "'diff'", draft: "string > 0", "+": "reject" })
	.or({
		action: "'commit'",
		draft: "string > 0",
		subject: "string > 0",
		"body?": "string | string[]",
		"fixes?": "(number | string)[]",
		"amend?": "boolean",
		"noVerify?": "boolean",
		"allowEmpty?": "boolean",
		"+": "reject",
	});

type CommitParams = typeof paramsSchema.infer;

/** Inputs shared by the eval prelude and `/commit` to draft for one session's agent. */
export interface DraftContext {
	cwd: string;
	/** Session artifacts directory holding the change journal; `null` when the session keeps none. */
	artifactsDir: string | null;
	/** Agent drafting (root of the default scope). */
	agent: string;
	signal?: AbortSignal;
}

/** Draft the repository's changes for `context.agent` (see {@link createDraft}). */
export function draftFor(context: DraftContext, scope?: ScopeSpec): Promise<Draft> {
	const registry = AgentRegistry.global();
	return createDraft({
		cwd: context.cwd,
		journal: context.artifactsDir ? ChangeJournal.at(context.artifactsDir) : null,
		caller: context.agent,
		agents: scope,
		isRunning: id => {
			const ref = registry.get(id);
			return ref !== undefined && registry.isRunning(ref);
		},
		signal: context.signal,
	});
}

/** Status-tree line for a completed call: `commit.draft()`, `commit.take(CHANGELOG.md)`. */
function describeCall(parameters: unknown): string | undefined {
	const parsed = paramsSchema(parameters);
	if (parsed instanceof type.errors) return undefined;
	switch (parsed.action) {
		case "draft":
			return `commit.draft(${[parsed.agents, parsed.repo && `repo=${parsed.repo}`].flat().filter(Boolean).join(", ")})`;
		case "take":
		case "drop":
			return `commit.${parsed.action}(${[parsed.path, ...(parsed.units ?? []), parsed.grep && `/${parsed.grep}/`].filter(Boolean).join(" ")})`;
		case "only":
			return `commit.only(${parsed.globs.join(", ")})`;
		case "commit":
			return `commit.commit(${JSON.stringify(parsed.subject)})`;
		default:
			return `commit.${parsed.action}()`;
	}
}

/** Real path of the root of the git repository holding `dir`; `undefined` outside one. */
async function repositoryRoot(dir: string): Promise<string | undefined> {
	const root = vcs.git(dir)?.info().repoRoot;
	return root === undefined ? undefined : await fs.realpath(root);
}

/** Whether `dir` is inside `workspace`, by its name and by where its symlinks lead; a missing `dir` counts by name. */
async function withinWorkspace(dir: string, workspace: string): Promise<boolean> {
	if (!isWithin(path.resolve(dir), workspace, process.platform)) return false;
	const real = await fs.realpath(dir).catch(() => undefined);
	return real === undefined || isWithin(real, workspace, process.platform);
}

/**
 * Commit hooks started through `sandbox`, under the policy of contained eval cells, and the
 * sandbox annotation of the last hook whose failure failed the commit.
 */
function containedHooks(
	sandbox: SandboxRuntime,
	extraWrite: readonly string[],
	signal?: AbortSignal,
): { run: (hook: VcsHookRun) => Promise<VcsHookExit>; failure: () => SandboxResultMeta | undefined } {
	let failure: SandboxResultMeta | undefined;
	const run = async (hook: VcsHookRun): Promise<VcsHookExit> => {
		const startedAt = Date.now();
		// As under `git commit`, the hook's stdout goes to its stderr, keeping the output in order.
		// Windows has no `sh` outside git's own; there git runs every hook (`git hook run`).
		const argv = process.platform === "win32" ? hook.argv : ["/bin/sh", "-c", 'exec "$@" 1>&2', "sh", ...hook.argv];
		const result = await execContained(sandbox, argv, {
			cwd: hook.cwd,
			env: containedProcessEnv(sandbox, Bun.env, hook.env),
			extraWrite,
			signal,
		});
		const output = result.stdout + result.stderr;
		// Git ignores a failed `post-commit`: the commit landed, so a later error is not the hook's.
		if (result.code !== 0 && hook.name !== "post-commit") {
			failure = sandbox.resultMeta({ blockedSince: startedAt, output, exitCode: result.code });
		}
		return { exitCode: result.code, output };
	};
	return { run, failure: () => failure };
}

/**
 * Create the `commit` eval prelude: draft the session agent tree's changes from its change
 * journal, adjust the selection, and commit it without touching other agents' work.
 */
export function createCommitPrelude(session: ToolSession): HostEvalPreludeDefinition {
	const drafts = new Map<string, { draft: Draft; scope: ScopeSpec }>();
	const remember = (draft: Draft, scope: ScopeSpec) => {
		drafts.set(draft.id, { draft, scope });
		let chars = 0;
		for (const entry of drafts.values()) chars += entry.draft.textChars;
		// Oldest first, up to the draft just made: it stays even when it alone is over the budget.
		for (const [id, entry] of drafts) {
			if (id === draft.id || (drafts.size <= MAX_DRAFTS && chars <= MAX_DRAFT_CHARS)) break;
			drafts.delete(id);
			chars -= entry.draft.textChars;
		}
	};
	/** Draft context in `cwd`: the session cwd unless a call targets another repository. */
	const context = (signal?: AbortSignal, cwd = session.cwd): DraftContext => ({
		cwd,
		artifactsDir: session.getArtifactsDir?.() ?? null,
		agent: session.getAgentId?.() ?? MAIN_AGENT_ID,
		signal,
	});
	const lookup = (id: string) => {
		const entry = drafts.get(id);
		if (!entry) throw new ToolError(`Draft ${id} expired or was committed; call commit.draft() again.`);
		return entry;
	};

	const describe = (draft: Draft) => ({ id: draft.id, head: draft.head, scope: [...draft.scope] });
	const invoke = async (params: CommitParams, { signal, toolCallId, syncFileChanges }: EvalPreludeContext) => {
		// What the calling cell wrote so far is the agent's work too: journal it before the draft reads the journal.
		if (params.action === "draft" || params.action === "commit") await syncFileChanges?.();
		if (params.action === "draft") {
			const { repo, processCwd } = params;
			const cwd = repo === undefined ? session.cwd : resolveToCwd(repo, session.cwd);
			// The process reports real paths; a session directory reached through a symlink has not moved.
			if (processCwd !== undefined && processCwd !== (await fs.realpath(session.cwd).catch(() => session.cwd))) {
				const processTarget = repo === undefined ? processCwd : resolveToCwd(repo, processCwd);
				// A contained cell reports its own directory: the host probes it only inside the workspace,
				// so the kernel cannot use the refusal to find repositories in places it cannot read.
				const sandbox = await SandboxRuntime.forScope(session.cwd, "eval");
				if (sandbox === undefined || (await withinWorkspace(processTarget, sandbox.workspace))) {
					// A `repo` that exists only from the session directory can mean only that one: git discovery would walk up
					// from the missing path to a repository `repo` never named.
					const onlySession = !(await fs.exists(processTarget)) && (await fs.exists(cwd));
					const [root, processRoot] = await Promise.all([
						repositoryRoot(cwd),
						onlySession ? undefined : repositoryRoot(processTarget),
					]);
					if (processRoot !== undefined && processRoot !== root) {
						throw new ToolError(
							`${repo === undefined ? "No repo given" : `repo ${JSON.stringify(repo)} depends on the current directory`}, and the session directory and eval's current directory lead to different places: ` +
								`${root ?? `${cwd} (not inside a git repository)`} from ${session.cwd}, ${processRoot} from ${processCwd}. ` +
								"Pass the one you mean to commit.draft as an absolute `repo` path.",
						);
					}
				}
			}
			const draft = await draftFor(context(signal, cwd), params.agents);
			remember(draft, params.agents);
			return { text: draft.summary(), details: describe(draft) };
		}
		const { draft, scope } = lookup(params.draft);
		switch (params.action) {
			case "show":
				return { text: draft.show(params.path), details: undefined };
			case "diff": {
				const patch = draft.diff();
				// Printed for reading; the caller still gets the patch itself.
				const view = formatPatchPreview(patch, resolveOutputMaxColumns(session.settings));
				return { text: view, details: view === patch ? undefined : { patch } };
			}
			case "only":
			case "take":
			case "drop": {
				let message: string;
				if (params.action === "only") {
					message = draft.only(params.globs);
				} else {
					const target = { path: params.path, units: params.units, grep: params.grep };
					message = params.action === "take" ? draft.take(target) : draft.drop(target);
				}
				const summary = draft.summary();
				return { text: `${message}\n${summary}`, details: { summary } };
			}
			case "commit": {
				// Contained cells run their hooks contained too: a hook is workspace code.
				const sandbox = await SandboxRuntime.forScope(session.cwd, "eval");
				const hooks = sandbox ? containedHooks(sandbox, sessionSandboxWritableRoots(session), signal) : undefined;
				let outcome: CommitOutcome;
				try {
					outcome = await commitSelection(
						draft,
						{
							subject: params.subject,
							body: params.body,
							fixes: params.fixes,
							amend: params.amend,
							noVerify: params.noVerify,
							allowEmpty: params.allowEmpty,
						},
						{
							hookSession: {
								...sessionShellEnv({ id: owningSessionId(session), file: session.getSessionFile() }),
								PI_TOOL_CALL_ID: toolCallId,
							},
							signal,
							hookRunner: hooks?.run,
						},
					);
				} catch (error) {
					const notice = renderSandboxDenialNotice(hooks?.failure(), session, true);
					if (!notice) throw error;
					throw new ToolError(`${error instanceof Error ? error.message : String(error)}\n\n${notice}`);
				}
				drafts.delete(draft.id);
				const remaining = await draftFor(context(signal, draft.root), scope);
				remember(remaining, scope);
				const lines = [`[${draft.branch ?? "HEAD"} ${outcome.sha.slice(0, 10)}] ${outcome.subject}`];
				if (outcome.amended) {
					lines.push(
						`amended ${outcome.amended.slice(0, 10)} (parent ${outcome.parent?.slice(0, 10) ?? "none, root commit"})${outcome.messageOnly ? "; message only, no changes added" : ""}`,
					);
				}
				lines.push(`${outcome.paths.length} path(s): ${outcome.paths.join(", ")}`);
				const placedOn = outcome.amended ?? outcome.parent;
				if (placedOn && placedOn !== draft.head) {
					lines.push(`HEAD had moved to ${placedOn.slice(0, 10)}; the selection applied cleanly on top.`);
				}
				const summary = remaining.summary();
				lines.push(...outcome.indexNotes, "", "Remaining:", summary);
				const receipt = { ...outcome, remaining: describe(remaining) };
				return { text: lines.join("\n"), details: { summary, receipt } };
			}
		}
	};

	return {
		name: "commit",
		documentation: commitDocumentation,
		guidance: commitGuidance,
		javascript: commitJavascript,
		python: commitPython,
		exports: ["commit"],
		enabled: () => cfgCommitEnabled.get(session.settings) === true,
		approval: parameters => {
			const parsed = paramsSchema(parameters);
			return parsed instanceof type.errors || parsed.action === "commit" ? "exec" : "read";
		},
		invoke: async (parameters, invocation) => {
			const parsed = paramsSchema(parameters);
			if (parsed instanceof type.errors) throw new ToolError(`commit received invalid arguments: ${parsed.summary}`);
			try {
				const { text, details } = await invoke(parsed, invocation);
				return { content: [{ type: "text", text }], details };
			} catch (error) {
				if (error instanceof ToolError) throw error;
				throw new ToolError(error instanceof Error ? error.message : String(error));
			}
		},
		status: describeCall,
	};
}
