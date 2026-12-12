import { expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ToolView, type ToolViewProps } from "../src/tool-render/ToolView";

function render(name: string, props: Omit<ToolViewProps, "name"> = {}): string {
	return renderToStaticMarkup(<ToolView name={name} defaultOpen {...props} />);
}

function result(details: unknown, text?: string): NonNullable<ToolViewProps["result"]> {
	return { details, content: text ? [{ type: "text", text }] : [] };
}

it("shows only the intent label whether it comes from args or completed execution metadata", () => {
	const intent = "Checking http.py:42: Did Retry-After override the timer?";
	for (const props of [
		{ args: { i: intent }, running: true },
		{ intent, result: result({}) },
	]) {
		const html = render("bash", props);
		expect(html).toContain('class="tv-intent">Checking http.py:42</div>');
		expect(html).not.toContain("Retry-After");
	}
});

it("counts sloppy edit operations and files without mistaking raw body rows for headers", () => {
	const input = [
		"*** Edit File: a.ts",
		"*** Find",
		"[not-a-path]",
		"*** Insert After",
		"insert ordinary text",
		"*** Edit File: b.ts",
		"*** Find",
		" *** Edit File: not-a-file",
		"-removed",
		"*** Replace",
		"+*** ReplaceN",
		"*** Find",
		"old",
		"*** ReplaceN",
		"new",
	].join("\n");
	const html = render("edit", { args: { input } });
	expect(html).toContain("a.ts");
	expect(html).toContain("+1 more");
	expect(html).toContain("3 ops");
});

it("summarizes colon edits by decoded file and action, not lookalikes in raw source", () => {
	const input = [
		"@@:open \"main\\u0020file.ts\"",
		"@@:find",
		"*** Edit File: ghost.ts",
		"*** ReplaceN",
		"\\@@:open escaped.ts",
		" @@:repn",
		"@@:rep",
		"new text",
		"@@:open b.ts",
		"@@:find",
		"name",
		"@@:repn",
		"alias",
		"@@:open b.ts",
		"@@:find",
		"line",
		"@@:before",
		"*** Insert After",
		"@@:find",
		"line two",
		"@@:after",
		"\\@@:repn",
		"*** End Patch",
	].join("\n");
	const html = render("edit", { args: { input } });
	expect(html).toContain('class="tv-path">main file.ts</span>');
	expect(html).toContain("+1 more");
	expect(html).toContain("4 ops");
});

const image = { data: "aW1hZ2U=", mimeType: "image/png" };
const art = {
	tool: "generate_image",
	mode: "execute",
	exitCode: 0,
	args: { subject: "alpine lake" },
	inner: { images: [image] },
};
const proposal = { sourceToolName: "ast_edit", label: "ast_edit: edit foo.ts" };

it("renders execute records as separate bash child cards, but prints a help record inline", () => {
	const resolve = { tool: "resolve", mode: "execute", exitCode: 0, inner: { ...proposal, action: "apply" } };
	const help = { tool: "propose", mode: "help", exitCode: 0 };
	const html = render("bash", { result: result({ toolCommands: [art, resolve, help] }) });
	for (const name of ["bash", "generate_image", "resolve"]) expect(html).toContain(`class="tv-name">${name}<`);
	expect(html).toContain("alpine lake");
	expect(html).toContain("tv-badge--ok");
	expect(html).toContain("propose --help");
	expect(html).not.toContain('class="tv-name">propose<');
});

it("ignores stray command records on non-bash cards", () => {
	const html = render("write", {
		args: { path: "src/out.ts", content: "x" },
		result: result({ toolCommands: [art] }),
	});
	expect(html).toContain('class="tv-name">write<');
	expect(html).toContain("src/out.ts");
	expect(html).not.toContain("generate_image");
	expect(html).not.toContain("alpine lake");
	expect(html).not.toContain("data:image/png;base64");
});

it("renders a generate_image record's inline image and a propose record's plan path", () => {
	const artHtml = render(art.tool, { args: art.args, result: result(art.inner) });
	expect(artHtml).toContain("alpine lake");
	expect(artHtml).toContain('src="data:image/png;base64,aW1hZ2U="');

	const plan = { planFilePath: "local://ship-it-plan.md", title: "ship it", planExists: true };
	const planHtml = render("propose", { result: result(plan) });
	expect(planHtml).toContain("plan proposed");
	expect(planHtml).toContain(plan.planFilePath);
});

