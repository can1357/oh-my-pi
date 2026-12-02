/** @jsxImportSource @oh-my-pi/pi-tui */
/** The editable field the focused node's typing lands in, and how a program's edit reaches it. */
import { describe, expect, it } from "bun:test";
import { caretGlyphOf, createRoot, createSurface, resolveChildren, type UiEvent, type UiNode } from "@oh-my-pi/pi-tui";
import { paintNode } from "@oh-my-pi/pi-tui/term/paint";
import { corpusEnvironment } from "@oh-my-pi/pi-tui/testing/corpus";

/** `node`'s first descendant of `kind`. */
function find(node: UiNode, kind: string): UiNode {
	const stack = [node];
	for (let next = stack.pop(); next; next = stack.pop()) {
		if (next.kind === kind) return next;
		stack.push(...next.children().toReversed());
	}
	throw new Error(`no ${kind}`);
}

describe("surface.editableField", () => {
	it("is the focused editor or input itself", () => {
		createRoot(dispose => {
			const surface = createSurface(() => ({
				dock: (
					<col>
						<editor key="a" text="draft" cursor={2} />
						<input key="b" text="query" />
					</col>
				),
			}));
			const [dock] = surface.dock();
			const [a, b] = dock!.children();
			surface.focus(a!);
			expect(surface.editableField()?.node).toBe(a!);
			surface.focus(b!);
			const field = surface.editableField()!;
			expect(field.node).toBe(b!);
			expect([field.text(), field.cursor()]).toEqual(["query", 5]);
			surface.focus(null);
			expect(surface.editableField()).toBeNull();
			dispose();
		});
	});

	it("is the only editable field in the region of a focused container, however deep", () => {
		createRoot(dispose => {
			const surface = createSurface(() => ({
				dock: <col role="composer" />,
				layer: (
					<col role="dialog" onKey={() => true}>
						<text text="Name" />
						<row>
							<col>
								<input text="Ada" />
							</col>
						</row>
						<editor text="note" readonly />
					</col>
				),
			}));
			const [dialog] = surface.layer();
			surface.focus(dialog!);
			expect(surface.editableField()?.node).toBe(find(dialog!, "input"));
			// Asked for another node of the same region, it answers the same field.
			surface.focus(null);
			expect(surface.editableField(find(dialog!, "text"))?.node).toBe(find(dialog!, "input"));
			dispose();
		});
	});

	it("is the field beside a focused leaf, in a region that holds other fields too", () => {
		createRoot(dispose => {
			const surface = createSurface(() => ({
				dock: (
					<col>
						<editor key="composer" text="draft" />
						<col key="dialog">
							<input key="search" text="que" />
							<picker key="list" />
						</col>
					</col>
				),
			}));
			const [dock] = surface.dock();
			surface.focus(find(dock!, "picker"));
			expect(surface.editableField()?.node).toBe(find(dock!, "input"));
			dispose();
		});
	});

	it("is none when the focused region holds no editable field or several, or the node is not on the surface", () => {
		createRoot(dispose => {
			const surface = createSurface(() => ({
				dock: <col role="approval" />,
				layer: [
					<col key="two">
						<input text="a" />
						<editor text="b" />
					</col>,
					<col key="readonly">
						<editor text="c" readonly />
					</col>,
				],
			}));
			const [approval] = surface.dock();
			const [two, readonly] = surface.layer();
			for (const node of [approval!, two!, readonly!]) {
				surface.focus(node);
				expect(surface.editableField()).toBeNull();
			}
			const stray = resolveChildren(<input text="x" />)()[0]!;
			expect(surface.editableField(stray)).toBeNull();
			dispose();
		});
	});
});

describe("EditableField.replace", () => {
	it("delivers the edit a widget would emit, caret after the new text and length of the current one", () => {
		createRoot(dispose => {
			const edits: Extract<UiEvent, { type: "edit" }>[] = [];
			const surface = createSurface(() => ({
				layer: <input text="hello world" cursor={5} onEdit={edit => edits.push(edit)} />,
			}));
			const [input] = surface.layer();
			surface.focus(input!);
			const field = surface.editableField()!;
			expect(field.replace(5, 11, " there")).toBe(true);
			expect(edits).toEqual([{ type: "edit", key: "", from: 5, to: 11, text: " there", cursor: 11, len: 11 }]);
			dispose();
		});
	});

	it("bubbles to the container that applies the edits of a field it draws itself", () => {
		createRoot(dispose => {
			const seen: UiEvent[] = [];
			const surface = createSurface(() => ({
				layer: (
					<col onEvent={event => seen.push(event)}>
						<editor key="note" text="plan" />
					</col>
				),
			}));
			const [dialog] = surface.layer();
			surface.focus(dialog!);
			expect(surface.editableField()!.replace(4, 4, "!")).toBe(true);
			expect(seen).toMatchObject([{ type: "edit", key: "note", from: 4, to: 4, text: "!", cursor: 5, len: 4 }]);
			dispose();
		});
	});

	it("reports an edit nothing handled", () => {
		createRoot(dispose => {
			const surface = createSurface(() => ({ layer: <input text="x" /> }));
			const [input] = surface.layer();
			surface.focus(input!);
			expect(surface.editableField()!.replace(0, 1, "y")).toBe(false);
			dispose();
		});
	});
});

describe("EditableField.setCaretGlyph", () => {
	const paintedRow = (node: UiNode): string => paintNode(corpusEnvironment("dark"), node, 20).rows[0] ?? "";

	it("draws the glyph at the end of that field's text only, one field at a time, until cleared", () => {
		createRoot(dispose => {
			const surface = createSurface(() => ({
				layer: (
					<col>
						<input key="a" text="one" />
						<input key="b" text="two" />
					</col>
				),
			}));
			const [layer] = surface.layer();
			const nodes = layer!.children();
			const a = surface.editableField(nodes[0]!)!;
			const b = surface.editableField(nodes[1]!)!;
			a.setCaretGlyph("◉");
			expect(caretGlyphOf(nodes[0]!)).toBe("◉");
			expect(caretGlyphOf(nodes[1]!)).toBeUndefined();
			expect(paintedRow(nodes[0]!)).toContain("one◉");
			expect(paintedRow(nodes[1]!)).not.toContain("◉");
			b.setCaretGlyph("◉");
			expect(caretGlyphOf(nodes[0]!)).toBeUndefined();
			expect(paintedRow(nodes[1]!)).toContain("two◉");
			// Clearing a field that is not the one showing it leaves the glyph where it is.
			a.setCaretGlyph(undefined);
			expect(caretGlyphOf(nodes[1]!)).toBe("◉");
			b.setCaretGlyph(undefined);
			expect(caretGlyphOf()).toBeUndefined();
			expect(paintedRow(nodes[1]!)).not.toContain("◉");
			dispose();
		});
	});
});
