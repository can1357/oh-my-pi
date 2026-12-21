import { describe, expect, it } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import { latexToUnicode } from "@oh-my-pi/pi-tui/text/latex";

const FG_RESET = "\x1b[39m";
const BG_RESET = "\x1b[49m";

function fg(color: string, format: "ansi-16m" | "ansi-256" = "ansi-16m"): string {
	return Bun.color(color, format) ?? "";
}

describe("latexToUnicode ANSI colors", () => {
	it("renders textcolor with CSS, xcolor models, and xcolor mixes", () => {
		expect(latexToUnicode(String.raw`\textcolor{red}{x}`)).toBe(`${fg("#ff0000")}x${FG_RESET}`);
		expect(latexToUnicode(String.raw`\textcolor[HTML]{C5FFD6}{x}`)).toBe(`${fg("#C5FFD6")}x${FG_RESET}`);
		expect(latexToUnicode(String.raw`\textcolor[RGB]{128,64,32}{x}`)).toBe(`${fg("rgb(128, 64, 32)")}x${FG_RESET}`);
		expect(latexToUnicode(String.raw`\textcolor{red!50!blue}{x}`)).toBe(`${fg("rgb(128, 0, 128)")}x${FG_RESET}`);
	});

	it("keeps color declarations scoped to their brace group", () => {
		expect(latexToUnicode(String.raw`{\color{red}a {\color{blue}b} c} d`)).toBe(
			`${fg("#ff0000")}a ${fg("#0000ff")}b${fg("#ff0000")} c${FG_RESET} d`,
		);
	});

	it("renders colorbox and fcolorbox with foreground and background resets", () => {
		const yellowBackground = fg("#ffff00").replace("\x1b[38;", "\x1b[48;");
		expect(latexToUnicode(String.raw`\colorbox{yellow}{x}`)).toBe(`${yellowBackground}x${BG_RESET}`);
		expect(latexToUnicode(String.raw`\fcolorbox{red}{yellow}{x}`)).toBe(
			`${fg("#ff0000")}[${FG_RESET}${yellowBackground}x${BG_RESET}${fg("#ff0000")}]${FG_RESET}`,
		);
	});

	it("uses 256-color ANSI when truecolor is unavailable", () => {
		expect(latexToUnicode(String.raw`\textcolor{#C5FFD6}{x}`, { trueColor: false })).toBe(
			`${fg("#C5FFD6", "ansi-256")}x${FG_RESET}`,
		);
	});

	it.each([
		[
			"keeps synthetic wrappers in the caller style across nested styles",
			String.raw`\textbf{\frac{\textit{ab}}{c}}`,
			"\x1b[1m(\x1b[3mab\x1b[23m)/c\x1b[22m",
		],
		[
			"keeps fallback script markers in the caller style across nested colors",
			String.raw`\textit{x^{\textcolor{red}{q}}}`,
			`\x1b[3mx^(${fg("#ff0000")}q${FG_RESET})\x1b[23m`,
		],
		[
			"preserves the active color while parsing optional arguments",
			String.raw`\color{red}\xrightarrow[n]{x}`,
			`${fg("#ff0000")}→ˣₙ${FG_RESET}`,
		],
		[
			"restores the active color after an environment body",
			String.raw`\begin{pmatrix}\color{red}a\end{pmatrix}b`,
			`(${fg("#ff0000")}a${FG_RESET})b`,
		],
		[
			"resets bold and italic inside textnormal",
			String.raw`\textbf{\textit{A\textnormal{B}C}}`,
			"\x1b[1m\x1b[3mA\x1b[22m\x1b[23mB\x1b[1m\x1b[3mC\x1b[22m\x1b[23m",
		],
		["leaves terminal fallbacks as plain text", String.raw`\texttt{x}\textsf{y}`, "xy"],
	] as const)("%s", (_name, input, expected) => {
		expect(latexToUnicode(input)).toBe(expected);
	});

	it("maps all supported text styles to terminal attributes", () => {
		for (const [command, on, off] of [
			["textbf", "\x1b[1m", "\x1b[22m"],
			["textit", "\x1b[3m", "\x1b[23m"],
			["textsl", "\x1b[3m", "\x1b[23m"],
			["emph", "\x1b[3m", "\x1b[23m"],
		]) {
			expect(latexToUnicode(`\\${command}{x}`)).toBe(`${on}x${off}`);
		}
	});

	it("reopens nested terminal styles after nested resets", () => {
		const rendered = latexToUnicode(String.raw`\textbf{outer \textbf{inner} outer}`);
		expect(stripVTControlCharacters(rendered)).toBe("outer inner outer");
		expect(rendered).toContain("\x1b[22m\x1b[1m outer");
	});

	it("keeps terminal attributes out of glyph transforms", () => {
		expect(latexToUnicode(String.raw`\hat{\textbf{x}}`)).toBe("\x1b[1mx̂\x1b[22m");
		expect(latexToUnicode(String.raw`\frac{\textbf{a}}{b}`)).toBe("\x1b[1ma\x1b[22m/b");
		expect(latexToUnicode(String.raw`\sqrt{\textbf{x}}`)).toBe("√\x1b[1mx\x1b[22m");
	});

	it("keeps synthetic wrapper glyphs at the caller style", () => {
		expect(latexToUnicode(String.raw`\boxed{\textcolor{red}{x}}`)).toBe(`[${fg("#ff0000")}x${FG_RESET}]`);
		expect(latexToUnicode(String.raw`\pmod{\textbf{x}}`)).toBe("(mod \x1b[1mx\x1b[22m)");
	});

	it("keeps fallback subscript glyphs at the script-site style", () => {
		expect(latexToUnicode(String.raw`x_{\textit{word}}`)).toBe("x_(\x1b[3mword\x1b[23m)");
	});

	it("cancels an enclosing terminal style for nested text overrides", () => {
		expect(latexToUnicode(String.raw`\textbf{A\textmd{B}C}`)).toBe("\x1b[1mA\x1b[22mB\x1b[1mC\x1b[22m");
		expect(latexToUnicode(String.raw`\textit{A\textup{B}C}`)).toBe("\x1b[3mA\x1b[23mB\x1b[3mC\x1b[23m");
	});
});

it("maps glyphs, scripts, fractions and operators", () => {
	expect(latexToUnicode(String.raw`\subseteqq \supseteqq \frac{1}{2} \alpha \leq \gamma`)).toBe("⫅ ⫆ ½ α ≤ γ");
	expect(latexToUnicode(String.raw`\sum_{i=1}^{n} i = \frac{n(n+1)}{2}`)).toBe("∑ᵢ₌₁ⁿ i = (n(n+1))/2");
	expect(latexToUnicode(String.raw`\mathbb{R}^n \to \mathbb{R}`)).toBe("ℝⁿ → ℝ");
	expect(latexToUnicode(String.raw`x' + f''(x) \not\in \sqrt[3]{x}`)).toBe("x′ + f″(x) ∉ ∛x");
});

describe("renderMathInText", () => {
	it("omits SGR 3 for italic commands when italics are disabled", () => {
		for (const cmd of ["\\emph{hi}", "\\textit{hi}", "\\textsl{hi}"]) {
			expect(latexToUnicode(cmd)).toContain("\x1b[3m");
			expect(latexToUnicode(cmd, { italics: false })).toBe("hi");
		}
	});
});
