import assert from "node:assert/strict";
import { test } from "node:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { LhMessage } from "../src/core/native-messages.ts";
import { projectView, type LiveTurnState } from "../src/core/view.ts";

const hidden = { type: "thinking" as const, thinking: "", thinkingSignature: "opaque-replay-signature" };
function assistant(id: string, content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"] = "stop"): LhMessage {
	return { id, role: "assistant", content, stopReason, model: "fixture", provider: "codex-cli", api: "codex-cli", timestamp: 1,
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } } as LhMessage;
}
function live(...ids: string[]): LiveTurnState {
	return { inFlight: true, streamingIds: new Set(ids), executions: new Map() };
}

test("signature-only reasoning produces no rows or separators and leaves native replay data intact", () => {
	const messages = [
		assistant("hidden", Array.from({ length: 80 }, () => ({ ...hidden }))),
		assistant("answer", [{ ...hidden }, { type: "thinking", thinking: " \n\t " }, { type: "text", text: "Ответ преподавателя" }]),
	];
	const before = structuredClone(messages);
	const view = projectView(messages);
	assert.equal(view.length, 1);
	assert.deepEqual(view[0]!.parts.map((part) => part.type), ["step-start", "text"]);
	assert.equal(view[0]!.parts[1]!.text, "Ответ преподавателя");
	assert.deepEqual(messages, before, "encrypted signatures must remain available for native history replay");
});

test("visible reasoning keeps its native position ID and renders above the answer", () => {
	const view = projectView([assistant("answer", [{ ...hidden }, { type: "text", text: "Ответ" }, { type: "thinking", thinking: "Проверяю условие." }])]);
	assert.deepEqual(view[0]!.parts.map((part) => part.type), ["step-start", "reasoning", "text"]);
	assert.equal(view[0]!.parts[1]!.id, "answer-r1");
	assert.equal(view[0]!.parts[1]!.text, "Проверяю условие.");
});

test("only the current pending message gets one empty thinking indicator during a turn", () => {
	const messages = [assistant("finished", [{ ...hidden }]), assistant("current", Array.from({ length: 25 }, () => ({ ...hidden })), "pending")];
	const view = projectView(messages, live("finished", "current"));
	assert.deepEqual(view.flatMap((message) => message.parts).map((part) => part.type), ["step-start", "reasoning"]);
	assert.equal(view[0]!.parts[1]!.text, "");
	assert.equal(projectView([assistant("current", [{ ...hidden }])], live("current")).length, 0, "finished steps disappear before the turn settles");
	const fresh = assistant("pending", []);
	delete (fresh as Partial<AssistantMessage>).stopReason;
	assert.equal(projectView([fresh], live("pending")).length, 1, "a fresh message without content still hands off from the submit placeholder");
});

test("hiding opaque reasoning preserves tool cards and their native content indices", () => {
	const view = projectView([assistant("question", [{ ...hidden }, { type: "toolCall", id: "quiz-1", name: "quiz", arguments: { question: "Вопрос" } }], "toolUse")]);
	assert.deepEqual(view[0]!.parts.map((part) => part.type), ["step-start", "tool-quiz"]);
	assert.equal(view[0]!.parts[1]!.toolCallId, "quiz-1");
	assert.equal(view[0]!.parts[1]!.sourceContentIndex, 1);
});