it("resolves from completed details or historical args, and defaults a running reject to discard", () => {
	for (const props of [
		{ result: result({ ...proposal, action: "apply" }) },
		{ args: { action: "apply" }, result: result(proposal) },
	]) {
		const html = render("resolve", props);
		expect(html).toContain("proposed → resolved");
		expect(html).toContain("tv-badge--ok");
		expect(html).toContain(proposal.label);
	}
	expect(render("reject", { running: true })).toContain("proposed → rejected");
	const rejected = render("reject", { result: result({ action: "discard", sourceToolName: "edit" }) });
	expect(rejected).toContain("proposed → rejected");
	expect(rejected).toContain("tv-badge--warn");
	expect(rejected).not.toContain("tv-out-title");
});

it("shows every wait message and settled job output without dumping JSON", () => {
	const waited = [
		{ id: "42", from: "Worker", to: "Main", body: "ready", ts: 0 },
		{ id: "43", from: "Reviewer", to: "Main", body: "looks good", ts: 1 },
	];
	const messages = render("wait", { result: result({ op: "wait", waited }, "fallback text") });
	for (const { from, body } of waited) {
		expect(messages).toContain(`← ${from}`);
		expect(messages).toContain(body);
	}
	expect(messages).not.toContain("tv-out-title");
	const jobs = [{ id: "job", type: "bash", status: "completed", label: "build", resultText: "Built" }];
	const settled = render("wait", { result: result({ op: "wait", jobs }) });
	expect(settled).toContain("Built");
	expect(settled).toContain("1 done");
});

it("renders batch tasks and numbered steps and labels an unnamed flat spawn by its first line", () => {
	const args = {
		tasks: [
			{ name: "Fixer", agent: "task", task: "Patch the parser." },
			{ name: "Auditor", agent: "scout", steps: ["Map the callers.", "Report risky ones."] },
		],
	};
	const batch = render("task", { args });
	for (const token of [
		"Fixer",
		"Patch the parser.",
		"Auditor",
		"step 1/2",
		"Map the callers.",
		"step 2/2",
		"Report risky ones.",
		"2 tasks",
	]) {
		expect(batch).toContain(token);
	}
	const flat = render("task", {
		defaultOpen: false,
		args: { agent: "task", steps: ["\n  Read the spec.\nThen more", "Write it."] },
	});
	expect(flat).toContain("Read the spec.");
	expect(flat).not.toContain("Then more");
});

it("outlines pending ask fields by legend and falls back to result text if no answers arrive", () => {
	const html = `<form>
<fieldset><legend>Storage</legend><input type="radio" name="db" value="sqlite"><input type="radio" name="db" value="pg"></fieldset>
<fieldset><legend>Notes &amp; caveats</legend><textarea name="notes"></textarea></fieldset>
</form>`;
	const pending = render("ask", { args: { html } });
	for (const label of ["Storage", "Notes &amp; caveats", "2 fields"]) expect(pending).toContain(label);
	const missing = render("ask", { result: { ...result({}, "The form needs a named control."), isError: true } });
	expect(missing).toContain("The form needs a named control.");
});

it("shows timed-out ask answers, matching option notes and an explicit empty answer", () => {
	const answers = [
		{ name: "notes", question: "Notes & caveats", answer: "" },
		{ name: "db", question: "Storage backend", answer: "SQLite, Postgres, managed" },
	];
	const note = { name: "db", question: "Storage backend", option: "Postgres, managed", text: "Team standard" };
	const notes = [note, { ...note, option: 12, text: "ignored malformed note" }];
	const html = render("ask", { result: result({ answers, notes, timedOut: true }) });
	expect(html).toContain("<span>SQLite, Postgres, managed</span>");
	expect(html).toContain("(no answer)");
	expect(html).toContain("auto-selected after timeout");
	expect(html).toContain("✎ Postgres, managed: Team standard");
	expect(html.indexOf("Team standard")).toBeGreaterThan(html.lastIndexOf("Storage backend"));
	expect(html).not.toContain("ignored malformed note");
});

