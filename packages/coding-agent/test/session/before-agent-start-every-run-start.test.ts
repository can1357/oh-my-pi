/**
 * Every run applies the extensions' `before_agent_start` system prompt from its first request, whatever starts it: a
 * prompt, an agent-attributed custom message that triggers a turn, an IRC wake, a background job's result or a batch
 * of agent messages, in a restarted process too. A run that sent the base prompt without an extension's block would
 * make the provider write the whole prompt to its cache again, and so would the next run that sends the block.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import {
	answer,
	continuesCachedPrompt,
	copiesIn,
	firstPromptDifference,
	gatewayModelsYml,
	gatewaySessionOptions,
	type MessagesRequest,
	mockGatewayFetch,
} from "../helpers/anthropic-gateway";

/** The guidelines block the extension below appends. */
const GUIDE = "Look a symbol up in the code graph before you read the files that may define it.";

/** Appends {@link GUIDE} to the system prompt it is given, as a code-graph extension adds its guidelines. */
const appendsGuide: ExtensionFactory = pi => {
	pi.on("before_agent_start", event => ({ systemPrompt: [...event.systemPrompt, GUIDE] }));
};

/** `later` reads all of `earlier`'s prompt from the cache; a failure names the first byte at which it stops. */
function expectContinues(earlier: MessagesRequest | undefined, later: MessagesRequest | undefined): void {
	if (!earlier || !later) throw new Error("Expected both requests");
	expect({
		continues: continuesCachedPrompt(earlier, later),
		difference: firstPromptDifference(earlier, later),
	}).toEqual({ continues: true, difference: undefined });
}

/** Sends a peer's card as an aside that asks for a turn, and waits for that turn. */
async function sendCard(session: AgentSession, text: string): Promise<void> {
	await session.sendCustomMessage(
		{ customType: "peer-card", content: text, display: true },
		{ deliverAs: "aside", triggerTurn: true },
	);
	await session.waitForIdle();
}

/** Runs a background job of the session's to its end, and the run its result starts. */
async function runJob(session: AgentSession, result: string): Promise<void> {
	const manager = session.asyncJobManager;
	const ownerId = session.getAgentId() ?? MAIN_AGENT_ID;
	if (!manager) throw new Error("Expected the session's job manager");
	manager.register("bash", "build", async () => result, { id: "job-1", ownerId });
	await manager.waitForOwnerJobs(ownerId);
	await manager.drainDeliveries({ filter: { ownerId } });
	await session.waitForRunEnd();
}

describe("an extension's before_agent_start system prompt at every kind of run start", () => {
	const cleanups: (() => void)[] = [];
	afterEach(() => {
		for (const cleanup of cleanups.splice(0)) cleanup();
	});

	/**
	 * One process on the session file (a new session without one), with {@link appendsGuide} loaded. `nextRequest`
	 * resolves once the gateway answered one more request than it had when it was called.
	 */
	async function runProcess(
		dir: TempDir,
		sessionFile: string | undefined,
		steps: (session: AgentSession, nextRequest: () => Promise<void>) => Promise<void>,
	): Promise<{ requests: MessagesRequest[]; sessionFile: string }> {
		const waiting: (() => void)[] = [];
		const { requests, restore } = mockGatewayFetch(turn => {
			for (const resolve of waiting.splice(0)) resolve();
			return answer(turn);
		});
		cleanups.push(restore);
		const nextRequest = () => {
			const arrived = Promise.withResolvers<void>();
			waiting.push(arrived.resolve);
			return arrived.promise;
		};
		const authStorage = createInMemoryAuthStorage();
		const modelRegistry = new ModelRegistry(authStorage, dir.join("models.yml"));
		const model = modelRegistry.find("anthropic", "claude-opus-5-5");
		if (!model) throw new Error("Expected the gateway's claude-opus-5-5");
		const sessionManager = sessionFile
			? await SessionManager.open(sessionFile)
			: SessionManager.create(dir.path(), dir.join("sessions"));
		const { session } = await createAgentSession({
			...gatewaySessionOptions(dir),
			sessionManager,
			authStorage,
			modelRegistry,
			settings: Settings.isolated(),
			model,
			toolNames: ["read", "bash"],
			contextFiles: [{ path: dir.join("AGENTS.md"), content: "Build with make." }],
			skills: [],
			extensions: [appendsGuide],
		});
		try {
			await steps(session, nextRequest);
			const file = sessionManager.getSessionFile();
			if (!file) throw new Error("Expected a persisted session");
			return { requests, sessionFile: file };
		} finally {
			await session.dispose();
			authStorage.close();
		}
	}

	it("a run an agent-attributed aside starts and the prompt-started run after it keep the request prefix", async () => {
		using dir = TempDir.createSync("@pi-run-start-card-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const { requests } = await runProcess(dir, undefined, async session => {
			await sendCard(session, "A card from a peer.");
			await session.prompt("task");
		});

		const [card, prompted] = requests;
		expectContinues(card, prompted);
		expect(copiesIn(card?.system, GUIDE)).toBe(1);
	}, 60_000);

	it("a base rebuild after a prompt-started run does not drop the hook's block from the next aside-started run", async () => {
		using dir = TempDir.createSync("@pi-run-start-rebuild-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const { requests } = await runProcess(dir, undefined, async session => {
			await session.prompt("task");
			await session.refreshBaseSystemPrompt();
			await sendCard(session, "A card from a peer.");
		});

		const [prompted, card] = requests;
		expectContinues(prompted, card);
	}, 60_000);

	it("a batch of agent messages that starts a run after a base rebuild carries the hook's block", async () => {
		using dir = TempDir.createSync("@pi-run-start-batch-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const { requests } = await runProcess(dir, undefined, async (session, nextRequest) => {
			await session.prompt("task");
			await session.refreshBaseSystemPrompt();
			const continued = nextRequest();
			await session.followUp("Carry on with the task.", undefined, { synthetic: true });
			await continued;
			await session.waitForIdle();
		});

		const [prompted, continuation] = requests;
		expectContinues(prompted, continuation);
	}, 60_000);

	it("a job result's run, the first of its process, and an IRC wake after a base rebuild carry the hook's block", async () => {
		using dir = TempDir.createSync("@pi-run-start-wake-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const { requests } = await runProcess(dir, undefined, async (session, nextRequest) => {
			await runJob(session, "build passed");
			// The rebuilt base leaves the job run's override behind, so only the wake's own preparation adds the block.
			await session.refreshBaseSystemPrompt();
			const woken = nextRequest();
			await session.deliverIrcMessage({
				id: "irc-1",
				from: "Peer",
				to: session.getAgentId() ?? MAIN_AGENT_ID,
				body: "ping",
				ts: Date.now(),
			});
			await woken;
			await session.waitForIdle();
			await session.prompt("task");
		});

		const [jobResult, wake, prompted] = requests;
		expectContinues(jobResult, wake);
		expectContinues(wake, prompted);
		expect(copiesIn(jobResult?.system, GUIDE)).toBe(1);
	}, 60_000);

	it("a restarted process's first aside-started request continues the last request before the restart", async () => {
		using dir = TempDir.createSync("@pi-run-start-restart-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const live = await runProcess(dir, undefined, async session => {
			await session.prompt("task");
		});
		// Nothing the prompt is built from changed while no process ran, so the restarted process restores it.
		const resumed = await runProcess(dir, live.sessionFile, async session => {
			await sendCard(session, "A card from a peer.");
		});

		expectContinues(live.requests.at(-1), resumed.requests[0]);
	}, 60_000);
});
