import type { Api, Model, TranscriptContext } from "@earendil-works/pi-ai";
import { convertResponsesMessages } from "@earendil-works/pi-ai/api/openai-responses-shared";

/** Native roles, call IDs, results, and images survive restarts/compaction.
 * Pi handles foreign signatures and dangling calls; no prose history wrapper. */
export function codexHistory(model: Model<Api>, context: TranscriptContext): unknown[] {
	return convertResponsesMessages(model, context, new Set([model.provider]), { includeSystemPrompt: false })
		.map(item => {
			if (item.type === "function_call") return { ...item, namespace: "learnharness" };
			// HTTP Responses accepts easy messages; inject_items requires tagged
			// messages with array-valued content.
			if (!item.type && "role" in item) return { ...item, type: "message", content: typeof item.content === "string" ? [{ type: item.role === "assistant" ? "output_text" : "input_text", text: item.content }] : item.content };
			return item;
		});
}
