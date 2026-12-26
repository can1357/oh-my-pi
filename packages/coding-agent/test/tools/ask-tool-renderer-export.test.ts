import { expect, it } from "bun:test";
import * as PiCodingAgent from "@oh-my-pi/pi-coding-agent";
import { askPresenter } from "../../src/ui/tools/ask";

// #12680: extensions shadowing the built-in ask tool reach its presenter through pi.pi, the root barrel.
it("re-exports askPresenter from the root barrel (#12680)", () => {
	expect((PiCodingAgent as Record<string, unknown>).askPresenter).toBe(askPresenter);
});
