/** @jsxImportSource @oh-my-pi/pi-tui */
import {
	type FieldFrame,
	Form,
	FormModel,
	SelectField,
	SelectFieldModel,
	TextField,
	TextFieldModel,
} from "../../../src/ui/forms";
import { corpusSuite, type Driver, type Mounted } from "../setup/harness";

const ITEMS = (n: number) =>
	Array.from({ length: n }, (_, i) => ({
		value: `v${i}`,
		label: i === 2 ? "日本語のラベル" : `Option ${i}`,
		description: i % 2 ? `desc ${i} with a longer tail to wrap or truncate` : undefined,
	}));

/** Clicks address rows of the screen painted at width 40 (the old `routeMouse` coordinates). */
const click = (row: number) => (driver: Driver) => driver.mouse(row, 2, { button: "left", action: "press" }, 40);

function captureEvents() {
	const events: string[] = [];
	return { push: (event: string) => void events.push(event), take: () => events.splice(0) };
}

corpusSuite({
	dir: "forms/form-field",
	mount(caseName) {
		const field = new TextFieldModel();
		let frame: FieldFrame = {};
		const steps: Record<string, (driver: Driver) => void> = {};
		if (caseName === "all-slots-focused") {
			field.setValue("hello");
			field.setFocused(true);
			frame = {
				label: "Name",
				description: "Your full name, as it appears on the passport",
				details: [
					{ spans: [{ s: "accent", t: "detail one" }], wrap: true },
					{ spans: [{ t: "detail two   with tab" }], wrap: true },
				],
				previewLabel: "Preview:",
				preview: { spans: [{ t: "preview body" }], wrap: true },
				hint: "Enter to confirm · Esc to cancel",
				summary: [{ spans: [{ t: "summary row" }], wrap: true }],
				footer: { spans: [{ t: "footer text" }], wrap: true, pad: 1 },
				leadingSpace: true,
			};
			steps["error multi-line with tab"] = () => field.setError("Bad value:\nline two\twith tab");
			steps["long error (300 x)"] = () => field.setError("x".repeat(300));
			steps["error cleared"] = () => field.setError(undefined);
			steps.unfocused = () => field.setFocused(false);
			steps["paste 'pasted'"] = driver => driver.paste("pasted");
			steps["ignore tight layout"] = () => {};
		} else if (caseName === "minimal") {
			frame = { spaceBeforeControl: false, spaceAfterControl: false };
			steps["error 'oops'"] = () => field.setError("oops");
		} else if (caseName === "description-only") {
			frame = { description: "only description", previewLabel: "ignored without preview", hint: "", label: "" };
		} else if (caseName === "preview-without-preview-label") {
			frame = { label: "Label", preview: { spans: [{ t: "p" }], wrap: true } };
		}
		return { view: () => <TextField {...frame} model={field} />, steps };
	},
});

corpusSuite({
	dir: "forms/text-field",
	mount(caseName) {
		const { push, take } = captureEvents();
		if (caseName === "validated-token") {
			const field = new TextFieldModel({
				empty: "reject",
				validate: v => (v.startsWith("bad") ? `invalid: ${v}` : undefined),
				onSubmit: v => push(`submit ${JSON.stringify(v)}`),
				onCancel: () => push("cancel"),
				focused: true,
			});
			return {
				view: () => <TextField label="Token" prompt="Key: " promptStyle="dim" hint="type" model={field} />,
				events: take,
				steps: {
					"setValue 'bad again'": () => field.setValue("bad again"),
					"submit()": () => field.submit(),
					"setValue ''": () => field.setValue(""),
					"click row 3": click(3),
				},
			};
		}
		const field = new TextFieldModel({
			secret: true,
			initialValue: "s3cr3t",
			onSubmit: () => {
				push("submit (throws)");
				throw new Error("submit failed\nbadly");
			},
			onCancel: () => push("cancel"),
			focused: true,
		});
		return { view: () => <TextField model={field} />, events: take };
	},
});

corpusSuite({
	dir: "forms/select-field",
	mount(caseName): Mounted {
		const { push, take } = captureEvents();
		if (caseName === "with-preview") {
			let previewState = 0;
			const field = new SelectFieldModel({
				items: ITEMS(6),
				currentValue: "v2",
				maxVisible: 4,
				onSelectionChange: v => {
					previewState++;
					push(`selectionChange ${v}`);
				},
				onSubmit: v => {
					push(`submit ${v}`);
					if (v === "v4") throw new Error("cannot pick v4");
				},
				onCancel: () => push("cancel"),
			});
			return {
				view: () => (
					<SelectField
						label="Pick one"
						description="choose wisely"
						previewLabel="Preview:"
						preview={() => (field.selected(), { spans: [{ t: `preview #${previewState}` }] })}
						model={field}
					/>
				),
				events: take,
				steps: {
					"native select v1": driver => void driver.emit({ type: "select", key: "list", item: "v1" }),
					"click row 6": click(6),
				},
			};
		}
		const field = new SelectFieldModel({
			items: ITEMS(20),
			onSubmit: v => push(`submit ${v}`),
			onCancel: () => push("cancel"),
		});
		return {
			view: () => <SelectField label="Many" model={field} />,
			events: take,
			steps: { "native select v3": driver => void driver.emit({ type: "select", key: "", item: "v3" }) },
		};
	},
});

corpusSuite({
	dir: "forms/form",
	mount(caseName) {
		const { push, take } = captureEvents();
		if (caseName === "empty") {
			const model = new FormModel({ fields: [], onCancel: () => {} });
			return { view: () => <Form model={model} fields={[]} /> };
		}
		const [first, second] = ["First", "Second"].map(
			label =>
				new TextFieldModel({
					onSubmit: value => push(`submit ${label} ${JSON.stringify(value)}`),
					onCancel: () => push(`cancel ${label}`),
				}),
		);
		const model = new FormModel({
			fields: [first, second],
			onCancel: () => push("cancel form"),
			focused: true,
		});
		return {
			view: () => <Form model={model} fields={[{ label: "First" }, { label: "Second", description: "desc" }]} />,
			events: take,
			steps: {
				unfocused: () => model.setFocused(false),
				focused: () => model.setFocused(true),
				"paste 'pp'": driver => driver.paste("pp"),
				"click second field (row 8)": click(8),
				"click first field (row 2)": click(2),
			},
		};
	},
});
