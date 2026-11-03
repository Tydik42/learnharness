export const CODEX_CLI_PROVIDER = "codex-cli";
/** Tested protocol floor: canonical dynamic tools and thread/inject_items. */
export const CODEX_CLI_MINIMUM_VERSION = "0.166.0";

export interface CodexCliStatus {
	state: "ready" | "not-found" | "update-required" | "signed-out" | "api-key" | "error";
	version: string | null;
	minimumVersion: string;
	models: number;
	error?: string;
}
