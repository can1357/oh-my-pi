/** @jsxImportSource @oh-my-pi/pi-tui */
import { signal, type UiNode } from "@oh-my-pi/pi-tui";
import { ToolActivity, TranscriptBlocks } from "../../../../src/ui/transcript/messages/panel";
import { screenSuite, single } from "./harness";

screenSuite("container", () => {
	const visible = signal(true);
	const block = (text: string): UiNode => single(<text spans={[{ t: text }]} wrap="word" />);
	const blocks = [
		block("first block"),
		single(<ToolActivity visible={visible}>{block("tool activity")}</ToolActivity>),
		block("third\nblock with 日本語"),
		block("late"),
		block("inserted"),
	];
	const shown = signal<readonly UiNode[]>(blocks.slice(0, 3));
	return {
		node: single(<TranscriptBlocks>{() => shown()}</TranscriptBlocks>),
		apply(label) {
			const list = [...shown()];
			if (label === "tool activity hidden") visible.set(false);
			else if (label === "tool activity shown") visible.set(true);
			else if (label === "late block added while hidden") shown.set([...list, blocks[3]!]);
			else if (label === "inserted at 1") shown.set([list[0]!, blocks[4]!, ...list.slice(1)]);
			else if (label === "third removed") shown.set(list.filter(b => b !== blocks[2]));
			else if (label === "first removed") shown.set(list.filter(b => b !== blocks[0]));
			else throw new Error(`unknown stage ${label}`);
		},
	};
});
