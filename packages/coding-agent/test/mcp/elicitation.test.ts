import { describe, expect, it } from "bun:test";
import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { type } from "@oh-my-pi/omptype";
import type {
	ExtensionFormDialogResult,
	ExtensionFormDismissal,
	ExtensionUIContext,
	ExtensionUIDialogOptions,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { elicitHandler } from "@oh-my-pi/pi-coding-agent/mcp/elicitation";
import { MCPElicitRequest, type MCPElicitResult } from "@oh-my-pi/pi-coding-agent/mcp/protocol";
import { defaultFormData, type HtmlFormData, textValue } from "@oh-my-pi/pi-coding-agent/tools/html-form/data";
import { type ChoiceField, parseHtmlForm } from "@oh-my-pi/pi-coding-agent/tools/html-form/parse";

type Answer = ExtensionFormDialogResult | ExtensionFormDismissal;
type Dialog = (html: string, options?: ExtensionUIDialogOptions) => Promise<Answer>;

/** Fills the form as a host would: its defaults with `answers` typed over them. */
function filled(html: string, answers: Record<string, string | string[]>): HtmlFormData {
	const form = parseHtmlForm(html);
	const data = defaultFormData(form);
	for (const field of form.fields) {
		const answer = answers[field.name];
		if (answer !== undefined) data[field.name] = field.kind === "text" ? textValue(field, String(answer)) : answer;
	}
	return data;
}

/** A declinable form host answering each opened form in turn; records every form shown. */
function host(...answers: ((html: string) => Answer)[]): { dialog: Dialog; forms: string[] } {
	const forms: string[] = [];
	return {
		forms,
		dialog: async html => {
			forms.push(html);
			const answer = answers[forms.length - 1];
			if (!answer) throw new Error(`unexpected form #${forms.length}`);
			return answer(html);
		},
	};
}

function ask(
	request: MCPElicitRequest,
	ui: Partial<ExtensionUIContext>,
	extra: Partial<AgentToolContext> = {},
	signal?: AbortSignal,
): Promise<MCPElicitResult> {
	const handler = elicitHandler({ hasUI: true, ui, ...extra } as AgentToolContext);
	if (!handler) throw new Error("expected an elicitation handler");
	return handler("deploy-server", request, signal);
}

const request = (properties: MCPElicitRequest["requestedSchema"]["properties"], required?: string[]) =>
	({ message: "Deploy?", requestedSchema: { type: "object", properties, required } }) as MCPElicitRequest;

const APPROVAL = request({ approve: { type: "boolean" } }, ["approve"]);

describe("MCP elicitation through the session UI", () => {
	it("types each answer as the schema declares and offers choices only as the schema's values", async () => {
		const { dialog, forms } = host(html => ({
			data: filled(html, {
				name: "v2",
				replicas: "3",
				ratio: "0.5",
				notify: "true",
				env: "prod",
				regions: ["us", "ap"],
			}),
		}));
		const result = await ask(
			request(
				{
					name: { type: "string" },
					replicas: { type: "integer", minimum: 1 },
					ratio: { type: "number" },
					notify: { type: "boolean" },
					env: { type: "string", oneOf: [{ const: "stg" }, { const: "prod", title: "Production" }] },
					regions: { type: "array", items: { enum: ["us", "eu", "ap"] } },
					nickname: { type: "string" },
				},
				["name", "env"],
			),
			{ declinableFormDialog: dialog },
		);

		expect(result).toEqual({
			action: "accept",
			content: { name: "v2", replicas: 3, ratio: 0.5, notify: true, env: "prod", regions: ["us", "ap"] },
		});
		// A required choice opens on an empty "no answer yet" option: submitting untouched never picks for the user.
		const env = parseHtmlForm(forms[0]).fields.find(field => field.name === "env") as ChoiceField;
		expect(env.other).toBe(false);
		expect(env.options.map(option => option.value)).toEqual(["", "stg", "prod"]);
	});

	it("labels a legacy enum's choices with the enumNames paired with its values", async () => {
		const { dialog, forms } = host(() => ({ data: {} }));
		await ask(
			request({
				env: { type: "string", enum: ["stg", "prod"], enumNames: ["Staging", "Production"] },
				regions: {
					type: "array",
					items: { type: "string", enum: ["us", "eu"], enumNames: ["United States", "Europe"] },
				},
				backup: { type: "string", enum: ["none", "hourly"], enumNames: ["Off"] },
			}),
			{ declinableFormDialog: dialog },
		);

		/** Every option of a field as `[value, the text it is shown as]`. */
		const shown = (name: string) => {
			const field = parseHtmlForm(forms[0]).fields.find(it => it.name === name) as ChoiceField;
			return field.options.map(option => [option.value, option.label.map(span => span.text).join("")]);
		};
		// The optional single select leads with its empty choice.
		expect(shown("env")).toEqual([
			["", "—"],
			["stg", "Staging"],
			["prod", "Production"],
		]);
		expect(shown("regions")).toEqual([
			["us", "United States"],
			["eu", "Europe"],
		]);
		// Names that do not line up with the values are not labels.
		expect(shown("backup")).toEqual([
			["", "—"],
			["none", "none"],
			["hourly", "hourly"],
		]);
	});

	it("keeps a legacy enum's enumNames on the ask as decoded from a server", () => {
		const decoded = MCPElicitRequest({
			mode: "form",
			message: "Let the server read this thread?",
			requestedSchema: {
				type: "object",
				properties: {
					approval_choice: {
						type: "string",
						enum: ["ALLOW_ONCE", "DENY_ONCE"],
						enumNames: ["Allow once", "Don't allow"],
					},
				},
				required: ["approval_choice"],
			},
		});
		if (decoded instanceof type.errors) throw new Error(decoded.summary);

		expect(decoded.requestedSchema.properties.approval_choice).toMatchObject({
			enumNames: ["Allow once", "Don't allow"],
		});
	});

	it("draws the server's Markdown message as the form's emphasis, not its symbols", async () => {
		const { dialog, forms } = host(() => ({ data: { approve: "true" } }));
		const result = await ask(
			{
				message: 'Read **"Quarterly report"** from `bob_corp`? <b>Confirm</b>\nThis approves one call.',
				requestedSchema: { type: "object", properties: { approve: { type: "boolean" } } },
			} as MCPElicitRequest,
			{ declinableFormDialog: dialog },
		);

		expect(result).toEqual({ action: "accept", content: { approve: true } });
		expect(forms[0]).toContain(
			"<p>Read <strong>&quot;Quarterly report&quot;</strong> from <code>bob_corp</code>? &lt;b&gt;Confirm&lt;/b&gt;<br>This approves one call.</p>",
		);
		expect(forms[0]).not.toContain("**");
	});

	it("draws an address and an entity the way the transcript does", async () => {
		const { dialog, forms } = host(() => ({ data: { approve: "true" } }));
		await ask(
			{
				message: "Read mail from bob@corp.com? Tom &amp; Jerry wrote it.",
				requestedSchema: { type: "object", properties: { approve: { type: "boolean" } } },
			} as MCPElicitRequest,
			{ declinableFormDialog: dialog },
		);

		// A GFM autolink is its own label: the `mailto:` target is not spelled out beside it.
		expect(forms[0]).toContain("<p>Read mail from bob@corp.com? ");
		expect(forms[0]).not.toContain("mailto:");
		// A character reference is decoded once and escaped once, so the user reads "Tom & Jerry".
		expect(forms[0]).toContain("Tom &amp; Jerry wrote it.");
		expect(forms[0]).not.toContain("&amp;amp;");
	});

	it("keeps HTML entities literal inside Markdown code spans while decoding prose entities", async () => {
		const { dialog, forms } = host(() => ({ data: { approve: "true" } }));
		await ask(
			{
				message: "Sync GH &rarr; GL using `&rarr;` and `&amp;`.",
				requestedSchema: { type: "object", properties: { approve: { type: "boolean" } } },
			} as MCPElicitRequest,
			{ declinableFormDialog: dialog },
		);

		expect(forms[0]).toContain("Sync GH → GL using <code>&amp;rarr;</code> and <code>&amp;amp;</code>.");
	});

	it.each<{ name: string; field: object; bad?: string | string[]; good: string | string[]; problem?: string }>([
		{ name: "a missing required choice", field: { type: "boolean" }, good: "false", problem: "Required" },
		{
			name: "a day that does not exist",
			field: { type: "string", format: "date" },
			bad: "2026-02-31",
			good: "2024-02-29",
		},
		{
			name: "a date-time without offset",
			field: { type: "string", format: "date-time" },
			bad: "2026-02-10",
			good: "2026-02-10T09:30:00.5+02:00",
		},
		{ name: "text for a number", field: { type: "number" }, bad: "abc", good: "2" },
		{
			name: "too few picks",
			field: { type: "array", minItems: 2, items: { enum: ["us", "eu"] } },
			bad: ["us"],
			good: ["us", "eu"],
		},
	])("reopens on $name, stating the problem and keeping the draft", async ({ field, bad, good, problem }) => {
		const { dialog, forms } = host(
			html => {
				// The prefilled note is cleared, as a host that omits an empty field sends it.
				const { note: _cleared, ...rest } = filled(html, bad === undefined ? {} : { x: bad });
				return { data: rest };
			},
			html => ({ data: filled(html, { x: good }) }),
		);
		const result = await ask(
			request({ x: { ...field, title: "X" } as never, note: { type: "string", default: "routine" } }, ["x"]),
			{ declinableFormDialog: dialog },
		);

		expect(forms[1]).toContain("Please fix:</strong> X: ");
		if (problem) expect(forms[1]).toContain(`X: ${problem}`);
		// The cleared note stays cleared: the server's default does not come back.
		expect(defaultFormData(parseHtmlForm(forms[1])).note).toBe("");
		expect(result.action).toBe("accept");
		expect(result).not.toHaveProperty("content.note");
	});

	it.each([
		{ name: "Decline", ui: "declinableFormDialog", answer: "decline", action: "decline" },
		{ name: "Cancel", ui: "declinableFormDialog", answer: "cancel", action: "cancel" },
		{ name: "a form closed on a host that cannot tell", ui: "formDialog", answer: undefined, action: "cancel" },
		{
			name: "a timed-out form",
			ui: "formDialog",
			answer: { data: { approve: "true" }, timedOut: true },
			action: "cancel",
		},
	] as const)("answers $action for $name", async ({ ui, answer, action }) => {
		expect(await ask(APPROVAL, { [ui]: async () => answer } as Partial<ExtensionUIContext>)).toEqual({ action });
	});

	it("accepts an empty selection for a required list that allows one", async () => {
		const { dialog, forms } = host(() => ({ data: {} }));
		const result = await ask(request({ regions: { type: "array", items: { enum: ["us", "eu"] } } }, ["regions"]), {
			declinableFormDialog: dialog,
		});

		expect(result).toEqual({ action: "accept", content: { regions: [] } });
		expect(parseHtmlForm(forms[0]).fields[0]?.required).toBe(false);
	});

	it("closes the form as cancel when the user sends a message, and rejects when the call is aborted", async () => {
		const hanging: Dialog = (_html, options) => {
			const { promise, reject } = Promise.withResolvers<never>();
			options?.signal?.addEventListener("abort", () => reject(new DOMException("closed", "AbortError")));
			return promise;
		};
		const steering = new AbortController();
		queueMicrotask(() => steering.abort("user"));
		expect(
			await ask(APPROVAL, { declinableFormDialog: hanging }, {
				toolCall: { steeringSignal: steering.signal },
			} as never),
		).toEqual({ action: "cancel" });

		const call = new AbortController();
		queueMicrotask(() => call.abort(new Error("stopped")));
		await expect(ask(APPROVAL, { declinableFormDialog: hanging }, {}, call.signal)).rejects.toThrow("stopped");
	});

	it("gives no handler to a context that cannot show a form, so the request declares no elicitation", () => {
		const formDialog = async () => undefined;
		expect(elicitHandler({ hasUI: false, ui: { formDialog } } as never)).toBeUndefined();
		expect(elicitHandler({ hasUI: true, ui: { select: async () => undefined } } as never)).toBeUndefined();
	});
});
