import { expect, it } from "bun:test";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { type NativeNode, nativeShell } from "./helpers/native-shell";
import { interactiveFixture } from "./helpers/ucodingagen25";

const fixture = interactiveFixture("@pi-rewind-map-");

it("in a Tern with program stylesheets, the rewind page docks the branch map above the bar and a click outlines that point", async () => {
	const manager = fixture.session.sessionManager;
	manager.appendMessage({ role: "user", content: "first", timestamp: 1 });
	const fork = manager.appendMessage({ ...createAssistantMessage("first answer"), timestamp: 2 });
	manager.appendMessage({ role: "user", content: "second", timestamp: 3 });
	manager.appendMessage({ ...createAssistantMessage("second answer"), timestamp: 4 });
	manager.branch(fork);
	manager.appendModelChange("anthropic/claude-sonnet-4-5");
	manager.appendMessage({ role: "user", content: "other", timestamp: 5 });
	const reply = { ...createAssistantMessage("other answer"), timestamp: 6 };
	const end = manager.appendMessage(reply);
	const { api, provider, model, usage } = reply;
	manager.appendModelUsage(
		{ purpose: "composer-prediction", api, provider, model, usage, stopReason: "stop" },
		{ sessionId: manager.getSessionId(), parentId: fork },
	);
	// A live session's leaf is often no turn either (a model or thinking change after the last reply).
	manager.appendThinkingLevelChange("high");
	await using ui = await nativeShell(fixture.mode.shell, { features: ["styles"] });
	await fixture.mode.showUserMessageSelector();

	const roles = () => ui.surface("screen")!.main.map(node => node.p.role);
	// Docked above the bar: in sight whatever turns scroll by, and never over them.
	expect(ui.surface("screen")!.dock[0]!.p.role).toBe("omp.rewind.map");
	expect(roles().indexOf("omp.rewind.here")).toBe(3);
	// Only the current line's points, the ones a rewind can reach: the split and the current end, not `second`.
	expect(ui.children(ui.node("el", "graph-rows"))).toHaveLength(2);
	// The split notes the branches leaving it, so the hidden one still shows: a regression drops the note.
	expect(ui.node("el", `session-${fork}`).p.title).toContain("2 branches");
	// It also marks them in the graph: a stub off its ring.
	expect(ui.node("el", "stub")).toBeDefined();
	const highlighted = () =>
		ui.children(ui.node("el", "graph-rows")).findIndex(row => String(row.p.class).includes(" sel"));
	expect(highlighted()).toBe(1);
	// The split parts after the first answer: a click outlines its turn and the highlight follows it there.
	ui.click("el", `session-${fork}`);
	expect(roles().indexOf("omp.rewind.here")).toBe(1);
	expect(highlighted()).toBe(0);
	// The current branch's end outlines its own turn again.
	ui.click("el", `session-${end}`);
	expect(roles().indexOf("omp.rewind.here")).toBe(3);
});

it("shows the map as the page opens even before the session branches", async () => {
	const manager = fixture.session.sessionManager;
	manager.appendMessage({ role: "user", content: "only", timestamp: 1 });
	manager.appendMessage({ ...createAssistantMessage("only answer"), timestamp: 2 });
	await using ui = await nativeShell(fixture.mode.shell, { features: ["styles"] });
	await fixture.mode.showUserMessageSelector();
	expect(ui.surface("screen")!.dock[0]!.p.role).toBe("omp.rewind.map");
	expect(ui.children(ui.node("el", "graph-rows"))).toHaveLength(1);
});

const UP = "\x1b[A";
const classes = (rows: readonly NativeNode[]): string[] => rows.map(row => String(row.p.class));

it("draws a leaf moved back onto a split as that split, current, still marking the branch left behind", async () => {
	const manager = fixture.session.sessionManager;
	manager.appendMessage({ role: "user", content: "first", timestamp: 1 });
	const fork = manager.appendMessage({ ...createAssistantMessage("first answer"), timestamp: 2 });
	manager.appendMessage({ role: "user", content: "second", timestamp: 3 });
	manager.appendMessage({ ...createAssistantMessage("second answer"), timestamp: 4 });
	// A `/tree` switch back to the fork with nothing new after it.
	manager.branch(fork);
	await using ui = await nativeShell(fixture.mode.shell, { features: ["styles"] });
	await fixture.mode.showUserMessageSelector();
	// One row (a regression adds a "nothing new yet" row on the same entry), still showing the abandoned `second`
	// beside the current point: its count and stub.
	const rows = classes(ui.children(ui.node("el", "graph-rows")));
	expect(rows).toHaveLength(1);
	expect(ui.node("el", `session-${fork}`).p.title).toContain("2 branches");
	expect(ui.node("el", "stub")).toBeDefined();
	expect(rows[0]).toContain(" sel");
});

it("highlights a split above the replayed tail of a long session", async () => {
	const manager = fixture.session.sessionManager;
	manager.appendMessage({ role: "user", content: "first", timestamp: 1 });
	const fork = manager.appendMessage({ ...createAssistantMessage("first answer"), timestamp: 2 });
	manager.appendMessage({ role: "user", content: "left behind", timestamp: 3 });
	manager.branch(fork);
	for (let turn = 0; turn < 400; turn++) {
		manager.appendMessage({ role: "user", content: `prompt ${turn}`, timestamp: 4 });
		manager.appendMessage({ ...createAssistantMessage(`answer ${turn}`), timestamp: 5 });
	}
	await using ui = await nativeShell(fixture.mode.shell, { features: ["styles"] });
	await fixture.mode.showUserMessageSelector();
	ui.type(UP);
	// Off the latest turn, the rewind parts below the split: a regression highlights the branch's end instead.
	const rows = classes(ui.children(ui.node("el", "graph-rows")));
	expect(rows[0]).toContain(" sel");
	expect(rows[1]).not.toContain(" sel");
});
