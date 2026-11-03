import { CODEX_CLI_MINIMUM_VERSION, type CodexCliStatus } from "../core/contracts/codex-cli.ts";
import { codexModels, setCodexModels, type CodexModel } from "../agent/codex-cli/provider.ts";
import { codexBinary } from "../agent/codex-cli/binary.ts";
import { codexRuntime, CodexConnectionError, requireCodexChatGPT } from "../agent/codex-cli/runtime.ts";
import { settingsStore } from "../store/settings.ts";
import { initAuthEnv } from "./keys.ts";
import { subscriptionRequestOrigin } from "./web-subscription-http.ts";

export function codexCliEnabled(): boolean { return settingsStore.readSettings()?.codexCli?.enabled === true; }
export function codexCliAvailable(): boolean { return codexCliEnabled() && codexBinary() !== null && codexModels().length > 0; }
const key = Symbol.for("lh.codexCli.catalog");
type CatalogState = { status: CodexCliStatus; checkedAt: number; pending?: Promise<CodexCliStatus> };
function state(): CatalogState {
	const global = globalThis as Record<symbol, CatalogState | undefined>;
	return global[key] ??= { status: { state: "error", version: null, minimumVersion: CODEX_CLI_MINIMUM_VERSION, models: 0 }, checkedAt: 0 };
}

export async function refreshCodexCatalog(force = false): Promise<CodexCliStatus> {
	const s = state();
	if (!codexCliEnabled()) { setCodexModels([]); s.checkedAt = 0; return s.status; }
	if (s.pending) return s.pending;
	if (!force && Date.now() - s.checkedAt < 30_000) return s.status;
	s.pending = (async () => {
		initAuthEnv();
		let lease: Awaited<ReturnType<typeof codexRuntime.acquire>> | undefined;
		try {
			lease = await codexRuntime.acquire();
			await requireCodexChatGPT(lease.connection);
			const catalog: CodexModel[] = [];
			let cursor: string | null = null;
			const seen = new Set<string>();
			do {
				const page: { data: CodexModel[]; nextCursor?: string | null } = await lease.connection.rpc.request("model/list", { cursor, limit: 100 });
				if (!Array.isArray(page.data)) throw new Error();
				catalog.push(...page.data); cursor = page.nextCursor ?? null;
				if (cursor && seen.has(cursor)) throw new Error();
				if (cursor) seen.add(cursor);
			} while (cursor);
			setCodexModels(codexCliEnabled() ? catalog : []);
			s.status = { state: "ready", version: lease.connection.version, minimumVersion: CODEX_CLI_MINIMUM_VERSION, models: codexModels().length };
		} catch (error) {
			setCodexModels([]);
			s.status = { state: error instanceof CodexConnectionError ? error.state : "error",
				version: error instanceof CodexConnectionError ? error.version : lease?.connection.version ?? null,
				minimumVersion: CODEX_CLI_MINIMUM_VERSION, models: 0,
				error: error instanceof CodexConnectionError ? error.message : "Could not read Codex CLI's model catalog. Check the CLI installation and connection." };
		} finally { lease?.release(); s.checkedAt = Date.now(); }
		return s.status;
	})().finally(() => { s.pending = undefined; });
	return s.pending;
}

export async function codexCliStatusResponse(request: Request): Promise<Response> {
	const origin = subscriptionRequestOrigin(request);
	const supplied = request.headers.get("origin");
	const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
	if (!origin || request.method !== "GET" || request.headers.get("x-learnharness-codex-cli") !== "1"
		|| request.headers.get("sec-fetch-site") === "cross-site" || (supplied !== null && supplied !== origin)) {
		return Response.json({ error: "Codex checks require a same-origin LearnHarness request." }, { status: 403, headers });
	}
	if (!codexCliEnabled()) return Response.json({ error: "Codex CLI is disabled." }, { status: 403, headers });
	return Response.json(await refreshCodexCatalog(true), { headers });
}
