import { expect, it } from "bun:test";
import { filterCleanMentions } from "@oh-my-pi/pi-mnemopi/core/annotations";

it("filters noisy mentions and short facts", () => {
	expect(filterCleanMentions([{ value: "Alice" }, { value: "assistant" }, { value: "Project Alice" }])).toEqual([
		{ value: "Alice" },
	]);
});
