import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { prompt } from "@oh-my-pi/pi-utils";
import { holdLine, mutexListing } from "../coord/format";
import { claimPosition, CoordUnavailableError, coordLink } from "../coord/link";
import { type CoordMutex, isMutexName } from "../coord/protocol";
import { cfgMutexEnabled } from "../coord/settings";
import mutexGrantedTemplate from "../prompts/system/mutex-granted.md" with { type: "text" };
import mutexQueuedTemplate from "../prompts/system/mutex-queued.md" with { type: "text" };
import mutexDescription from "../prompts/tools/mutex.md" with { type: "text" };
import { MAIN_AGENT_ID } from "../registry/agent-hub-types";
import type { ToolSession } from ".";
import type { OutputMeta } from "./output-meta-format";
import { ToolError } from "./tool-errors";
import { toolResult } from "./tool-result";

const mutexSchema = type({
	op: type("'acquire' | 'release' | 'list'").describe("operation"),
	"name?": type("string").describe("mutex name (acquire, release), e.g. `build-host`"),
	"reason?": type("string").describe("acquire: what you will do while holding it"),
});

export interface MutexToolDetails {
	op: "acquire" | "release" | "list";
	name?: string;
	/** After `acquire`: 0 holds the mutex, n waits behind n claims. */
	position?: number;
	/** The job that reports the grant of a queued `acquire`. */
	jobId?: string;
	meta?: OutputMeta;
}

export class MutexTool implements AgentTool<typeof mutexSchema, MutexToolDetails> {
	readonly name = "mutex";
	readonly approval = "read" as const;
	readonly label = "Mutex";
	readonly summary = "Take, release or list named locks on resources shared with other sessions and agents";
	readonly description = prompt.render(mutexDescription);
	readonly parameters = mutexSchema;
	readonly strict = true;
	readonly loadMode = "discoverable";
	readonly intent = (args: Partial<typeof mutexSchema.infer>) =>
		args.op === "list" || !args.name
			? "listing mutexes"
			: `${args.op === "release" ? "releasing" : "acquiring"} mutex ${args.name}`;
	readonly #session: ToolSession;

	constructor(session: ToolSession) {
		this.#session = session;
	}

	static createIf(session: ToolSession): MutexTool | null {
		return cfgMutexEnabled.get(session.settings) ? new MutexTool(session) : null;
	}

	async execute(_toolCallId: string, params: typeof mutexSchema.infer): Promise<AgentToolResult<MutexToolDetails>> {
		const link = coordLink();
		const agent = this.#session.getAgentId?.() ?? MAIN_AGENT_ID;
		const self = { pid: link.pid, agent };
		try {
			if (params.op === "list") {
				return toolResult<MutexToolDetails>({ op: "list" })
					.text(mutexListing(await link.ready(), self))
					.done();
			}
			const name = params.name?.trim() ?? "";
			if (!isMutexName(name)) {
				throw new ToolError(
					"A mutex name is required: letters, digits and `. _ : / -`, starting with a letter or digit, at most 64 characters.",
				);
			}
			if (params.op === "release") {
				const released = await link.release(name, agent);
				const next = link.mutex(name)?.holder;
				const text = released
					? `Released \`${name}\`.${next ? ` It went to ${holdLine(link.state, next, self)}.` : ""}`
					: `You had no claim on \`${name}\`.`;
				return toolResult<MutexToolDetails>({ op: "release", name }).text(text).done();
			}
			const mutex = await link.acquire(name, agent, params.reason);
			const position = claimPosition(mutex, link.pid, agent);
			if (position === 0) {
				return toolResult<MutexToolDetails>({ op: "acquire", name, position })
					.text(prompt.render(mutexGrantedTemplate, { name }).trim())
					.done();
			}
			return this.#queued(name, agent, mutex, position);
		} catch (error) {
			if (error instanceof CoordUnavailableError) throw new ToolError(error.message);
			throw error;
		}
	}

	/** The mutex is held: wait in line as a background job, or in the call when the session runs none. */
	async #queued(
		name: string,
		agent: string,
		mutex: CoordMutex,
		position: number,
	): Promise<AgentToolResult<MutexToolDetails>> {
		const link = coordLink();
		const self = { pid: link.pid, agent };
		const granted = prompt.render(mutexGrantedTemplate, { name, waited: true }).trim();
		const manager = this.#session.asyncJobManager;
		if (!manager) {
			await link.granted(name, agent);
			return toolResult<MutexToolDetails>({ op: "acquire", name, position: 0 }).text(granted).done();
		}
		let jobId: string | undefined;
		let queued: string;
		try {
			jobId = manager.register(
				"coord",
				`mutex ${name}`,
				async ({ signal }) => {
					try {
						await link.granted(name, agent, signal);
					} catch (error) {
						// Cancelled: nobody takes the grant, so leave the line.
						if (signal.aborted) await link.release(name, agent).catch(() => {});
						throw error;
					}
					return granted;
				},
				{ ownerId: agent, intent: `waiting for mutex ${name}` },
			);
			queued = prompt
				.render(mutexQueuedTemplate, {
					name,
					jobId,
					holder: holdLine(link.state, mutex.holder, self),
					ahead: position - 1,
				})
				.trim();
		} catch (error) {
			if (jobId !== undefined) manager.cancel(jobId);
			await link.release(name, agent).catch(() => {});
			throw error;
		}
		return toolResult<MutexToolDetails>({ op: "acquire", name, position, jobId }).text(queued).done();
	}
}
