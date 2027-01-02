import { afterEach, describe, expect, it, vi } from "bun:test";
import { IDLE_COMPACTION_MARKER_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/compaction/labels";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as spotlightAccess from "@oh-my-pi/pi-coding-agent/spotlight/access";
import { appendTrimmableTurn, useSessionHarness } from "../helpers/agent-session-8";

describe("automatic Spotlight compaction without a ranking", () => {
	const harness = useSessionHarness();
	afterEach(() => harness.modelRegistry.authStorage.keys.removeRuntime("stencil"));

	/** A session whose only bulk is two old tool results of about 5k tokens each, ranked by a local server that answers with `respond`. */
	const start = (
		respond: () => Response | Promise<Response>,
		settings: Record<string, unknown>,
		timestamp?: number,
	) => {
		const server = Bun.serve({ port: 0, fetch: respond });
		const sessionManager = SessionManager.inMemory(harness.cwd);
		appendTrimmableTurn(sessionManager, timestamp);
		appendTrimmableTurn(sessionManager, timestamp, "newer");
		const { session, mock } = harness.create({
			sessionManager,
			mock: { responses: [{ content: ["done"] }] },
			settings: {
				"compaction.enabled": true,
				"compaction.autoContinue": false,
				"compaction.spotlightTargetTokens": 500,
				"spotlight.experiment.enabled": true,
				"spotlight.url": `${server.url}v1/spotlight`,
				...settings,
			},
		});
		session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
		// Access is known, so the first request is the ranking and not an access probe.
		vi.spyOn(spotlightAccess, "spotlightSessionAccess").mockReturnValue("granted");
		// A key per server, so a refusal or pause never reaches another test.
		harness.modelRegistry.authStorage.keys.setRuntime("stencil", `fallback-${server.port}`);
		const ends: { action: string; aborted: boolean; errorMessage?: string }[] = [];
		session.subscribe(event => {
			if (event.type === "auto_compaction_end") ends.push(event);
		});
		return { session, sessionManager, mock, ends, [Symbol.asyncDispose]: () => server.stop(true) };
	};

	const THRESHOLD = { "compaction.methodOrder": ["spotlight", "shake"], "compaction.thresholdTokens": 3_000 };

	it.each([
		{ name: "a rate limit", status: 429, error: "rate_limited", target: 500, kept: [] },
		{ name: "a refused account", status: 403, error: "forbidden", target: 6_500, kept: ["newer"] },
	])("trims to a target of $target tokens by local scores after $name", async ({ status, error, target, kept }) => {
		await using run = start(() => Response.json({ error }, { status }), {
			...THRESHOLD,
			"compaction.thresholdTokens": 9_000,
			"compaction.spotlightTargetTokens": target,
		});

		await run.session.prompt("next task");

		// Shake alone would keep both: they lie inside that method's protected recent tokens.
		const whole = run.mock.calls[0]!.context.messages.flatMap(message =>
			message.role === "toolResult" && JSON.stringify(message.content).length > 15_000 ? [message.toolCallId] : [],
		);
		expect(whole).toEqual([...kept]);
		expect(run.ends.map(end => end.action)).toEqual(["spotlight"]);
	});

	it("names shake in the warning when a trim by local scores leaves the context too large", async () => {
		await using run = start(() => new Response(null, { status: 429 }), THRESHOLD);

		// The new prompt alone is over the threshold, so freeing the old result is not enough.
		await run.session.prompt("next task ".repeat(4_000));

		expect(run.ends[0]!.errorMessage).toMatch(/^Auto-shake reclaimed ~\d+ tokens/);
	});

	it("trims a cold resume by local scores and labels it as a shake", async () => {
		const tenDaysAgo = Date.now() - 10 * 24 * 60 * 60_000;
		await using run = start(
			() => new Response(null, { status: 429 }),
			{
				"compaction.idleEnabled": true,
				"compaction.idleMethodOrder": ["spotlight"],
				"compaction.idleThresholdTokens": 1,
				"compaction.idleTimeoutSeconds": 300,
			},
			tenDaysAgo,
		);

		await run.session.prompt("next task");

		const marker = run.session
			.buildTranscriptSessionContext()
			.messages.find(m => m.role === "custom" && m.customType === IDLE_COMPACTION_MARKER_MESSAGE_TYPE);
		expect(marker).toMatchObject({ details: { method: "shake", fallbackFrom: "spotlight", trigger: "cold-resume" } });
	});

	// Guards the fallback: a cancelled ranking also fails, and must not be answered with a local trim.
	it("leaves the history alone when the ranking is aborted", async () => {
		const asked = Promise.withResolvers<void>();
		const reply = Promise.withResolvers<Response>();
		await using run = start(() => {
			asked.resolve();
			return reply.promise.then(response => response.clone());
		}, THRESHOLD);

		const prompt = run.session.prompt("next task");
		await asked.promise;
		run.session.abortCompaction();
		reply.resolve(new Response(null, { status: 429 }));
		await prompt;

		expect(run.ends[0]).toMatchObject({ action: "spotlight", aborted: true });
		expect(JSON.stringify(run.mock.calls[0]!.context.messages).length).toBeGreaterThan(15_000);
	});
});
