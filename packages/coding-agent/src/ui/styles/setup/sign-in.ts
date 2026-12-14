/** Setup sign-in scene (`omp.setup.sign-in`): the provider sheet with intro and outcome, or the login dialog. */
import { type Block, defineRolePainter } from "@oh-my-pi/pi-tui/term/paint";
import { wrap } from "@oh-my-pi/pi-tui/text/width";
import { propsOf, roleOf } from "../panels/common";

/** One status line under the sheet. */
export interface SignInLine {
	readonly text: string;
	readonly color: string;
}

/** Terminal facts of the sign-in scene body. */
export type SignInTerm = {
	readonly role: "omp.setup.sign-in";
	readonly maxLines?: number;
	/** Show the intro over the sheet. */
	readonly intro: boolean;
	readonly lines: readonly SignInLine[];
};

const LIST_LEAD = "Pick a provider to sign in — you can connect more than one.";

/** Header rows of a standalone picker kept above a cut. */
const PICKER_HEAD_ROWS = 3;

defineRolePainter("col", "omp.setup.sign-in", (node, cx): Block => {
	const { term } = propsOf<{ term?: SignInTerm }>(node);
	const child = node.children()[0];
	if (!term || !child) return { rows: [] };
	const max = term.maxLines;
	if (roleOf(child) === "omp.login") return cx.paint(child, cx.width, max);
	const content = cx.paint(child, cx.width).rows;
	if (child.kind !== "col") {
		if (max === undefined || content.length <= max) return { rows: content };
		const head = max >= PICKER_HEAD_ROWS * 2 ? PICKER_HEAD_ROWS : 0;
		return { rows: [...content.slice(0, head), ...content.slice(content.length - (max - head))] };
	}
	const intro = term.intro ? [...wrap(cx.theme.fg("muted", LIST_LEAD), cx.width), ""] : [];
	const lines = term.lines.flatMap(line => wrap(cx.theme.fg(line.color, line.text), cx.width));
	const room = max === undefined ? content.length : Math.max(0, max - intro.length - lines.length);
	return { rows: [...intro, ...content.slice(0, room), ...lines] };
});
