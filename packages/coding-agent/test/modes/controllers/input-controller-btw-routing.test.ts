import { describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { BtwSpanMessage } from "@oh-my-pi/pi-coding-agent/modes/controllers/btw-controller";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { SecretObfuscator } from "../../../src/secrets/obfuscator";
import { createInputContext, submitDraft } from "../../helpers/tcodingagen16";

/** An editor wired for Enter while main streams, with `steeringTarget` set and the /btw side taking `takes`. */
function streaming(
	target: "steer" | "aside",
	{ takes = true, obfuscator }: { takes?: boolean; obfuscator?: SecretObfuscator } = {},
) {
	const askBtwWhileWorking = vi.fn(async (_message: BtwSpanMessage) => takes);
	const t = createInputContext({
		ctx: { settings: Settings.isolated({ steeringTarget: target }), askBtwWhileWorking },
		session: { isStreaming: true, obfuscator },
	});
	new InputController(t.ctx).setupEditorSubmitHandler();
	const submit = async (text: string) => {
		t.editor.setText(text);
		await submitDraft(t.editor, text);
	};
	return { ...t, askBtwWhileWorking, submit };
}

describe("Enter while main works", () => {
	it("with aside, hands a plain message to the side conversation as typed, and main gets nothing", async () => {
		const t = streaming("aside");
		await t.submit("also add new arrivals");
		expect(t.askBtwWhileWorking).toHaveBeenCalledTimes(1);
		expect(t.askBtwWhileWorking.mock.calls[0]![0]).toMatchObject({
			question: "also add new arrivals",
			draft: { text: "also add new arrivals" },
		});
		expect(t.session.prompt).not.toHaveBeenCalled();
	});

	it("with aside, keeps math and masks secrets in the side question", async () => {
		const secrets = new SecretObfuscator([], "K".repeat(43));
		const token = secrets.registerNamedSecret("staging", "invented-value-57");
		const t = streaming("aside", { obfuscator: secrets });
		await t.submit("In $$2026$$ use invented-value-57");
		expect(t.askBtwWhileWorking.mock.calls[0]![0]).toMatchObject({ question: `In $$2026$$ use ${token}` });
	});

	it("steers as before with steer, for slash input, and when no side turn took the message", async () => {
		for (const [t, text] of [
			[streaming("steer"), "also add new arrivals"],
			[streaming("aside"), "/unknown thing"],
			[streaming("aside", { takes: false }), "also add new arrivals"],
		] as const) {
			await t.submit(text);
			expect(t.session.prompt).toHaveBeenCalledTimes(1);
			expect(t.session.prompt.mock.calls[0]![1]).toMatchObject({ streamingBehavior: "steer" });
		}
	});
});
