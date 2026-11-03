/** Classify native errors without exposing upstream bodies, headers or paths. */
export function codexFailureMessage(value: unknown): string {
	const error = value && typeof value === "object" ? value as Record<string, unknown> : {};
	const hint = [error.code, error.message, error.additionalDetails].filter(v => typeof v === "string").join(" ");
	if (/context_length_exceeded|contextWindowExceeded|input exceeds the context window|maximum context length/i.test(hint)) {
		return "Codex context window exceeded. Compact the conversation before retrying.";
	}
	const messages: Record<string, string> = {
		contextWindowExceeded: "Codex context window exceeded. Compact the conversation before retrying.",
		usageLimitExceeded: "Codex usage limit reached. Check the existing CLI account's usage reset time.",
		rateLimitExceeded: "Codex rate limit reached. Wait briefly, then retry.",
		sessionBudgetExceeded: "Codex session budget exceeded. Retry with a shorter request.",
		unauthorized: "Codex CLI authentication failed. Check the existing CLI login, then retry.",
		modelNotFound: "The selected model is unavailable to this Codex CLI account. Choose an available model.",
		serverOverloaded: "Codex service is overloaded. Retry shortly.",
		flexUnavailable: "The requested Codex service tier is unavailable. Retry later.",
		badRequest: "Codex rejected the conversation request (badRequest).",
		sandboxError: "Codex could not apply the requested sandbox configuration.",
		internalServerError: "Codex reported an internal server error. Retry shortly.",
	};
	const info = error.codexErrorInfo;
	if (typeof info === "string" && Object.hasOwn(messages, info)) return messages[info]!;
	if (info && typeof info === "object") {
		for (const kind of ["httpConnectionFailed", "responseStreamConnectionFailed", "responseStreamDisconnected", "responseTooManyFailedAttempts"] as const) {
			const detail = (info as Record<string, { httpStatusCode?: unknown }>)[kind];
			const status = detail?.httpStatusCode;
			if (!Number.isInteger(status) || Number(status) < 100 || Number(status) > 599) continue;
			if (status === 401 || status === 403) return messages.unauthorized!;
			if (status === 429) return messages.rateLimitExceeded!;
			if (status === 503) return messages.serverOverloaded!;
			return `Codex request failed (${kind}, HTTP ${status}). Check the connection and retry.`;
		}
	}
	return "Codex request failed. Retry the operation; if it persists, check CLI diagnostics.";
}
