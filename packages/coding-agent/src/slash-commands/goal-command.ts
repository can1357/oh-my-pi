import { errorMessage } from "@oh-my-pi/pi-utils";
import { parseGoalBudget, parseGoalSubcommand } from "../goals/command";
import type { GoalModeState } from "../goals/state";
import { commandConsumed } from "./helpers/parse";
import type { ParsedSlashCommand, SlashCommandResult, SlashCommandRuntime } from "./types";

function formatGoalState(state: GoalModeState): string {
	const goal = state.goal;
	const used = goal.tokensUsed.toLocaleString();
	const budget =
		goal.tokenBudget !== undefined
			? `${used} / ${goal.tokenBudget.toLocaleString()} (${Math.max(0, goal.tokenBudget - goal.tokensUsed).toLocaleString()} left)`
			: `${used} (no budget)`;
	return [
		`Objective: ${goal.objective}`,
		`Status: ${goal.status}${state.enabled ? "" : " (paused)"}`,
		`Tokens: ${budget}`,
		`Time spent: ${goal.timeUsedSeconds}s`,
	].join("\n");
}

/** `/goal` for ACP/text hosts: goal lifecycle commands through the shared controller. */
export async function handleGoalCommand(
	command: ParsedSlashCommand,
	runtime: SlashCommandRuntime,
): Promise<SlashCommandResult> {
	const controller = runtime.goalController;
	if (!controller) {
		await runtime.output("Goal mode is unavailable in this host.");
		return { consumed: true, failed: true };
	}
	const { sub: subcommand, rest } = parseGoalSubcommand(command.args);

	if (!command.args.trim() || subcommand === "show") {
		const result = await controller.handle({ op: "get" });
		await runtime.output(result.state?.goal ? formatGoalState(result.state) : "No goal set.");
		return { consumed: true };
	}

	try {
		switch (subcommand) {
			case "pause": {
				const result = await controller.handle({ op: "pause" });
				await runtime.output(result.goal ? "Goal paused." : "No goal to pause.");
				return { consumed: true };
			}
			case "resume": {
				const result = await controller.handle({ op: "resume" });
				await runtime.output(result.state?.goal ? "Goal mode resumed." : "No paused goal to resume.");
				return commandConsumed({ agentInvoked: controller.continuationWanted });
			}
			case "drop":
			case "clear": {
				const hadGoal = runtime.session.getGoalModeState()?.goal !== undefined;
				await controller.handle({ op: "drop" });
				await runtime.output(hadGoal ? "Goal dropped." : "No goal to drop.");
				return { consumed: true };
			}
			case "budget": {
				if (!rest) {
					await runtime.output("Usage: /goal budget <N|off>");
					return { consumed: true, failed: true };
				}
				const parsed = parseGoalBudget(rest);
				if (!parsed) {
					await runtime.output("Goal budget must be a positive integer or `off`.");
					return { consumed: true, failed: true };
				}
				const result = await controller.setBudget(parsed.tokenBudget);
				if (!result.state?.goal) {
					await runtime.output("No goal set.");
					return { consumed: true, failed: true };
				}
				await runtime.output(formatGoalState(result.state));
				return commandConsumed({ agentInvoked: controller.continuationWanted });
			}
			case "set": {
				const objective = rest;
				if (!objective) {
					await runtime.output("Describe the goal after /goal set.");
					return { consumed: true, failed: true };
				}
				// The handler returns the objective as the prompt, so the host starts the
				// first turn itself; the controller starts later turns after it ends.
				await controller.setObjective(objective, { scheduleContinuation: false });
				return { prompt: objective };
			}
			default: {
				const objective = command.args.trim();
				if (!objective) {
					await runtime.output("Describe the goal after /goal.");
					return { consumed: true, failed: true };
				}
				// The handler returns the objective as the prompt, so the host starts the
				// first turn itself; the controller starts later turns after it ends.
				await controller.handle({ op: "create", objective }, { scheduleContinuation: false });
				return { prompt: objective };
			}
		}
	} catch (error) {
		await runtime.output(errorMessage(error));
		return { consumed: true, failed: true };
	}
}