it("shows clean source excerpts instead of the numbered fallback listing when search has no answer", () => {
	const sources = [{ title: "Src", url: "https://example.com/a", snippet: "\n  first\t excerpt\n```\nsecond" }];
	const html = render("web_search", {
		result: result({ response: { provider: "parallel", sources } }, "LISTING_ONLY_MARKER"),
	});
	expect(html).not.toContain("LISTING_ONLY_MARKER");
	expect(html).toContain('<span class="tv-excerpt">first excerpt</span><span class="tv-excerpt">second</span>');
});

it("shows checkout notices for both a single edit result and individual files in a batch", () => {
	const checkout = {
		path: "/repo/linked/lesson.txt",
		checkoutNotice: "Edited worktree: preview (session: main)",
		diff: "-before\n+after",
	};
	for (const details of [
		checkout,
		{ diff: "-a\n+b", perFileResults: [{ path: "/repo/local.txt", diff: "-a\n+b" }, checkout] },
	]) {
		expect(render("edit", { args: { path: checkout.path }, result: result(details) })).toContain(
			checkout.checkoutNotice,
		);
	}
});

it("keeps incomplete-server status beside parsed diagnostic findings in shared sessions and exports", () => {
	const html = render("lsp", {
		args: { action: "diagnostics", file: "a.ts" },
		result: result(
			{},
			[
				"1 error(s):",
				"a.ts:1:1 [error] successful finding",
				"Warning a.ts: diagnostics incomplete: biome: native scan killed",
			].join("\n"),
		),
	});
	expect(html).toContain("successful finding");
	expect(html).toContain("biome: native scan killed");
});

const MISSING_BIOME = "diagnostics incomplete: biome: Biome executable not found for /home/alice/project: biome";
const SHORTENED_BIOME = "Biome executable not found for ~/project: biome";

it("shows home directories as ~ in diagnostic status notes beside parsed findings", () => {
	const html = render("lsp", {
		args: { action: "diagnostics", file: "a.ts" },
		result: result(
			{},
			["1 error(s):", "a.ts:1:1 [error] successful finding", `Warning a.ts: ${MISSING_BIOME}`].join("\n"),
		),
	});
	expect(html).toContain("successful finding");
	expect(html).toContain(SHORTENED_BIOME);
	expect(html).not.toContain("/home/alice");
});

it.each([
	{
		servers: "every server failed",
		text: `Error a.ts: all language servers failed\nWarning a.ts: ${MISSING_BIOME}`,
		isError: true,
	},
	{
		servers: "a clean server beside a failed one",
		text: `no issues from typescript\nWarning a.ts: ${MISSING_BIOME}`,
		isError: false,
	},
])("shows home directories as ~ in LSP diagnostics without findings when $servers", ({ text, isError }) => {
	const html = render("lsp", {
		args: { action: "diagnostics", file: "a.ts" },
		result: { ...result({}, text), isError },
	});
	expect(html).toContain(SHORTENED_BIOME);
	expect(html).not.toContain("/home/alice");
	expect(html.includes("tv-pre--error")).toBe(isError);
});

it("shows home directories as ~ in write and edit diagnostic summaries, not in file contents", () => {
	const diagnostics = { server: "biome", messages: [], summary: MISSING_BIOME, errored: false };
	const write = render("write", {
		args: { path: "/repo/a.ts", content: "// copied from /home/alice/project/a.ts" },
		result: result({ diagnostics }),
	});
	expect(write).toContain(SHORTENED_BIOME);
	expect(write).not.toContain("not found for /home/alice");
	expect(write).toContain("// copied from /home/alice/project/a.ts");
	const edit = render("edit", {
		args: { path: "/repo/a.ts" },
		result: result({ diff: "-old /home/alice/project/a.ts\n+new /home/alice/project/a.ts", diagnostics }),
	});
	expect(edit).toContain(SHORTENED_BIOME);
	expect(edit).not.toContain("not found for /home/alice");
	expect(edit).toContain("new /home/alice/project/a.ts");
});
