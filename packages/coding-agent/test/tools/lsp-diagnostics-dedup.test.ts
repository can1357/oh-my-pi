import { describe, expect, it } from "bun:test";
import type { FileDiagnosticsResult } from "@oh-my-pi/pi-coding-agent/tools/details/lsp";
import { DiagnosticsLedger, diagnosticIdentity } from "@oh-my-pi/pi-coding-agent/lsp/diagnostics-ledger";

const FILE_A = "/repo/src/a.ts";
const FILE_B = "/repo/src/b.ts";
const TYPE_ERROR = 'src/a.ts:12:5 [error] pyright: Type "str" is not assignable (reportAssignmentType)';
const TYPE_ERROR_SHIFTED = 'src/a.ts:48:19 [error] pyright: Type "str" is not assignable (reportAssignmentType)';
const PRIVATE_IMPORT = 'src/a.ts:20:7 [warning] pyright: "device" is not exported (reportPrivateImportUsage)';
const PRIVATE_IMPORT_SHIFTED = 'src/a.ts:58:11 [warning] pyright: "device" is not exported (reportPrivateImportUsage)';
const NEW_ERROR = 'src/a.ts:60:3 [error] pyright: Cannot access attribute "missing" (reportAttributeAccessIssue)';

function makeDiagnostics(messages: string[]): FileDiagnosticsResult {
	const errored = messages.some(message => message.includes("[error]"));
	return { server: "pyright", messages, summary: `${messages.length} diagnostic(s)`, errored };
}

describe("DiagnosticsLedger", () => {
	it("passes the first reduce through and fully suppresses an identical second one", () => {
		const ledger = new DiagnosticsLedger();
		const first = makeDiagnostics([TYPE_ERROR, PRIVATE_IMPORT]);
		expect(ledger.reduce(FILE_A, first)).toBe(first);
		expect(ledger.reduce(FILE_A, makeDiagnostics([TYPE_ERROR, PRIVATE_IMPORT]))).toEqual({
			server: "pyright",
			messages: [],
			summary: "no issues",
			errored: false,
		});
	});

	it("returns only genuinely new messages (ignoring position shifts) and recomputes summary state", () => {
		const ledger = new DiagnosticsLedger();
		ledger.reduce(FILE_A, makeDiagnostics([TYPE_ERROR, PRIVATE_IMPORT]));
		const reduced = ledger.reduce(FILE_A, makeDiagnostics([TYPE_ERROR_SHIFTED, PRIVATE_IMPORT_SHIFTED, NEW_ERROR]));
		expect(reduced).toEqual({ server: "pyright", messages: [NEW_ERROR], summary: "1 error(s)", errored: true });
	});

	it("re-surfaces a diagnostic after it was removed and tracks files independently", () => {
		const ledger = new DiagnosticsLedger();
		ledger.reduce(FILE_A, makeDiagnostics([TYPE_ERROR]));
		expect(ledger.reduce(FILE_B, makeDiagnostics([TYPE_ERROR])).messages).toEqual([TYPE_ERROR]);
		ledger.reduce(FILE_A, makeDiagnostics([]));
		expect(ledger.reduce(FILE_A, makeDiagnostics([TYPE_ERROR])).messages).toEqual([TYPE_ERROR]);
	});
});

it("diagnosticIdentity strips path, line, and column while keeping severity and code distinct", () => {
	const base = diagnosticIdentity("fixtures/pkg:2/example.ts:12:5 [error] pyright: Broken import (E1)");
	expect(base).toBe("[error] pyright: Broken import (E1)");
	expect(diagnosticIdentity("fixtures/pkg:2/example.ts:99:27 [error] pyright: Broken import (E1)")).toBe(base);
	expect(diagnosticIdentity("src/a.ts:1:1 [warning] pyright: Broken import (E1)")).not.toBe(base);
	expect(diagnosticIdentity("src/a.ts:1:1 [error] pyright: Broken import (E2)")).not.toBe(base);
	// An unparseable prefix keeps the full message.
	expect(diagnosticIdentity("pyright: Broken import (E1)")).toBe("pyright: Broken import (E1)");
});
