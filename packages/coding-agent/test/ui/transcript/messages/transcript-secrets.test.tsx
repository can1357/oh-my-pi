/** @jsxImportSource @oh-my-pi/pi-tui */
/** Secret placeholders in summaries, guest prompts and message cards: shown as secrets, never as math. */
import { describe, expect, it, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { createRoot, type JSXNode, resolveChildren, type UiNode } from "@oh-my-pi/pi-tui";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import { type MessageFaceEnv, messageFace } from "../../../../src/modes/interactive/messages";
import { SecretObfuscator } from "../../../../src/secrets/obfuscator";
import { type AsyncResultEntry, buildAsyncResultBatchMessage } from "../../../../src/session/async-job-delivery";
import { SKILL_PROMPT_MESSAGE_TYPE, TAN_RESULT_MESSAGE_TYPE } from "../../../../src/session/messages";
import { TurnViews } from "../../../../src/ui/overlays/pickers/transcript-turns";
import { SharedContextBlock } from "../../../../src/ui/transcript/messages/summaries";
import "../../../../src/ui/styles/figures/collab";
import "../../../../src/ui/styles/messages/index";
import "../../../../src/ui/styles/tools/irc";
import { nodeText } from "../../../helpers/btw-ui";

const VALUE = "invented-value-57";
const secrets = new SecretObfuscator([], "K".repeat(43));
const TOKEN = secrets.registerNamedSecret("staging", VALUE);
const LABEL = "#staging";
/** A secret beside inline and display math. */
const TEXT = `Log in with ${TOKEN}, wait $x^2$ seconds.\n\n$$y^3$$`;

const copied = vi.fn<(text: string) => void>();

function env(obfuscator?: SecretObfuscator): MessageFaceEnv {
	return {
		expanded: () => true,
		activityVisible: () => true,
		advisorCollapsedLines: () => 0,
		renderer: () => undefined,
		onRenderError: () => {},
		imageLinks: () => undefined,
		audioFile: () => undefined,
		skillPath: () => undefined,
		actions: () => false,
		hour12: () => undefined,
		promptZones: () => false,
		magicKeywords: () => [],
		onUserAction: () => {},
		tangents: { focused: () => undefined, act: () => {}, copy: copied },
		obfuscator: () => obfuscator,
	};
}

interface Shown {
	/** The Markdown Tern gets, with its marks. */
	readonly markdown: string;
	readonly marks: readonly TspSpan[];
	/** The spans of the text rows Tern gets. */
	readonly rows: string;
	readonly terminal: string;
}

/** `act` is sent to the surface before it is read. */
function show(view: () => JSXNode, act?: string): Shown {
	return createRoot(dispose => {
		try {
			const resolved = resolveChildren(view) as () => readonly UiNode[];
			if (act) resolved()[0]!.handlers.onAction?.(act, { type: "action", key: "", act, mods: [] } as never);
			const nodes = resolved();
			const rows: string[] = [];
			const markdown: string[] = [];
			const marks: TspSpan[] = [];
			const walk = (node: UiNode): void => {
				const { spans } = node.props() as { spans?: readonly TspSpan[] };
				if (Array.isArray(spans)) rows.push(spans.map(span => span.t).join(""));
				if (node.kind === "md") {
					const props = node.props() as { text?: string; marks?: readonly TspSpan[] };
					const text = props.text ?? "";
					for (const mark of props.marks ?? []) expect(text.slice(mark.from, mark.to)).toBe(mark.t);
					markdown.push(text);
					marks.push(...(props.marks ?? []));
				}
				node.children().forEach(walk);
			};
			nodes.forEach(walk);
			return {
				markdown: markdown.join("\n"),
				marks,
				rows: rows.join("\n"),
				terminal: nodes.map(node => nodeText(node, 100)).join("\n"),
			};
		} finally {
			dispose();
		}
	});
}

function face(message: object, obfuscator?: SecretObfuscator, act?: string): Shown {
	const shown = messageFace({ timestamp: 1, ...message } as AgentMessage, env(obfuscator));
	if (!shown) throw new Error("Expected a face");
	return show(() => shown.face(), act);
}

const custom = (customType: string, extra: object = {}): object => ({
	role: "custom",
	customType,
	content: TEXT,
	display: true,
	...extra,
});

const SURFACES: Readonly<Record<string, (obfuscator?: SecretObfuscator, text?: string) => Shown>> = {
	"a branch summary": (secret, text = TEXT) => face({ role: "branchSummary", summary: text, fromId: "a" }, secret),
	"a compaction summary": (secret, text = TEXT) =>
		face({ role: "compactionSummary", summary: text, tokensBefore: 10 }, secret),
	"a handoff": (secret, text = TEXT) => face(custom("handoff", { content: text }), secret),
	"a subagent's shared context": (secret, text = TEXT) =>
		show(() => <SharedContextBlock context={text} expanded={() => true} obfuscator={() => secret} />),
	"a guest's prompt": (secret, text = TEXT) =>
		face(custom("collab-prompt", { content: text, details: { from: "ana" } }), secret),
	"a custom message card": (secret, text = TEXT) => face(custom("note", { content: text }), secret),
	"a hook message card": (secret, text = TEXT) => face(custom("note", { content: text, role: "hookMessage" }), secret),
	"a message from another agent": (secret, text = TEXT) =>
		face(custom("irc:incoming", { details: { from: "Ana", message: text } }), secret),
	"a parent's message": (secret, text = TEXT) =>
		face({ role: "user", content: text, parentIrc: { from: "Main", body: text } }, secret),
	"a tangent's report": (secret, text = TEXT) =>
		face(custom(TAN_RESULT_MESSAGE_TYPE, { details: { agentId: "Tan", report: text } }), secret),
};

/** Drawn as the message's source lines in a terminal, or not at all: only Tern renders its Markdown. */
const PLAIN_IN_TERMINAL: Readonly<Record<string, true>> = {
	"a message from another agent": true,
	"a parent's message": true,
	"a tangent's report": true,
};

describe("secret placeholders in the transcript", () => {
	for (const [name, render] of Object.entries(SURFACES)) {
		it(`show as named secrets beside real math in ${name}`, () => {
			const { markdown, marks, terminal } = render(secrets);
			expect(marks.map(mark => mark.t)).toEqual([expect.stringContaining(LABEL)]);
			expect(markdown).toContain("$x^2$");
			expect(markdown).toContain("$$y^3$$");
			if (name !== "a tangent's report") expect(terminal).toContain(LABEL);
			if (!PLAIN_IN_TERMINAL[name]) for (const math of ["x²", "y³"]) expect(terminal).toContain(math);
			for (const text of [markdown, terminal]) {
				expect(text).not.toContain("STAGING");
				expect(text).not.toContain(VALUE);
			}
		});

		it(`show unnamed in ${name} where the session does not know them`, () => {
			const { markdown, marks, terminal } = render();
			expect(marks).toHaveLength(1);
			for (const text of [markdown, terminal]) expect(text).not.toMatch(/staging/i);
		});
	}

	const punctuated = new SecretObfuscator([], "K".repeat(43));
	const PUNCTUATED = punctuated.registerNamedSecret("prod._api_", VALUE);
	for (const [name, render] of Object.entries(SURFACES)) {
		it(`keep Markdown punctuation of a secret's name in ${name}`, () => {
			const { markdown, terminal } = render(punctuated, `Use ${PUNCTUATED}, *then* \`run ${PUNCTUATED}\`.`);
			expect(markdown.split("#prod._api_")).toHaveLength(3);
			if (name === "a tangent's report") return;
			expect(terminal.split("#prod._api_")).toHaveLength(3);
			if (!PLAIN_IN_TERMINAL[name]) expect(terminal).not.toContain("*then*");
		});

		it(`leave math that only resembles a secret as math in ${name}`, () => {
			const { markdown, marks } = render(secrets, `In $$2026$$, ${TOKEN}`);
			expect(markdown).toContain("In $$2026$$, ");
			expect(marks).toHaveLength(1);
		});
	}

	// Prompts stored without their structured parts, as a subagent's task is.
	const STORED_PROMPTS: Readonly<Record<string, (text: string) => Shown>> = {
		"a prompt": text => face({ role: "user", content: text, attribution: "agent" }, secrets),
		"a skill's draft": text =>
			face(custom(SKILL_PROMPT_MESSAGE_TYPE, { content: "Body", details: { name: "plan", prompt: text } }), secrets),
		"a history picker's prompt": text =>
			show(() => new TurnViews().blocks("a", [{ role: "user", content: text, timestamp: 1 }])),
	};
	for (const [name, render] of Object.entries(STORED_PROMPTS)) {
		it(`tell math from a secret in ${name} stored as text`, () => {
			const { markdown, marks } = render(`In $$2026$$, ${TOKEN}`);
			expect(markdown).toContain("In $$2026$$, ");
			expect(markdown).not.toContain("STAGING");
			expect(marks).toHaveLength(1);
		});
	}

	const line = `Log in with ${TOKEN}`;
	const TEXT_ROWS: Readonly<Record<string, () => Shown>> = {
		"an advisor note": () => face(custom("advisor", { details: { notes: [{ note: line }] } }), secrets),
		"a live delegation": () => face(custom("live-delegation", { content: line }), secrets),
		"a failed tangent": () =>
			face(custom(TAN_RESULT_MESSAGE_TYPE, { details: { agentId: "Tan", report: line, failed: true } }), secrets),
		"a folded tangent": () =>
			face(custom(TAN_RESULT_MESSAGE_TYPE, { details: { agentId: "Tan", report: line } }), secrets, "tan.fold=Tan"),
	};
	for (const [name, render] of Object.entries(TEXT_ROWS)) {
		it(`show as named secrets in ${name}`, () => {
			const { rows, terminal } = render();
			expect(rows).toContain(LABEL);
			for (const text of [rows, terminal]) expect(text).not.toContain("STAGING");
			// A terminal shows a tangent's outcome without its report.
			if (!name.endsWith("tangent")) expect(terminal).toContain(LABEL);
		});
	}

	it("copy a tangent's report as it was written", () => {
		face(custom(TAN_RESULT_MESSAGE_TYPE, { details: { agentId: "Tan", report: TEXT } }), secrets, "tan.copy=Tan");
		expect(copied).toHaveBeenCalledWith(TEXT);
	});

	it("show as named secrets in a finished job's recorded output", () => {
		const job = { id: "bg_1", type: "bash", status: "completed", label: "login", startTime: 1, endTime: 2 };
		const entry = { jobId: "bg_1", result: `Token: ${TOKEN}`, job } as unknown as AsyncResultEntry;
		const { terminal } = face(buildAsyncResultBatchMessage([entry])!, secrets);
		expect(terminal).toContain(LABEL);
		expect(terminal).not.toContain("STAGING");
	});
});
