import assert from "node:assert/strict";
import { copyFileSync, chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test, { after } from "node:test";
const root = mkdtempSync(join(tmpdir(), "lh-codex-settings-"));
process.env.LH_DATA_DIR = root;
const { readSettings, writeSettings } = await import("../src/store/settings.ts");
const { sanitizeUserSettings } = await import("../src/core/settings.ts");
const { PUT } = await import("../app/api/settings/[section]/route.ts");
const { codexCliEnabled, codexCliAvailable, codexCliStatusResponse, refreshCodexCatalog } = await import("../src/server/codex-cli.ts");
const { codexRuntime } = await import("../src/agent/codex-cli/runtime.ts");
const { providerKeyPresent } = await import("../src/server/keys.ts");
const { modelCatalog, validateModelsSettings } = await import("../src/server/model-catalog.ts");
const { piEngineForSpec } = await import("../src/agent/models.ts");
const { subscriptionLabel } = await import("../src/core/prices.ts");
const { callCost } = await import("../src/server/pricing.ts");
const { chatStore } = await import("../src/store/chats.ts");
const { handleChatRequest } = await import("../src/server/chat-handler.ts");
const { runningTurn } = await import("../src/server/turn-runs.ts");
const { danglingQuestionOf } = await import("../src/core/native-messages.ts");
after(async () => { await codexRuntime.close(); rmSync(root, { recursive: true, force: true }); });

test("Codex CLI defaults off and malformed settings cannot authorize execution", async () => {
	writeSettings({ version: 1 });
	assert.equal(codexCliEnabled(), false); assert.equal(providerKeyPresent("codex-cli"), false);
	const response = await codexCliStatusResponse(new Request("http://test/api/codex-cli", { headers: { "x-learnharness-codex-cli": "1" } }));
	assert.equal(response.status, 403);
	for (const raw of [null, [], true, { enabled: "true" }, { enabled: 1 }]) assert.notEqual(sanitizeUserSettings({ version: 1, codexCli: raw })?.codexCli?.enabled, true);
});

test("opt-in discovers models and routes every slot through Codex without changing saved pins", async t => {
	if (process.platform === "win32") { t.skip("POSIX executable fixture"); return; }
	const binary = join(root, "codex");
	copyFileSync(new URL("./fixtures/codex-cli/fake-codex.mjs", import.meta.url), binary); chmodSync(binary, 0o755);
	const previousPath = process.env.PATH;
	process.env.PATH = `${root}${delimiter}${previousPath ?? ""}`;
	t.after(() => { process.env.PATH = previousPath; });
	const models = { strong: { model: { provider: "codex-cli", id: "fixture-model" } }, cheap: { model: { provider: "codex-cli", id: "fixture-model" } }, vision: { model: { provider: "codex-cli", id: "fixture-model" } } };
	writeSettings({ version: 1, models, graph: { enabled: false }, futureField: { keep: true } });
	const save = (enabled: unknown) => PUT(new Request("http://test/api/settings/codexCli", { method: "PUT", body: JSON.stringify({ enabled }) }), { params: Promise.resolve({ section: "codexCli" }) });
	assert.equal((await save("true")).status, 400);
	assert.equal((await save(true)).status, 200);
	assert.equal((await refreshCodexCatalog(true)).state, "ready");
	assert.equal(codexCliAvailable(), true); assert.equal(providerKeyPresent("codex-cli"), true);
	const discovered = modelCatalog().models.filter(m => m.provider === "codex-cli");
	assert.equal(discovered.length, 1); assert.equal(discovered[0]!.cost, null);
	assert.equal(discovered[0]!.contextWindow, null); assert.equal(discovered[0]!.maxTokens, null);
	assert.equal(validateModelsSettings(models).ok, true);
	const engine = piEngineForSpec({ provider: "codex-cli", id: "fixture-model", thinkingLevel: "high" });
	assert.equal(engine.model.provider, "codex-cli"); assert.equal(engine.level, "high");
	assert.equal(subscriptionLabel("codex-cli:fixture-model"), "Codex CLI");
	assert.equal(callCost({ inputTokens: 100, outputTokens: 10 }, "codex-cli:fixture-model"), null);
	// Drive the real agent, question stopper, persisted record and answer route.
	const chat = chatStore.createChat("Codex question fixture");
	chatStore.saveSettings(chat.id, { model: { provider: "codex-cli", id: "fixture-model" } });
	t.after(() => chatStore.deleteChat(chat.id));
	const turn = async (input: object) => {
		const response = await handleChatRequest(new Request("http://test/api/chat", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ chatId: chat.id, input }) }));
		assert.equal(response.status, 200, await response.clone().text());
		const running = runningTurn(chat.id);
		if (running) await new Response(running.subscribe()).text();
	};
	await turn({ type: "text", text: "fixture:tool" });
	assert.equal(danglingQuestionOf(chatStore.getChat(chat.id)!.messages)?.toolCallId, "call-fixture");
	assert(!JSON.stringify(chatStore.getChat(chat.id)!.messages).includes("question posed"));
	await codexRuntime.close();
	await turn({ type: "answer", toolCallId: "call-fixture", answer: { kind: "ask", questionText: "What is 2 + 2?", dontKnow: false, answers: [], text: "4", answeredAt: new Date().toISOString() } });
	assert.equal(danglingQuestionOf(chatStore.getChat(chat.id)!.messages), null);
	assert(JSON.stringify(chatStore.getChat(chat.id)!.messages).includes("Fixture answer."));
	assert.equal((await save(false)).status, 200);
	assert.equal(codexCliAvailable(), false);
	assert(!modelCatalog().models.some(m => m.provider === "codex-cli"));
	assert.deepEqual(readSettings()?.models, models); assert.deepEqual(readSettings()?.futureField, { keep: true });
	assert.equal(validateModelsSettings(models, models).ok, true);
});

test("status endpoint refuses unrelated origins before running the CLI", async () => {
	writeSettings({ version: 1, codexCli: { enabled: true } });
	const response = await codexCliStatusResponse(new Request("http://test/api/codex-cli", { headers: { origin: "https://other.example", "x-learnharness-codex-cli": "1" } }));
	assert.equal(response.status, 403);
});
