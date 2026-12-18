import { afterEach, describe, expect, it, vi } from "bun:test";
import * as ai from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { createTestSession, disposeTestSessions, onDispose } from "./helpers/t-agent-session-7";

afterEach(async () => {
	vi.restoreAllMocks();
	await disposeTestSessions();
});

/** How the fleet launches an agent: `omp "@brief.md"`; the stripped `<file>` envelope cleans away to nothing. */
const ATTACHED_BRIEF =
	'<file name="/mnt/briefs/audit.md">\nYou are the ShellPortAudit lane. Rebase your seven PRs.\n</file>';
const ATTACHED_FOLLOW_UP =
	'<file name="/mnt/briefs/audit-2.md">\nCorrection: #17858 is merged, take the other six.\n</file>';
/** At least DEFERRED_TITLE_MIN_WORDS (40) words, which is what arms the deferred retitle. */
const AUDIT_REPLY =
	"Starting on the ShellPortAudit lane. Seven pull requests need rebasing onto live main after the vendored brush crates were deleted, so each one's conflicts have to be resolved against the new builtins before the shell suite can run again. I will take them oldest first and report once the suite is green.";
const TITLE = "Rebase the ShellPortAudit pull requests";
const titled = (title = TITLE) => createAssistantMessage(title ? `<title>${title}</title>` : "<title/>");

/** Every main-model turn replies with AUDIT_REPLY once `responses` run out. */
function createSession(settings: Record<string, unknown> = {}, responses: MockResponse[] = []) {
	// Suite files that boot main() in ACP/RPC mode leave PI_NO_TITLE=1 behind, which gates titling off.
	const noTitle = Bun.env.PI_NO_TITLE;
	delete Bun.env.PI_NO_TITLE;
	onDispose(() => {
		if (noTitle !== undefined) Bun.env.PI_NO_TITLE = noTitle;
	});
	return createTestSession({
		mock: { responses, handler: { content: [AUDIT_REPLY] } },
		settings: {
			// One title model, so a failed attempt is one call rather than a chain walk.
			"retry.modelFallback": false,
			modelRoles: { tiny: "anthropic/claude-sonnet-4-5" },
			// Plain titles: a card request would double every title-model call and hide the bound under test.
			"title.icons": "boring",
			...settings,
		},
		// The title fork declines, so every title comes from the title model.
		config: { sideStreamFn: createMockModel({ handler: { content: ["<title/>"] } }).stream, autoTitle: true },
	});
}

function nextTitle(target: AgentSession): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	target.sessionManager.onSessionNameChanged(() => resolve());
	return promise;
}

describe("AgentSession titles a session whose operator message cannot be titled", () => {
	it("names the session from the assistant's reading when the only operator message is an attached brief", async () => {
		const { session } = createSession();
		const titleModel = vi.spyOn(ai, "completeSimple").mockResolvedValue(titled());
		const named = nextTitle(session);
		await session.prompt(ATTACHED_BRIEF);
		await named;

		expect(session.sessionName).toBe(TITLE);
		// One request, and it names the conversation rather than the stripped brief.
		expect(titleModel).toHaveBeenCalledTimes(1);
		expect(titleModel.mock.calls[0][1].messages[0].content).toContain("ShellPortAudit");
	});

	it("asks the title model once per operator message, however many assistant turns follow", async () => {
		const toolTurn = { content: [AUDIT_REPLY, { type: "toolCall" as const, name: "step", arguments: {} }] };
		const { session, mock } = createSession({}, [toolTurn, toolTurn, toolTurn, toolTurn]);
		// The title model declines, so no title is set and nothing stops a runaway retry.
		const titleModel = vi.spyOn(ai, "completeSimple").mockResolvedValue(titled(""));

		await session.prompt(ATTACHED_BRIEF);
		await session.waitForIdle();

		expect(mock.calls.length).toBe(5);
		expect(session.sessionName).toBeUndefined();
		expect(titleModel).toHaveBeenCalledTimes(1);
	});

	it.each([
		// The deferral the titleable message armed has seen its reply; the brief must not replace it.
		["keeps a running request's retry when a brief lands", "rebase the ShellPortAudit PRs onto main", ATTACHED_BRIEF],
		// The retry consumed its deferral, so the follow-up arms its own and must wait for the running request.
		["names the session from a brief that arrives while a retry runs", ATTACHED_BRIEF, ATTACHED_FOLLOW_UP],
	])("%s while the first title request is in flight", async (_label, first, second) => {
		const { session } = createSession({ "title.generator": "tiny" });
		const firstRequest = Promise.withResolvers<ai.AssistantMessage>();
		const titleModel = vi
			.spyOn(ai, "completeSimple")
			.mockImplementationOnce(() => firstRequest.promise)
			.mockResolvedValue(titled());

		await session.prompt(first);
		expect(titleModel).toHaveBeenCalledTimes(1);
		await session.prompt(second);
		const named = nextTitle(session);
		firstRequest.resolve(titled(""));
		await named;

		expect(session.sessionName).toBe(TITLE);
		expect(titleModel).toHaveBeenCalledTimes(2);
	});
});
