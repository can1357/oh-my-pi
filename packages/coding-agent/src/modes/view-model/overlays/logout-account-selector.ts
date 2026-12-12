export type LogoutAccountAction = "sign-out-local" | "disconnect";

export interface LogoutAccount {
	credentialId: number;
	provider: string;
	label: string;
	detail: string;
	type: "api_key" | "oauth";
	active: boolean;
	connection?: {
		/** Absent when this client cannot perform the remote disconnect (e.g. a broker-held Kilo grant) and only local sign-out plus Manage remain. */
		disconnectLabel?: string;
		manage?: { label: string; url: string };
	};
}
