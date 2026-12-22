import { register } from "../../config/registry";

/** Only operator settings may authorize additional model calls. */
export const cfgAcpAsyncJobTurns = register({
	id: "acp.asyncJobTurns",
	type: "boolean",
	default: false,
});
