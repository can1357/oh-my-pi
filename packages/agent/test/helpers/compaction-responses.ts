import { sse } from "../../../ai/test/helpers/tai10-copilot";

export function compactionEvents(
	item: Record<string, unknown> | string = "enc",
	usage: Record<string, unknown> = { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
	doneType = "response.completed",
): Array<Record<string, unknown>> {
	const compactionItem = typeof item === "string" ? { type: "compaction", encrypted_content: item } : item;
	return [
		{ type: "response.output_item.done", output_index: 0, item: compactionItem },
		{ type: doneType, response: { id: `response-${String(compactionItem.encrypted_content)}`, usage } },
	];
}

export function compactionSse(item?: Record<string, unknown> | string, usage?: Record<string, unknown>): Response {
	return sse(compactionEvents(item, usage));
}

export function v1Response(encryptedContent = "enc"): Response {
	return Response.json({ output: [{ type: "compaction", encrypted_content: encryptedContent }] });
}
