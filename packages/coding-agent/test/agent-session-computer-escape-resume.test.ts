import { expect, it } from "bun:test";
import { registerComputerController } from "@oh-my-pi/pi-coding-agent/tools/computer/supervisor";
import { COLLAB_PROMPT_MESSAGE_TYPE } from "@oh-my-pi/pi-wire";
import { useSessionHarness } from "./helpers/agent-session-9";

const h = useSessionHarness();

it("resumes computer use on the user's prompt, steer, follow-up and collab prompt, never on agent-sent or synthetic ones", async () => {
	const { session, mock } = h.create({
		mock: {
			responses: ["stopped", "budget", "steered", "followed", "collab", "continued"].map(text => ({
				content: [text],
			})),
		},
	});
	let resumes = 0;
	h.defer(
		registerComputerController(session.getEvalKernelOwnerId(), {
			run: async () => ({ displays: [], returnValue: undefined, screenshots: [] }),
			capabilities: async () => undefined,
			reset: async () => {},
			close: async () => {},
			resumeAfterEscape: () => {
				resumes += 1;
			},
		}),
	);
	const atYield: number[] = [];
	const inject = [
		// A subagent's request-budget notice is a user-role steer the agent sends.
		() => session.sendUserMessage("request budget low", { deliverAs: "steer", attribution: "agent" }),
		() => session.steer("keep going"),
		() => session.followUp("then save"),
	];
	session.agent.setOnBeforeYield(async () => {
		atYield.push(resumes);
		await inject.shift()?.();
	});
	await session.prompt("click the button");
	await session.waitForIdle();
	expect(atYield).toEqual([1, 1, 2, 3]);

	await session.promptCustomMessage({
		customType: COLLAB_PROMPT_MESSAGE_TYPE,
		content: "guest asks",
		display: true,
		details: { from: "guest" },
		attribution: "user",
	});
	await session.waitForIdle();
	expect(resumes).toBe(4);

	await session.prompt("Continue.", { synthetic: true });
	await session.waitForIdle();
	expect(mock.calls.length).toBe(6);
	expect(resumes).toBe(4);
});
