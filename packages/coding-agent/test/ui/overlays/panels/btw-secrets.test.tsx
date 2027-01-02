/** @jsxImportSource @oh-my-pi/pi-tui */
/** Secret placeholders in a side question or its answer: shown as secrets on every /btw surface, never as math. */
import { describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { createRoot, type JSXNode, resolveChildren, type UiNode } from "@oh-my-pi/pi-tui";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import { type MessageFaceEnv, messageFace } from "../../../../src/modes/interactive/messages";
import type { BtwInjectState } from "../../../../src/modes/view-model/overlays/btw-inject";
import { SecretObfuscator } from "../../../../src/secrets/obfuscator";
import type { BtwHistoryRecord } from "../../../../src/session/btw-history-model";
import { BTW_INJECT_MESSAGE_TYPE } from "../../../../src/session/messages";
import { BtwAnswerBody } from "../../../../src/ui/overlays/panels/btw-answer";
import { BtwHistoryPanel } from "../../../../src/ui/overlays/panels/btw-history-panel";
import { BtwHistoryModel } from "../../../../src/ui/overlays/panels/btw-history-panel-model";
import { BtwPanel, BtwPanelState } from "../../../../src/ui/overlays/panels/btw-panel";
import { BtwCard, type SideTurnMeta } from "../../../../src/ui/transcript/btw-aside";
import "../../../../src/ui/styles/messages/index";
import { printRows } from "../../../../src/ui/print-rows";
import { nodeText } from "../../../helpers/btw-ui";

const VALUE = "invented-value-93";
const secrets = new SecretObfuscator([], "K".repeat(43));
const TOKEN = secrets.registerNamedSecret("staging", VALUE);
const obfuscator = () => secrets;
const LABEL = "#staging";

const record = (question: string, answer: string, patch: Partial<BtwHistoryRecord> = {}): BtwHistoryRecord => ({
	id: "r1",
	leafId: null,
	question,
	answer,
	status: "complete",
	createdAt: 1,
	updatedAt: 1,
	...patch,
});

interface Shown {
	/** Every string a surface hands to Tern: Markdown source, text and spans. */
	readonly native: string;
	readonly markdown: readonly { text: string; marks?: readonly TspSpan[] }[];
	readonly terminal: string;
}

function show(view: () => JSXNode): Shown {
	return createRoot(dispose => {
		try {
			const nodes = resolveChildren(view)() as readonly UiNode[];
			const terminal = nodes.map(node => nodeText(node, 160)).join("\n");
			const native: string[] = [];
			const markdown: Shown["markdown"][number][] = [];
			const walk = (node: UiNode): void => {
				const props = node.props() as { text?: string; spans?: TspSpan[]; label?: TspSpan[]; marks?: TspSpan[] };
				if (typeof props.text === "string") native.push(props.text);
				for (const spans of [props.spans, props.label])
					if (Array.isArray(spans)) native.push(spans.map(span => span.t).join(""));
				if (node.kind === "md") markdown.push({ text: props.text ?? "", marks: props.marks });
				node.children().forEach(walk);
			};
			nodes.forEach(walk);
			return { native: native.join("\n"), markdown, terminal };
		} finally {
			dispose();
		}
	});
}

/** `count` secrets show by name in Tern and in a terminal, and neither the token nor the value does. */
function expectMasked(shown: Shown, count: number): void {
	for (const text of [shown.native, shown.terminal]) {
		expect(text.split(LABEL).length - 1).toBe(count);
		expect(text).not.toContain("$$");
		expect(text).not.toContain("STAGING");
		expect(text).not.toContain(VALUE);
	}
}

const emptyHost = (inject?: BtwInjectState) => ({
	menu: () => [],
	injectState: () => inject,
	canSteer: () => false,
	canBranch: () => false,
	run: () => {},
});

const note = (value: BtwHistoryRecord, folded: boolean, inject?: BtwInjectState) =>
	show(() => (
		<BtwCard
			name="btw"
			record={() => value}
			folded={() => folded}
			foldKey={() => ""}
			host={emptyHost(inject)}
			obfuscator={obfuscator}
		/>
	));

const aside = (
	answer: string,
	folded: boolean,
	status: BtwHistoryRecord["status"] = "complete",
	question = `Check ${TOKEN}`,
) =>
	show(() => (
		<BtwCard
			name="aside"
			record={() => record(question, answer, { status })}
			turnMeta={() => new Map<number, SideTurnMeta>([[0, { delivery: "sent", autoSteer: true }]])}
			folded={() => folded}
			foldKey={() => ""}
			native={() => true}
			host={emptyHost()}
			obfuscator={obfuscator}
		/>
	));

describe("thinking in /btw", () => {
	const rows = (view: () => JSXNode) =>
		createRoot(dispose => {
			try {
				const nodes = resolveChildren(view)() as readonly UiNode[];
				return nodes.flatMap(node => printRows(() => node, 100));
			} finally {
				dispose();
			}
		});
	const value = record("Why?", "Because.", { thinking: `Weighing ${TOKEN}` });
	const display = (hidden: boolean) => ({ hidden: () => hidden, proseOnly: () => true, expanded: () => false });
	const card = (name: "aside" | "btw", hidden: boolean, turn = value) => (
		<BtwCard
			name={name}
			record={() => turn}
			folded={() => false}
			foldKey={() => ""}
			host={emptyHost()}
			obfuscator={obfuscator}
			thinking={display(hidden)}
		/>
	);
	const history = (hidden: boolean) => {
		const model = new BtwHistoryModel({
			records: [value],
			onClose: () => {},
			onCopy: () => {},
			onCancel: () => {},
			terminalRows: () => 40,
			obfuscator,
			thinking: display(hidden),
		});
		return <BtwHistoryPanel model={model} />;
	};
	const panel = (hidden: boolean) => {
		const state = new BtwPanelState();
		state.appendThinking(value.thinking!);
		state.setAnswer(value.answer);
		state.markComplete();
		return (
			<BtwPanel
				question="Why?"
				state={state}
				canFollowUp={() => false}
				obfuscator={obfuscator}
				thinking={display(hidden)}
			/>
		);
	};
	const surfaces: Record<string, (hidden: boolean) => JSXNode> = {
		aside: hidden => card("aside", hidden),
		btw: hidden => card("btw", hidden),
		history,
		panel,
	};

	for (const [name, view] of Object.entries(surfaces)) {
		it(`shows above the ${name} answer in the thinking color, secrets named, unless hidden`, () => {
			const shown = rows(() => view(false));
			const at = shown.findIndex(row => row.includes("Weighing"));
			expect(at).toBeGreaterThanOrEqual(0);
			expect(shown[at]).toContain(currentTheme().fg("thinkingText", "\0").split("\0")[0]!);
			expect(Bun.stripANSI(shown[at]!)).toContain(LABEL);
			expect(shown.findIndex(row => row.includes("Because."))).toBeGreaterThan(at);
			expect(rows(() => view(true)).join("\n")).not.toContain("Weighing");
		});
	}

	it("shows in a running card before any answer text", () => {
		const running = record("Why?", "", { thinking: "Weighing", status: "running" });
		expect(rows(() => card("aside", false, running)).join("\n")).toContain("Weighing");
	});
});

const answered = (text: string, stream = false) =>
	show(() => <BtwAnswerBody answer={text} inject={undefined} stream={stream} obfuscator={obfuscator} />);

describe("secret placeholders in /btw", () => {
	it("show as secrets in the history sheet: topics, question, follow-up, answer and steer", () => {
		const topic = record(`Use ${TOKEN}`, `Using ${TOKEN} now.`, {
			followUps: [
				{
					question: `Still ${TOKEN}?`,
					answer: `Yes.\n<inject>Log in with ${TOKEN}</inject>`,
					status: "complete",
					createdAt: 2,
					updatedAt: 2,
				},
			],
		});
		const model = new BtwHistoryModel({
			records: [topic, { ...topic, id: "r2" }],
			onClose: () => {},
			onCopy: () => {},
			onCancel: () => {},
			terminalRows: () => 60,
			inject: { state: (_record, turn) => (turn === 1 ? "sent" : undefined), canSend: () => false, send: () => {} },
			obfuscator,
		});
		// Two topics in the list, then the thread's question, answer, follow-up and steer.
		expectMasked(
			show(() => <BtwHistoryPanel model={model} />),
			6,
		);
	});

	it("show as secrets in the inline panel's head and answer", () => {
		const state = new BtwPanelState();
		state.setAnswer(`Using ${TOKEN} now.`);
		state.markComplete();
		expectMasked(
			show(() => (
				<BtwPanel
					question={`Log in with ${TOKEN}`}
					state={state}
					canFollowUp={() => false}
					obfuscator={obfuscator}
				/>
			)),
			2,
		);
	});

	it("show as secrets in a note, open and folded, with its steer", () => {
		const value = record(`Check ${TOKEN}`, `Using ${TOKEN}.\n<inject>Log in with ${TOKEN}</inject>`);
		expectMasked(note(value, false, "sent"), 3);
		// Folded: the question and the distinct steer it passed on.
		expectMasked(note(value, true, "sent"), 2);
	});

	it("show as secrets in an aside card, open and folded, with its request", () => {
		const text = `<inject>Log in with ${TOKEN}</inject>\nUsing ${TOKEN}.`;
		expectMasked(aside(text, false), 3);
		expectMasked(aside(text, true), 2);
	});

	it("show as secrets in the request the main transcript got", () => {
		const message: AgentMessage = {
			role: "custom",
			customType: BTW_INJECT_MESSAGE_TYPE,
			content: `Log in with ${TOKEN}`,
			display: true,
			attribution: "user",
			timestamp: 1,
		};
		const face = messageFace(message, { obfuscator } as Partial<MessageFaceEnv> as MessageFaceEnv);
		expectMasked(
			show(() => face!.face()),
			1,
		);
	});

	it("are masked when this session cannot name them", () => {
		const shown = answered("Use $$STAGING_7KQ4M2XZ9ABC:M$$ now.");
		expect(shown.native).not.toContain("STAGING");
		expect(shown.terminal).not.toMatch(/STAGING|7KQ4M2XZ/);
		expect(shown.terminal).toContain("now.");
	});

	it("leave inline and display math beside them as math", () => {
		const shown = answered(`Take $x^2$ and ${TOKEN}, then $$y^3$$.\n\n$$\nz^4\n$$`);
		for (const math of ["$x^2$", "$$y^3$$", "$$\nz^4\n$$"]) expect(shown.markdown[0]!.text).toContain(math);
		for (const text of [LABEL, "x²", "y³", "z⁴"]) expect(shown.terminal).toContain(text);
	});

	it("are marked in place in a heading, list, table and code span", () => {
		const { markdown, terminal } = answered(
			`# Log in with ${TOKEN}\n\n- item ${TOKEN}\n\n| a | b |\n| - | - |\n| 1 | ${TOKEN} |\n\nRun \`login ${TOKEN}\`.`,
		);
		const { text, marks } = markdown[0]!;
		expect(marks).toHaveLength(4);
		for (const mark of marks!) expect(text.slice(mark.from, mark.to)).toBe(mark.t);
		expect(terminal.split(LABEL)).toHaveLength(5);
		expect(terminal).not.toContain("$$");
	});

	it("never show half-received while the answer streams", () => {
		for (let end = 1; end < TOKEN.length; end++)
			expect(answered(`Using ${TOKEN.slice(0, end)}`, true).markdown[0]!.text.trim()).toBe("Using");
		expectMasked(answered(`Using ${TOKEN}`, true), 1);
	});

	it("keep the dollars that end a finished part of an aside while its turn still runs", () => {
		for (const dollars of ["$", "$$"]) {
			const request = `Print the shell pid with echo ${dollars}`;
			for (const after of ["", "\nPassing that on"]) {
				const shown = aside(`<inject>${request}</inject>${after}`, false, "running");
				expect(shown.native.split("\n")).toContain(`→ ${request}`);
				expect(shown.terminal).toContain(`→ ${request}`);
			}
			// The prose before a block is finished once the block opens, and stays so when it closes.
			const prose = `The pid is ${dollars}`;
			for (const block of ["<inject>Print", "<inject>Print it</inject>", "<inject>Print it</inject>\n"])
				expect(aside(`${prose}\n${block}`, false, "running").markdown[0]!.text).toBe(prose);
		}
	});

	it("never show half-received in the part of an aside that still grows", () => {
		for (let end = 1; end < TOKEN.length; end++) {
			const part = TOKEN.slice(0, end);
			const request = aside(`Passing on.\n<inject>Log in with ${part}`, false, "running");
			expect(request.native.split("\n").map(line => line.trim())).toContain("→ Log in with");
			const prose = aside(`<inject>Log in</inject>\nUsing ${part}`, false, "running");
			expect(prose.markdown[0]!.text.trim()).toBe("Using");
		}
	});
});
