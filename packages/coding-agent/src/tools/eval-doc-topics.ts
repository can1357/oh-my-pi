/** Eval description options and `help://eval/<topic>` docs; a leaf so `read` serves them without the eval tool's graph. */
import { prompt } from "@oh-my-pi/pi-utils";
import type { EvalPreludeDefinition } from "../eval/preludes";
import evalAgentsTopic from "../prompts/tools/eval-agents.md" with { type: "text" };
import evalHelpersTopic from "../prompts/tools/eval-helpers.md" with { type: "text" };
import evalJudgeTopic from "../prompts/tools/eval-judge.md" with { type: "text" };
import type { PerCallModelAdvertisement } from "../task/model-approval";
import { resolveSpawnPolicy } from "../task/spawn-policy";
import { clampTimeout, TOOL_TIMEOUTS } from "./tool-timeouts";

export interface EvalToolDescriptionOptions {
	py?: boolean;
	js?: boolean;
	/** Parent spawn policy: `true`/omitted unrestricted, `false`/`""` hides `agent()`, a comma list sets the default. */
	spawns?: boolean | string | null;
	/** Advertise auto-backgrounding of long-running cells in the tool prompt. */
	timedPromotion?: boolean;
	/** Advertise `@tool` / `tool(fn)` and the `tools` spawn option (`eval.tools.enabled`). */
	evalTools?: boolean;
	/** Push `workpool()` as the default for independent items (model delegation bias `eager`). Default: false. */
	eagerDelegation?: boolean;
	/** Point blocked callers at the `wait` tool; false when the session lacks it (subagents). Default: true. */
	waitTool?: boolean;
	/** Enabled preludes; each becomes a `help://eval/<name>` doc topic. */
	preludes?: readonly Pick<
		EvalPreludeDefinition,
		"name" | "documentation" | "summary" | "firstCallDocumentation" | "hasFirstCallGuide" | "topics"
	>[];
	/** The session can send first-call guides; without it such a prelude is listed as read-first. */
	firstCallGuides?: boolean;
	/** Inline every doc topic instead of linking `help://eval/<topic>` (the session cannot `read`). */
	inlineTopics?: boolean;
	/** Whether missing runtimes and environments may be provisioned automatically. */
	autoProvision?: boolean;
	/** `task.perCallModel` accepts `model` for eval: advertise it on `agent()`/`workpool()`. Default: false. */
	perCallModel?: boolean;
	/** `task.perCallServiceTier` accepts `serviceTier` for eval: advertise it on `agent()`/`workpool()`. Default: false. */
	perCallServiceTier?: boolean;
	/** Operator-owned role selectors and narrowing allowlist; bare values use the current model registry. */
	perCallModelAdvertisement?: PerCallModelAdvertisement;
	/** Canonical and wire names currently accepted by the session tool bridge. */
	toolNames?: readonly string[];
	/** Session `tools.maxTimeout`; the advertised default deadline is the one it actually caps to. */
	maxTimeout?: number;
}

export function evalTemplateContext(options: EvalToolDescriptionOptions) {
	const spawnPolicy = resolveSpawnPolicy(options.spawns ?? true);
	const timeoutDefault = clampTimeout("eval", undefined, options.maxTimeout);
	return {
		py: options.py ?? true,
		js: options.js ?? true,
		evalTools: options.evalTools ?? true,
		eagerDelegation: options.eagerDelegation ?? false,
		waitTool: options.waitTool ?? true,
		timedPromotion: options.timedPromotion ?? true,
		spawns: spawnPolicy.enabled,
		spawnDefaultAgent: spawnPolicy.defaultAgent,
		spawnAllowedAgentsText: spawnPolicy.allowedPromptText,
		autoProvision: options.autoProvision ?? true,
		perCallModel: options.perCallModel ?? false,
		perCallServiceTier: options.perCallServiceTier ?? false,
		perCallModelAdvertisement: options.perCallModelAdvertisement,
		timeoutDefault,
		timeoutRaisable: clampTimeout("eval", TOOL_TIMEOUTS.eval.max, options.maxTimeout) > timeoutDefault,
	};
}

/** `help://eval/<topic>` docs: `judge`, `helpers`, `agents` (when spawning is allowed), and one per enabled prelude. */
export function getEvalDocTopics(options: EvalToolDescriptionOptions = {}): Record<string, string> {
	const context = evalTemplateContext(options);
	const topics: Record<string, string> = {
		judge: prompt.render(evalJudgeTopic, context),
		helpers: prompt.render(evalHelpersTopic, context),
	};
	if (context.spawns) topics.agents = prompt.render(evalAgentsTopic, context);
	for (const prelude of options.preludes ?? []) {
		const doc = prelude.documentation.trim();
		if (doc) topics[prelude.name] = doc;
		const extra = prelude.topics;
		for (const key in extra) {
			const sub = extra[key].trim();
			if (sub) topics[`${prelude.name}.${key}`] = sub;
		}
	}
	return topics;
}
