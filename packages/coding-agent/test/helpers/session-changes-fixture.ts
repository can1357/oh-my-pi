import * as path from "node:path";
import { ChangeJournal } from "@oh-my-pi/pi-coding-agent/commit/selective/journal";
import { openSessionChanges } from "@oh-my-pi/pi-coding-agent/session/session-changes/types";
import type { ChangeGroup, SessionChanges } from "@oh-my-pi/pi-coding-agent/session/session-changes/types";
import { git, initRepo } from "./tcodingagen38";

const signal = new AbortController().signal;

/** Writes the transcripts and the change journal of an invented session. */
export class SessionFixture {
	readonly file: string;
	readonly #cwd: string;
	readonly #lines = new Map<string, string[]>();
	#calls = 0;

	constructor(dir: string, cwd: string) {
		this.file = path.join(dir, "2026-01-02T00-00-00-000Z_invented.jsonl");
		this.#cwd = cwd;
		this.agent("Main", cwd);
	}

	/** Start the transcript of `agent`, which ran in `cwd`. */
	agent(agent: string, cwd = this.#cwd): void {
		this.#lines.set(agent, [
			JSON.stringify({ type: "session", id: agent, timestamp: new Date(1_000_000).toISOString(), cwd }),
		]);
	}

	/** One tool call of `agent` and its result, running from `start` to `end` (epoch ms). */
	call(
		agent: string,
		name: string,
		args: Record<string, unknown>,
		{ start = 1_000_000, end = start, details = {}, isError = false }: CallResult = {},
	): void {
		const id = `call-${this.#calls++}`;
		const push = (at: number, message: object) =>
			this.#lines.get(agent)!.push(
				JSON.stringify({
					type: "message",
					id: `${id}-${at}`,
					parentId: null,
					timestamp: new Date(at).toISOString(),
					message: { ...message, timestamp: at },
				}),
			);
		push(start, { role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }] });
		push(end, { role: "toolResult", toolCallId: id, toolName: name, content: [], details, isError });
	}

	/** A bash call whose recorded trace holds `runs`: each program with what it printed itself. */
	shell(agent: string, command: string, runs: [argv: string[], printed: string][]): void {
		const history = runs.flatMap(([argv, text], seq) => {
			const ran = { t_ns: seq, seq, command: { run: 1, vpid: 1, seq } };
			return [
				{ ...ran, kind: "CmdExpanded", argv },
				{ ...ran, kind: "Output", text },
			];
		});
		const trace = { v: 1, seq: 1, t_ns: 1, script: command, units: [], history };
		this.call(agent, "bash", { command }, { ...aroundNow(), details: { trace } });
	}

	/** Journal one write as the tools do. */
	write(agent: string, file: string, before: string | null, after: string | null, tool = "edit"): void {
		const input = { tool, path: file, before, after };
		ChangeJournal.at(this.file.slice(0, -6)).recordChange(
			agent === "Main" ? { agent, ...input } : { agent, parent: "Main", ...input },
		);
	}

	async open(): Promise<SessionChanges> {
		await ChangeJournal.at(this.file.slice(0, -6)).flush();
		for (const [agent, lines] of this.#lines) {
			const file = agent === "Main" ? this.file : path.join(this.file.slice(0, -6), `${agent}.jsonl`);
			await Bun.write(file, `${lines.join("\n")}\n`);
		}
		return openSessionChanges(this.file);
	}
}

interface CallResult {
	start?: number;
	end?: number;
	details?: object;
	isError?: boolean;
}

/** The last state of each group. */
export async function collectGroups(changes: SessionChanges): Promise<ChangeGroup[]> {
	const groups = new Map<string, ChangeGroup>();
	for await (const group of changes.groups(signal)) groups.set(group.id, group);
	return [...groups.values()];
}

/** A repository with `files` committed on `main`, which `origin/main` also names. */
export async function repoWith(root: string, files: Record<string, string>): Promise<string> {
	for (const [name, text] of Object.entries(files)) await Bun.write(path.join(root, name), text);
	await initRepo(root);
	await git(root, ["add", "-A"]);
	await git(root, ["commit", "-qm", "start"]);
	await git(root, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
	await git(root, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
	return root;
}

/** A call that was running while the test made its commits. */
export const aroundNow = () => ({ start: Date.now() - 60_000, end: Date.now() + 60_000 });
