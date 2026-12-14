import { describe, expect, it } from "bun:test";
import { builtinThemes, createTheme } from "@oh-my-pi/pi-tui/theme/index";
import { thinkingStyleTokens } from "../../../../src/ui/styles/messages/thinking-faint";

const dark = createTheme(builtinThemes().dark!);
const light = createTheme(builtinThemes().light!);

describe("thinking faint style tokens", () => {
	it("adds faint only on dark themes when opted in", () => {
		expect(thinkingStyleTokens(dark, true)).toBe("thinkingText em faint");
		expect(thinkingStyleTokens(dark, false)).toBe("thinkingText em");
		expect(thinkingStyleTokens(light, true)).toBe("thinkingText em");
		expect(thinkingStyleTokens(light, false)).toBe("thinkingText em");
	});
});
