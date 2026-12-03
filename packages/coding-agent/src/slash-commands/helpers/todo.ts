import { errorMessage } from "@oh-my-pi/pi-utils";
import type { TodoPhase } from "../../tools/details/todo";
import {
	getLatestTodoPhasesFromEntries,
	markdownToPhases,
	phasesToMarkdown,
	resolveTodoMarkdownPath,
} from "../../tools/todo";
import {
	applyTodoMutation,
	applyTodoStart,
	commitTodoUserEdit,
	findPhaseFuzzy,
	tokenize,
	type TodoCommandOutcome,
	type TodoMutationVerb,
	type TodoUserEditHost,
	type TodoUserEditVerb,
} from "../../tools/todo-command";
import type { ParsedSlashCommand, SlashCommandResult, SlashCommandRuntime } from "../types";
import { commandConsumed, parseSubcommand, usage } from "./parse";

export function titleCaseWords(text: string): string {
	return text
		.split(/\s+/)
		.filter(Boolean)
		.map(word => word[0].toUpperCase() + word.slice(1))
		.join(" ");
}

/** Capitalize first letter only — keeps acronyms / casing in the rest of the sentence intact. */
export function titleCaseSentence(text: string): string {
	const trimmed = text.trim();
	if (!trimmed) return trimmed;
	return trimmed[0].toUpperCase() + trimmed.slice(1);
}

function todoEditHost(runtime: SlashCommandRuntime): TodoUserEditHost {
	return {
		commitTodoPhases: phases => runtime.session.commitTodoPhases(phases),
		appendMessage: message => {
			runtime.session.agent.appendMessage(message);
			runtime.sessionManager.appendMessage(message);
		},
	};
}

function commitTodos(runtime: SlashCommandRuntime, phases: TodoPhase[], verb: TodoUserEditVerb, detail?: string): void {
	commitTodoUserEdit(todoEditHost(runtime), phases, verb, detail ? { detail } : undefined);
}

