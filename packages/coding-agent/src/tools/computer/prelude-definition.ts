import computerCoreDescription from "../../prompts/tools/computer-core.md" with { type: "text" };
import computerDescription from "../../prompts/tools/computer.md" with { type: "text" };
import computerCoreDescription from "../../prompts/tools/computer-core.md" with { type: "text" };
// @ts-expect-error Bun imports this JavaScript source as text instead of evaluating its module shape.
import computerJavascript from "./prelude.js" with { type: "text" };
import computerPython from "./prelude.py" with { type: "text" };
import { withPreludeArguments } from "../prelude-arguments";
import { unknownOptionsMessage } from "./option-errors";

/** Static eval-facade assets loaded only when a kernel first requests computer preludes. */
export const computerPreludeAssets = {
	documentation: computerDescription,
	firstCallDocumentation: computerCoreDescription,
	javascript: withPreludeArguments(
		computerJavascript.replace(
			"/* COMPUTER_OPTION_VALIDATOR */",
			`const unknownOptionsMessage = ${unknownOptionsMessage.toString()};`,
		),
	),
	python: computerPython,
} as const;
