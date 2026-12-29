import { PLAN_APPROVAL_ENTRY } from "../plan-mode/plan-approval";
import { ASK_CONSENT_ENTRY } from "../tools/details/ask";
import { PARENT_REQUEST_ENTRY } from "./parent-request";

/**
 * Throws when an extension writes a custom entry the tool guard reads as what the user asked for or the parent agent sent:
 * only the harness records those.
 */
export function assertExtensionEntryType(customType: string): void {
	if (customType === ASK_CONSENT_ENTRY || customType === PARENT_REQUEST_ENTRY || customType === PLAN_APPROVAL_ENTRY) {
		throw new Error(`Custom entry type "${customType}" is reserved`);
	}
}
