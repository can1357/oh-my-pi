/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, test } from "bun:test";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { type SubagentEntry, SubagentHud, SubagentHudModel } from "../../../src/ui/dock/subagents";
import { TodoHud, TodoHudModel } from "../../../src/ui/dock/todo";
import { AskDialog, AskDialogModel } from "../../../src/ui/overlays/panels/ask-dialog";
import { Dock } from "../../../src/ui/shell/dock";
import "../../../src/ui/styles/panels/ask-dialog";

const task = (content: string) => ({ content, status: "pending" as const });

/** A terminal of `rows` rows with both HUDs and a status-plus-composer stand-in docked; no ask yet. */
function mount(rows: number, options = [{ label: "Rewrite" }, { label: "Patch" }]) {
	const todo = new TodoHudModel();
	todo.phases.set([
		{ name: "Investigate", tasks: Array.from({ length: 7 }, (_, i) => task(`step ${i + 1}`)) },
		...["Change", "Verify", "Document", "Ship", "Follow up"].map(name => ({ name, tasks: [task(name)] })),
	]);
	const subagents = new SubagentHudModel();
	subagents.entries.set(
		["Alpha", "Beta", "Gamma", "Delta"].map((id): SubagentEntry => ({ id, description: `look into ${id}` })),
	);
	const dock = new Dock();
	dock.slot("todo").set(() => <TodoHud model={todo} />);
	dock.slot("subagents").set(() => <SubagentHud model={subagents} />);
	dock.slot("composer").set(() => (
		<col>
			{["status", "composer top", "> prompt", "composer bottom", "footer"].map(t => (
				<text key={t} spans={[{ t }]} />
			))}
		</col>
	));
	const term = createTestTerminal(
		// The dock is not pinned to the screen bottom, so an emptied ask slot leaves no blank padding above it.
		() => ({ dock: dock.terminalViews(), holdDock: () => false }),
		{ columns: 80, rows },
	);
	const model = new AskDialogModel(
		[{ id: "q", question: "Which approach?", options }],
		{ onSubmit() {}, onCancel() {}, onPrompt: async () => undefined },
		{ terminalRows: () => rows },
	);
	const screen = (): string => {
		term.render();
		return term.screen().slice(-rows).join("\n");
	};
	return {
		term,
		screen,
		ask: () => dock.slot("ask").set(() => <AskDialog model={model} />),
		answer: () => dock.slot("ask").clear(),
	};
}

test("enlarging the terminal under a waiting ask gives the ask the new rows before the HUDs", () => {
	const options = Array.from({ length: 6 }, (_, i) => ({ label: `Option ${i}`, description: `what option ${i} does` }));
	const resized = mount(26, options);
	const fresh = mount(40, options);
	try {
		resized.ask();
		resized.screen();
		resized.term.resize(80, 40);
		fresh.ask();
		expect(resized.term.screen().slice(-40).join("\n")).toBe(fresh.screen());
	} finally {
		resized.term.dispose();
		fresh.term.dispose();
	}
});

test.each([34, 30, 28, 26])("a waiting ask stays readable under both HUDs on a %i-row terminal", rows => {
	const { term, screen, ask, answer } = mount(rows);
	try {
		const before = screen();
		ask();
		const asking = screen();
		for (const text of ["Which approach?", "Rewrite", "Patch", "> prompt"]) expect(asking).toContain(text);
		expect(screen()).toBe(asking);
		answer();
		expect(screen()).toBe(before);
		// The HUDs return in full once the dock no longer holds an ask.
		expect(screen()).toContain("step 1");
		expect(screen()).toContain("look into Gamma");
	} finally {
		term.dispose();
	}
});
