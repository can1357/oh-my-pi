import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { disposeAllVmContexts } from "@oh-my-pi/pi-coding-agent/eval/js/context-manager";
import { createBrowserPrelude } from "@oh-my-pi/pi-coding-agent/tools/browser";
import { releaseAllTabs } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools/index";
import { chromiumAvailable } from "./chromium-probe";

const CHROMIUM_AVAILABLE = await chromiumAvailable();
let tempDir = "";

const FORM_PAGE = `<!doctype html>
<script>
// Shows dd.mm.yyyy and submits ISO through a hidden input that follows its value a render later, as Stencil's
// duet-date-picker does; typing into the shown field does nothing to it.
class FakeDate extends HTMLElement {
	connectedCallback() {
		this.innerHTML = '<input class="shown" aria-label="Travel date"><input type="hidden" name="' + this.getAttribute("name") + '">';
	}
	get value() { return this.current ?? ""; }
	set value(next) {
		this.current = next;
		setTimeout(() => {
			this.querySelector("input[type=hidden]").value = next;
			const [year, month, day] = next.split("-");
			this.querySelector(".shown").value = day + "." + month + "." + year;
		}, 50);
	}
}
customElements.define("fake-date", FakeDate);
// The same picker with no value property: nothing outside its own UI reaches its hidden input.
class FakePicker extends HTMLElement {
	connectedCallback() {
		this.innerHTML = '<input class="shown" aria-label="Return date"><input type="hidden" name="' + this.getAttribute("name") + '">';
	}
}
customElements.define("fake-picker", FakePicker);
class StarRating extends HTMLElement {
	static formAssociated = true;
	constructor() { super(); this.attachInternals().setFormValue("4"); }
	get value() { return "4"; }
}
customElements.define("star-rating", StarRating);
</script>
<form id="booking" action="https://example.test/book" method="post">
	<label for="who">Name</label><input id="who" name="who" required value="Ada">
	<label>Password <input type="password" name="pw" value="secret"></label>
	<input name="email" type="email" aria-label="Email address">
	<input name="q" placeholder="Search term">
	<select name="size"><option value="s">Small</option><option value="m" selected>Medium</option></select>
	<fieldset><legend>Plan</legend>
		<label><input type="radio" name="plan" value="free" checked>Free</label>
		<label><input type="radio" name="plan" value="pro">Pro</label>
	</fieldset>
	<label><input type="checkbox" name="terms" value="yes"> I agree</label>
	<star-rating name="stars"></star-rating>
	<fake-date name="travel"></fake-date>
	<input type="hidden" name="csrf" value="tok123">
	<button type="submit"><svg viewBox="0 0 1 1"><title>arrow</title><path d="M0 0"/></svg> Book now</button>
	<button type="button">Cancel</button>
</form>
<form id="trip"><fake-picker name="back"></fake-picker></form>
<input id="loose" aria-label="Loose field">`;

function makeSession(): ToolSession {
	return {
		cwd: tempDir,
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated({
			"browser.webkit": false,
			"browser.enabled": true,
			"browser.headless": true,
			"browser.cmux": false,
			"browser.tern": false,
			"tools.maxTimeout": 0,
		}),
	};
}

/** Runs `code` in a fresh managed tab showing {@link FORM_PAGE}; returns its value and what the run printed. */
async function runOnFormPage<T>(code: string): Promise<{ value: T; printed: string }> {
	const session = makeSession();
	const prelude = createBrowserPrelude(session);
	let printed = "";
	const context = {
		session,
		toolCallId: `browser-${crypto.randomUUID()}`,
		print: (text: string) => {
			printed += text;
		},
	};
	const name = `forms-${crypto.randomUUID()}`;
	const invoke = (parameters: Record<string, unknown>) => prelude.invoke({ name, ...parameters }, context);
	await invoke({
		action: "open",
		url: `data:text/html,${encodeURIComponent(FORM_PAGE)}`,
	});
	try {
		const result = await invoke({ action: "run", code, timeout: 30 });
		const details = result.details;
		const value = (details && typeof details === "object" && "value" in details ? details.value : undefined) as T;
		return { value, printed };
	} finally {
		await invoke({ action: "close", kill: true }).catch(() => undefined);
	}
}

beforeAll(async () => {
	tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-browser-forms-"));
});

afterAll(async () => {
	await releaseAllTabs({ kill: true });
	await disposeAllVmContexts();
	if (tempDir) await fs.rm(tempDir, { recursive: true, force: true });
});