async function presentTodoOutcome(
	outcome: TodoCommandOutcome,
	runtime: SlashCommandRuntime,
): Promise<SlashCommandResult> {
	if (!outcome.ok) return usage(outcome.error, runtime);
	await runtime.output(outcome.status);
	return commandConsumed();
export function findTaskFuzzy(phases: TodoPhase[], query: string): TodoTaskMatch | undefined {
	const normalizedQuery = query.trim().toLowerCase();
	if (!normalizedQuery) return undefined;
	const all = phases.flatMap(phase => phase.tasks.map(task => ({ task, phase })));
	const exact = all.find(match => match.task.content.toLowerCase() === normalizedQuery);
	if (exact) return exact;
	const matches = all.filter(match => match.task.content.toLowerCase().includes(normalizedQuery));
	if (matches.length === 1) return matches[0];
	const active = matches.filter(match => match.task.status === "in_progress" || match.task.status === "pending");
	if (active.length === 1) return active[0];
	return undefined;
}

function currentPhases(runtime: SlashCommandRuntime): TodoPhase[] {
	const fromEntries = getLatestTodoPhasesFromEntries(runtime.sessionManager.getBranch());
	return fromEntries.length > 0 ? fromEntries : runtime.session.getTodoPhases();
}

const TODO_HELP_TEXT = [
	"Usage: /todo <verb> [args]",
	"  /todo                              Show current todos",
	"  /todo edit                         (TUI only) open in $EDITOR",
	"  /todo copy                         Print todos as Markdown",
	"  /todo expand                       (TUI only) expand the sticky HUD",
	"  /todo collapse                     (TUI only) collapse the sticky HUD",
	"  /todo export [<path>]              Write todos to file (default: TODO.md)",
	"  /todo import [<path>]              Replace todos from file (default: TODO.md)",
	"  /todo append [<phase>] <task...>   Append a task",
	"  /todo start  <task>                Mark task in_progress (fuzzy match)",
	"  /todo done   [<task|phase>]        Mark task/phase/all completed",
	"  /todo drop   [<task|phase>]        Mark task/phase/all abandoned",
	"  /todo rm     [<task|phase>]        Remove task/phase/all",
].join("\n");

async function handleTodoExportCommand(restArgs: string, runtime: SlashCommandRuntime): Promise<SlashCommandResult> {
	const phases = currentPhases(runtime);
	if (phases.length === 0) {
		await runtime.output("No todos to export.");
		return;
	}
	let target: string;
	try {
		target = resolveTodoMarkdownPath(restArgs, runtime.sessionManager.getCwd());
		await Bun.write(target, phasesToMarkdown(phases));
	} catch (err) {
		return usage(`Failed to write todos: ${errorMessage(err)}`, runtime);
	}
	await runtime.output(`Wrote todos to ${target}`);
}

async function handleTodoImportCommand(restArgs: string, runtime: SlashCommandRuntime): Promise<SlashCommandResult> {
	let target: string;
	let content: string;
	try {
		target = resolveTodoMarkdownPath(restArgs, runtime.sessionManager.getCwd());
		content = await Bun.file(target).text();
	} catch (err) {
		return usage(`Failed to read todos: ${errorMessage(err)}`, runtime);
	}
	const { phases, errors } = markdownToPhases(content);
	if (errors.length > 0) return usage(`Could not parse ${target}:\n  ${errors.join("\n  ")}`, runtime);
	commitTodos(runtime, phases, "import", target);
	runtime.session.commitTodoPhases(phases);
	const taskCount = phases.reduce((sum, phase) => sum + phase.tasks.length, 0);
	await runtime.output(`Imported ${phases.length} phase(s), ${taskCount} task(s) from ${target}.`);
}

async function handleTodoAppendCommand(restArgs: string, runtime: SlashCommandRuntime): Promise<SlashCommandResult> {
	const tokens = tokenize(restArgs);
	if (tokens.length === 0) return usage("Usage: /todo append [<phase>] <task...>", runtime);
	const phaseName = tokens.length === 1 ? undefined : tokens[0];
	const content = titleCaseSentence(tokens.length === 1 ? tokens[0]! : tokens.slice(1).join(" "));
	const next = currentPhases(runtime).map(phase => ({ ...phase, tasks: phase.tasks.slice() }));
	let targetPhase = phaseName ? findPhaseFuzzy(next, phaseName) : next.at(-1);
	if (!targetPhase) {
		targetPhase = { name: phaseName ? titleCaseWords(phaseName) : "Todos", tasks: [] };
		next.push(targetPhase);
	}

	const finalContent = titleCaseSentence(content);
	targetPhase.tasks.push({ content: finalContent, status: "pending" });
	commitTodos(runtime, next, "append", `→ ${targetPhase.name}`);
	await runtime.output(`Appended to ${targetPhase.name}: ${finalContent}`);
	return commandConsumed();
}

async function handleTodoStartCommand(restArgs: string, runtime: SlashCommandRuntime): Promise<SlashCommandResult> {
	return presentTodoOutcome(applyTodoStart(todoEditHost(runtime), currentPhases(runtime), restArgs), runtime);
	targetPhase.tasks.push({ content, status: "pending" });
	runtime.session.commitTodoPhases(next);
	await runtime.output(`Appended to ${targetPhase.name}: ${content}`);
}

async function handleTodoStartCommand(restArgs: string, runtime: SlashCommandRuntime): Promise<SlashCommandResult> {
	if (!restArgs) return usage("Usage: /todo start <task>", runtime);
	const current = currentPhases(runtime);
	const hit = findTaskFuzzy(current, tokenize(restArgs).join(" ") || restArgs);
	if (!hit) return usage(`No task matched "${restArgs}". Use /todo to list current tasks.`, runtime);
	runtime.session.commitTodoPhases(applyOpsToPhases(current, [{ op: "start", task: hit.task.content }]).phases);
	await runtime.output(`Started: ${hit.task.content}`);
}

const MUTATION_LABELS: Record<TodoMutationVerb, { all: string; task: string; phase: (name: string) => string }> = {
	done: {
		all: "Marked all tasks completed.",
		task: "Marked completed",
		phase: name => `Marked phase ${name} completed.`,
	},
	drop: {
		all: "Marked all tasks abandoned.",
		task: "Marked abandoned",
		phase: name => `Marked phase ${name} abandoned.`,
	},
	rm: { all: "Cleared all todos.", task: "Removed", phase: name => `Removed phase: ${name}` },
};

async function handleTodoMutationCommand(
	verb: TodoMutationVerb,
	restArgs: string,
	runtime: SlashCommandRuntime,
): Promise<SlashCommandResult> {
	return presentTodoOutcome(applyTodoMutation(todoEditHost(runtime), currentPhases(runtime), verb, restArgs), runtime);
	const current = currentPhases(runtime);
	const labels = MUTATION_LABELS[verb];
	const target = restArgs.trim();
	const commit = async (phases: TodoPhase[], message: string): Promise<undefined> => {
		runtime.session.commitTodoPhases(phases);
		await runtime.output(message);
	};
	if (!target) {
		return commit(verb === "rm" ? [] : applyOpsToPhases(current, [{ op: verb }]).phases, labels.all);
	}
	const taskHit = findTaskFuzzy(current, target);
	if (taskHit) {
		const { phases } = applyOpsToPhases(current, [{ op: verb, task: taskHit.task.content }]);
		return commit(phases, `${labels.task}: ${taskHit.task.content}`);
	}
	const phaseHit = findPhaseFuzzy(current, target);
	if (phaseHit) {
		const { phases } = applyOpsToPhases(current, [{ op: verb, phase: phaseHit.name }]);
		return commit(phases, labels.phase(phaseHit.name));
	}
	return usage(`No task or phase matched "${target}".`, runtime);
}

async function dispatchTodo(trimmed: string, runtime: SlashCommandRuntime): Promise<SlashCommandResult> {
	if (!trimmed) {
		const phases = currentPhases(runtime);
		await runtime.output(
			phases.length === 0 ? "No todos. Use /todo append <task> to start one." : phasesToMarkdown(phases).trimEnd(),
		);
		return;
	}
	const { verb, rest } = parseSubcommand(trimmed);
	switch (verb) {
		case "copy": {
			const phases = currentPhases(runtime);
			const markdown = phases.length === 0 ? "" : phasesToMarkdown(phases).trimEnd();
			await runtime.output(`Copy not available in ACP mode; printing instead:\n\n${markdown || "No todos."}`);
			return;
		}
		case "export":
			return handleTodoExportCommand(rest, runtime);
		case "import":
			return handleTodoImportCommand(rest, runtime);
		case "append":
			return handleTodoAppendCommand(rest, runtime);
		case "start":
			return handleTodoStartCommand(rest, runtime);
		case "done":
		case "drop":
		case "rm":
			return handleTodoMutationCommand(verb, rest, runtime);
		case "edit":
			return usage(
				"/todo edit requires the TUI editor; use /todo export then /todo import for non-interactive edits.",
				runtime,
			);
		case "expand":
		case "collapse":
			return usage(`/todo ${verb} controls the interactive HUD and is unavailable in this mode.`, runtime);
		case "help":
		case "?":
			await runtime.output(TODO_HELP_TEXT);
			return;
		default:
			return usage("Unknown /todo subcommand. Use append, start, done, drop, rm, copy, export, import.", runtime);
	}
}

/** ACP/text-mode `/todo` handler. Shared by both dispatchers via the spec. */
export async function handleTodoAcp(
	command: ParsedSlashCommand,
	runtime: SlashCommandRuntime,
): Promise<SlashCommandResult> {
	return (await dispatchTodo(command.args.trim(), runtime)) ?? commandConsumed();
}
