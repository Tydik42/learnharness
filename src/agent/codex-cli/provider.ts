import type { Api, Model } from "@earendil-works/pi-ai";
import { CODEX_CLI_PROVIDER } from "../../core/contracts/codex-cli.ts";

export interface CodexModel {
	id: string;
	model: string;
	displayName: string;
	hidden: boolean;
	inputModalities?: string[];
	supportedReasoningEfforts: { reasoningEffort: string }[];
}

const modelsKey = Symbol.for("lh.codexCli.models");
const catalogs = globalThis as Record<symbol, Model<Api>[] | undefined>;
export function codexModels(): Model<Api>[] { return catalogs[modelsKey] ?? []; }
export function codexModel(id: string): Model<Api> | undefined { return codexModels().find(model => model.id === id); }
export function setCodexModels(catalog: CodexModel[]): void {
	catalogs[modelsKey] = catalog.filter(m => !m.hidden && typeof m.model === "string" && m.model && typeof m.displayName === "string" && Array.isArray(m.supportedReasoningEfforts)).map(m => {
		const efforts = new Set(m.supportedReasoningEfforts.map(e => e.reasoningEffort));
		const thinkingLevelMap: NonNullable<Model<Api>["thinkingLevelMap"]> = {
			off: efforts.has("none") ? "none" : null,
			minimal: efforts.has("minimal") ? "minimal" : null,
			low: efforts.has("low") ? "low" : null, medium: efforts.has("medium") ? "medium" : null,
			high: efforts.has("high") ? "high" : null, xhigh: efforts.has("xhigh") ? "xhigh" : null,
			max: efforts.has("max") ? "max" : null,
		};
		return {
			id: m.model, name: m.displayName, provider: CODEX_CLI_PROVIDER, api: CODEX_CLI_PROVIDER,
			baseUrl: "", input: (m.inputModalities ?? ["text", "image"]).includes("image") ? ["text", "image"] : ["text"],
			reasoning: [...efforts].some(e => e !== "none"), thinkingLevelMap,
			// Required by Pi. Never exposed as prices or catalog limits: only the
			// CLI's live usage report supplies the effective context denominator.
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 0, maxTokens: 0,
		};
	});
}