describe.skipIf(!CHROMIUM_AVAILABLE)("browser forms", () => {
	test("summarizes a form's fields, hidden inputs and submit buttons", async () => {
		const { value } = await runOnFormPage<{
			booking: unknown;
			all: { selector: string | null }[];
			byField: unknown;
		}>(`return { booking: await tab.form("#booking"), all: await tab.form(), byField: await tab.form("#who") };`);
		const booking = {
			selector: "#booking",
			action: "https://example.test/book",
			method: "post",
			fields: [
				{
					selector: "#who",
					name: "who",
					type: "text",
					label: "Name",
					value: "Ada",
					required: true,
				},
				{
					name: "pw",
					type: "password",
					label: "Password",
					value: "********",
					required: false,
				},
				{ name: "email", type: "email", label: "Email address", value: "" },
				{ name: "q", type: "text", label: "Search term", value: "" },
				{
					name: "size",
					type: "select-one",
					label: null,
					value: "m",
					options: [
						{ value: "s", label: "Small" },
						{ value: "m", label: "Medium" },
					],
				},
				{
					name: "plan",
					type: "radio",
					label: "Plan",
					value: "free",
					options: [
						{ value: "free", label: "Free" },
						{ value: "pro", label: "Pro" },
					],
				},
				{
					name: "terms",
					type: "checkbox",
					label: "I agree",
					value: "yes",
					checked: false,
				},
				{ name: "stars", type: "star-rating", value: "4" },
				{ name: null, type: "text", label: "Travel date", value: "" },
				{ name: "travel", type: "fake-date", value: "" },
			],
			hidden: [
				{ name: "travel", value: "" },
				{ name: "csrf", value: "tok123" },
			],
			submit: [{ selector: expect.any(String), text: "Book now" }],
		};
		expect(value.booking).toMatchObject(booking);
		// An element inside a form names that form.
		expect(value.byField).toMatchObject(booking);
		expect(value.all.map(summary => summary.selector)).toEqual(["#booking", "#trip", null]);
		expect(value.all[2]).toMatchObject({
			fields: [{ selector: "#loose", label: "Loose field" }],
			submit: [],
		});
	}, 60_000);

	test("sets a date picker's value when typing leaves its hidden input behind, and warns when it cannot", async () => {
		const { value, printed } = await runOnFormPage<Record<string, unknown>>(`
const plain = await tab.fill("#who", "Grace");
const filled = await tab.fill("fake-date .shown", "12.10.2026");
const travel = await tab.evaluate(() => document.querySelector("input[name=travel]").value);
const typed = await tab.type("fake-picker .shown", "12.10.2026");
const back = await tab.evaluate(() => document.querySelector("input[name=back]").value);
const handle = await tab.waitFor("fake-picker .shown");
const handleFilled = await handle.fill("13.10.2026");
return { plain, filled, travel, typed, back, handleFilled };`);
		expect(value).toMatchObject({ travel: "2026-10-12", back: "" });
		expect(value.plain).toBeUndefined();
		expect(value.filled).toBeUndefined();
		expect(value.typed).toEqual(expect.stringContaining('tab.type("fake-picker .shown")'));
		expect(value.typed).toEqual(expect.stringContaining('"back" of <fake-picker>'));
		expect(value.handleFilled).toEqual(expect.stringContaining("handle.fill(): the field shows the new text"));
		// The warning also prints at once, so code that ignores the result still shows it.
		expect(printed).toContain(String(value.typed));
	}, 60_000);

	test("sets a custom amount field's value to the number asked for, not the text its input formatted", async () => {
		const { value, printed } = await runOnFormPage<Record<string, string>>(`
await tab.evaluate(() => {
	customElements.define("fake-amount", class extends HTMLElement {
		connectedCallback() {
			this.innerHTML = '<input class="shown"><input type="hidden" name="amount">';
			const shown = this.firstChild;
			shown.addEventListener("input", () => {
				const [whole, cents] = shown.value.replaceAll(",", "").split(".");
				shown.value = Number(whole).toLocaleString("en-US") + (cents ? "." + cents.padEnd(2, "0") : cents === "" ? "." : "");
			});
		}
		get value() { return this.lastChild.value; }
		set value(next) { this.lastChild.value = next; }
	});
	document.querySelector("#trip").append(document.createElement("fake-amount"));
});
const submitted = () => tab.evaluate(() => new FormData(document.querySelector("#trip")).get("amount"));
await tab.fill("fake-amount .shown", "1234567");
const filled = await submitted();
// The field now holds the page's own separators, so what this leaves in it is no value anyone asked for.
const onto = await tab.type("fake-amount .shown", ".5").then(() => "", error => error.message);
const [shown, after] = [await tab.value("fake-amount .shown"), await submitted()];
await tab.evaluate(() => Object.defineProperty(document.querySelector("fake-amount"), "value", { get: () => "", set() {} }));
const stuck = await tab.fill("fake-amount .shown", "7654321");
return { filled, onto, shown, after, stuck };`);
		expect(value).toEqual({
			filled: "1234567",
			onto: expect.stringContaining("did not retain the requested value"),
			shown: "1,234,567.50",
			after: "1234567",
			stuck: expect.stringContaining("nothing the form submits changed"),
		});
		// Neither the notice nor the warning quotes a formatted value, which secret masking would not recognise.
		expect(printed).toContain(value.stuck);
		expect(printed).not.toMatch(/\d/);
	}, 60_000);
});
