/** @jsxImportSource @oh-my-pi/pi-tui */
/** A derived node: another node's kind, key and children under mapped props and its own handlers. */
import { expect, it } from "bun:test";
import { createRoot, derivedNode, resolveChildren, signal, UiNode } from "@oh-my-pi/pi-tui";

it("lays mapped props over the node and follows both the node and the mapping", () => {
	createRoot(dispose => {
		const tone = signal<"accent" | "muted">("accent");
		const mark = signal<"pick" | "drop" | undefined>(undefined);
		const card = resolveChildren(
			<card key="turn" role="app.turn" tone={tone}>
				<text text="hello" />
			</card>,
		)()[0]!;
		const view = derivedNode(card, props => (mark() ? { ...props, mark: mark() } : props));
		expect([view.kind, view.key()]).toEqual(["card", "turn"]);
		expect(view.children()).toBe(card.children());
		// Nothing to lay over: the node's own props, untouched.
		expect(view.props()).toBe(card.props());
		mark.set("pick");
		tone.set("muted");
		expect(view.props()).toEqual({ role: "app.turn", tone: "muted", mark: "pick" });
		// The node itself never carries the mark.
		expect(card.props()).toEqual({ role: "app.turn", tone: "muted" });
		dispose();
	});
});

it("keeps the node's handlers unless given its own", () => {
	createRoot(dispose => {
		const acts: string[] = [];
		const row = resolveChildren(<row onAction={act => acts.push(`row:${act}`)} />)()[0]!;
		const own = derivedNode(row, props => props, {
			handlers: {
				onAction: (act, event) => (act === "pick" ? acts.push("view:pick") : row.handlers.onAction?.(act, event)),
			},
		});
		const event = { type: "action", key: "", act: "pick", mods: [] } as const;
		derivedNode(row, props => props).handlers.onAction?.("pick", event);
		own.handlers.onAction?.("pick", event);
		own.handlers.onAction?.("copy", { ...event, act: "copy" });
		expect(acts).toEqual(["row:pick", "view:pick", "row:copy"]);
		dispose();
	});
});

it("snapshots static props but leaves event handlers local to each node", () => {
	const attrs = { text: "hello", hidden: undefined };
	const node = new UiNode("text", attrs);
	attrs.text = "changed";
	expect(node.props()).toEqual({ text: "hello" });
	node.handlers.onSelect ??= () => {};
	expect(new UiNode("text", attrs).handlers.onSelect).toBeUndefined();
});

it("keeps mutable textual children and custom toString lazy", () => {
	createRoot(dispose => {
		const parts = ["hello"];
		const arrNode = new UiNode("text", { children: parts });
		parts.push(" world");
		expect(arrNode.props()).toEqual({ text: "hello world" });

		let stringified = 0;
		const obj = {
			toString() {
				stringified++;
				return "custom";
			},
		};
		const objNode = new UiNode("text", { children: obj });
		expect(stringified).toBe(0);
		expect(objNode.props()).toEqual({ text: "custom" });
		expect(stringified).toBe(1);

		const maybe = signal<string | undefined>("override");
		const fallback = new UiNode("text", { text: maybe, children: "fallback" });
		expect(fallback.props()).toEqual({ text: "override" });
		maybe.set(undefined);
		expect(fallback.props()).toEqual({ text: "fallback" });
		dispose();
	});
});

it("never invokes a canvas paint callback while resolving other props", () => {
	createRoot(dispose => {
		const paint = () => {
			throw new Error("paint ran while resolving props");
		};
		const hidden = signal(false);
		const dynCanvas = new UiNode("canvas", { paint, hidden });
		expect(dynCanvas.props()).toEqual({ paint, hidden: false });
		hidden.set(true);
		expect(dynCanvas.props()).toEqual({ paint, hidden: true });
		dispose();
	});
});
