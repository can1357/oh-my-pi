/**
 * Tree navigation onto a `/skill:` node (issue #5374 and its follow-up). A user-invoked
 * skill prompt is a user turn: selecting it rewinds PAST it and restores the typed draft,
 * never the expanded body. An agent/autoload injection is not: the leaf lands ON it.
 */
import { expect, it } from "bun:test";
import { SKILL_PROMPT_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/messages";
import { assistantMsg, createTestSession, userMsg } from "./utilities";

const BODY = "<skill>huge expanded skill body</skill>";
const PATH = "/skills/some-skill/SKILL.md";

it.each([
	{
		label: "rewinds past a user-invoked skill prompt and restores the typed draft",
		attribution: "user",
		details: {
			name: "some-skill",
			path: PATH,
			args: "fix it\nplease",
			prompt: "/skill:some-skill fix it\nplease",
			lineCount: 1,
		},
		editorText: "/skill:some-skill fix it\nplease",
	},
	{
		label: "rebuilds the draft from name and args for prompts recorded before the raw draft was stored",
		attribution: "user",
		details: { name: "some-skill", path: PATH, args: "fix it", lineCount: 1 },
		editorText: "/skill:some-skill fix it",
	},
	{
		label: "lands the leaf on an agent-attributed skill injection",
		attribution: "agent",
		details: { name: "some-skill", path: PATH, lineCount: 1 },
		editorText: undefined,
	},
] as const)("$label", async ({ attribution, details, editorText }) => {
	const ctx = await createTestSession({ inMemory: true });
	try {
		const { session, sessionManager } = ctx;
		const u1 = sessionManager.appendMessage(userMsg("hello"));
		const skillId = sessionManager.appendCustomMessageEntry(
			SKILL_PROMPT_MESSAGE_TYPE,
			BODY,
			true,
			details,
			attribution,
		);
		sessionManager.appendMessage(assistantMsg("first reply"));
		sessionManager.appendMessage(assistantMsg("second reply"));

		const result = await session.navigateTree(skillId);

		expect(result.cancelled).toBe(false);
		expect(result.editorText).toBe(editorText);
		const userTurn = attribution === "user";
		expect(
			sessionManager.getBranch().findLast(entry => entry.type === "message" || entry.type === "custom_message")?.id,
		).toBe(userTurn ? u1 : skillId);
		expect(sessionManager.getBranch().some(e => e.id === skillId)).toBe(!userTurn);
	} finally {
		await ctx.cleanup();
	}
});
