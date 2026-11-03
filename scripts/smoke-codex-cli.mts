/** Native protocol gate: installed CLI, synthetic auth admission, local model.
 * Real authentication gates are covered by the unit tests. No account is used. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { createCodexRuntime } from "../src/agent/codex-cli/runtime.ts";
import { createCodexStream } from "../src/agent/codex-cli/stream.ts";
import { setCodexModels, codexModels } from "../src/agent/codex-cli/provider.ts";
import { runPdfReaderAgent } from "../src/agent/subagents/pdf-reader.ts";

const dir = await mkdtemp(join(tmpdir(), "lh-codex-native-"));
const codeMode = process.argv.includes("--code-mode");
const fixtureModel = codeMode ? "gpt-6.1-terra" : "gpt-test";
const fixtureCatalog = fileURLToPath(new URL("../tests/fixtures/codex-cli/code-mode-models.json", import.meta.url));
let requests = 0;
let pdfRequests = 0;
let sawPdfImage = false;
const routes: string[] = [];
const server = createServer(async (request, response) => {
	routes.push(`${request.method} ${request.url}`);
	if (!request.url?.includes("responses")) { response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify({ models: [] })); return; }
	let body = ""; for await (const chunk of request) body += chunk;
	const input = JSON.parse(body);
	const namespace = input.tools.find((tool: { name: string }) => tool.name === "learnharness");
	const isPdf = namespace?.tools.some((tool: { name: string }) => tool.name === "pdf_info");
	if (isPdf) pdfRequests++; else requests++;
	const names = input.tools.map((tool: { name: string }) => tool.name);
	if (codeMode) {
		assert(names.includes("exec") && names.includes("learnharness"));
		assert(names.every((name: string) => ["exec", "wait", "clock", "learnharness"].includes(name)), "no shell, apps or native subagents may be exposed");
	} else assert.deepEqual(names, ["learnharness"]);
	assert(!JSON.stringify(input.input).includes("skills_instructions"));
	const replayed = input.input.filter((item: { type: string }) => item.type === "reasoning");
	assert.equal(new Set(replayed.map((item: { id: string }) => item.id)).size, replayed.length, "native replay must not contain duplicate reasoning IDs");
	const call = (name: string, args: object, id = "call_native") => ({ type: "function_call", id: `fc_${id}`, call_id: id, namespace: "learnharness", name, arguments: JSON.stringify(args), status: "completed" });
	const answer = (text: string) => ({ type: "message", id: "msg_native", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] });
	let item;
	if (isPdf) {
		assert(JSON.stringify(input).includes("You are a PDF reading specialist"), "the PDF reading doctrine must reach native Codex");
		const expected = ["pdf_info", "pdf_extract", "pdf_render", "pdf_search"];
		assert.deepEqual(namespace.tools.map((tool: { name: string }) => tool.name).sort(), expected.sort());
		if (pdfRequests === 1) item = call("pdf_info", {}, "pdf_info_1");
		else if (pdfRequests === 2) item = call("pdf_extract", { pages: "all" }, "pdf_extract_1");
		else if (pdfRequests === 3) {
			const extracted = input.input.find((item: { type: string; call_id?: string }) => item.type === "function_call_output" && item.call_id === "pdf_extract_1");
			assert(extracted && !JSON.stringify(extracted).includes("ERROR:"), "actual PDF text extraction must succeed");
			item = call("pdf_render", { pages: "1", dpi: 100 }, "pdf_render_1");
		}
		else {
			sawPdfImage = JSON.stringify(input.input).includes("data:image/");
			assert(sawPdfImage, "a rendered PDF page must reach native Codex image input");
			item = answer("Документ прочитан, включая изображение первой страницы (p. 1). Pages consulted: 1, 2, 3.");
		}
	} else if (codeMode && requests === 1) {
		item = { type: "custom_tool_call", id: "ct_host", call_id: "call_host", name: "exec", input: 'text("native-host-ready"); text([typeof process, typeof require, typeof fetch]);', status: "completed" };
	} else if (requests === (codeMode ? 2 : 1)) {
		if (codeMode) {
			const hostResult = input.input.find((item: { type: string }) => item.type === "custom_tool_call_output");
			assert.match(JSON.stringify(hostResult), /native-host-ready/, "native Code Mode host must execute, not return 'host is disabled'");
			assert.equal((JSON.stringify(hostResult).match(/undefined/g) ?? []).length, 3, "Code Mode has no Node, require or fetch");
		}
		item = call("ask", { question: "What is 2 + 2?" });
	} else item = answer("Correct: 4.");
	if (!isPdf && requests === (codeMode ? 3 : 2)) {
		assert(input.input.some((item: { type: string; namespace: string }) => item.type === "function_call" && item.namespace === "learnharness"));
		assert(input.input.some((item: { type: string }) => item.type === "function_call_output"));
	}
	const reasoning = { type: "reasoning", id: `rs_native_${requests}_${pdfRequests}`, summary: [], encrypted_content: `synthetic-reasoning-${requests}-${pdfRequests}` };
	const result = { id: `resp_${requests}_${pdfRequests}`, object: "response", created_at: 1, status: "completed", output: [reasoning, item], usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110, input_tokens_details: { cached_tokens: 25 }, output_tokens_details: { reasoning_tokens: 2 } } };
	response.writeHead(200, { "content-type": "text/event-stream" });
	for (const event of [{ type: "response.created", response: { ...result, status: "in_progress", output: [] } },
		...result.output.flatMap((entry, output_index) => [
			{ type: "response.output_item.added", output_index, item: { ...entry, status: "in_progress" } },
			{ type: "response.output_item.done", output_index, item: entry },
		]), { type: "response.completed", response: result }]) {
		response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
	}
	response.end();
});
await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
let diagnostics = "";
const native = createCodexRuntime({ launch: (binary, args, options) => {
	const child = spawn(binary, [
	...args, "-c", "model_provider=fixture",
	"-c", 'model_providers.fixture={name="fixture",base_url="http://codex-fixture.invalid/v1",wire_api="responses",requires_openai_auth=false}',
	"-c", "features.remote_models=false",
	...(codeMode ? ["-c", `model_catalog_json=${JSON.stringify(fixtureCatalog)}`] : []),
], { ...options, stdio: "pipe", env: { NODE_ENV: "test", PATH: process.env.PATH, HOME: dir, CODEX_HOME: dir,
	HTTP_PROXY: base, HTTPS_PROXY: base, ALL_PROXY: base, NO_PROXY: "localhost,127.0.0.1" } });
	child.stderr.on("data", chunk => { diagnostics = (diagnostics + String(chunk)).slice(-4000); });
	createInterface({ input: child.stdout }).on("line", line => { const value = JSON.parse(line); if (value.error) diagnostics += `\nFixture RPC error: ${JSON.stringify(value.error)}`; });
	return child;
} });
// Substitute only the fixture account and backend binding. All other RPCs,
// including history replay, dynamic tools, usage and cancellation, are native.
const runtime = { ...native, async acquire() {
	const lease = await native.acquire();
	const rpc = new Proxy(lease.connection.rpc, { get(target, key) {
		if (key === "request") return (method: string, params: Record<string, unknown>, timeout?: number) =>
			method === "account/read" ? Promise.resolve({ account: { type: "chatgpt" } })
				: target.request(method, method === "thread/start" ? { ...params, modelProvider: "fixture" } : params, timeout);
		const value = Reflect.get(target, key, target);
		return typeof value === "function" ? value.bind(target) : value;
	} });
	return { ...lease, connection: { ...lease.connection, rpc } };
} };
try {
	setCodexModels([{ id: fixtureModel, model: fixtureModel, displayName: "Native fixture", hidden: false, supportedReasoningEfforts: [{ reasoningEffort: "low" }] }]);
	const model = codexModels()[0]!;
	const stream = createCodexStream(runtime);
	const context = normalizeContext({ systemPrompt: "You teach fixture arithmetic.", tools: [{ name: "ask", description: "Ask the learner", parameters: Type.Object({ question: Type.String() }) }], messages: [{ role: "user", content: "Ask a fixture question.", timestamp: 1 }] });
	const firstStream = stream(model, context, { reasoning: "low", signal: AbortSignal.timeout(15_000) });
	for await (const _ of firstStream) { /* Wait through native cleanup. */ }
	const first = await firstStream.result();
	assert.equal(first.stopReason, "toolUse", first.errorMessage);
	assert.equal(requests, codeMode ? 2 : 1);
	const firstReasoning = first.content.filter(block => block.type === "thinking" && block.thinkingSignature);
	assert.equal(firstReasoning.length, codeMode ? 2 : 1, "new native reasoning must be retained");
	const polluted = { ...first, content: [...first.content, ...firstReasoning] };
	const secondStream = stream(model, normalizeContext({ messages: [...context.messages, polluted, { role: "toolResult", toolCallId: "call_native", toolName: "ask", content: [{ type: "text", text: "4" }], isError: false, timestamp: 2 }] }), { reasoning: "low", signal: AbortSignal.timeout(15_000) });
	for await (const _ of secondStream) { /* Wait through native cleanup. */ }
	const second = await secondStream.result();
	assert.equal(second.stopReason, "stop", second.errorMessage);
	assert.equal(requests, codeMode ? 3 : 2);
	assert(second.content.some(block => block.type === "text" && block.text === "Correct: 4."));
	assert.equal(second.content.filter(block => block.type === "thinking" && block.thinkingSignature).length, 1, "replayed input reasoning must not be appended as new output");
	assert.equal(second.usage.input, 75); assert.equal(second.usage.cacheRead, 25);
	const pdf = await runPdfReaderAgent({ path: fileURLToPath(new URL("../tests/fixtures/sample-3page.pdf", import.meta.url)), question: "Прочитай документ, включая изображение первой страницы." }, {
		engine: { model, streamFn: stream, level: "low" }, abortSignal: AbortSignal.timeout(30_000),
	});
	assert.match(pdf.brief, /Документ прочитан/);
	assert.deepEqual(pdf.pagesRead, [1, 2, 3]);
	assert.equal(pdfRequests, 4); assert(sawPdfImage);
	const lease = await native.acquire();
	try {
		const listed = await lease.connection.rpc.request<{ data: unknown[] }>("thread/list", { limit: 100 });
		assert.deepEqual(listed.data, [], "ephemeral LearnHarness threads must not enter Codex history");
	} finally { lease.release(); }
	assert.equal(routes.filter(route => route.startsWith("POST http://codex-fixture.invalid/")).length, requests + pdfRequests, "native requests must traverse the inherited proxy");
	console.log(`Codex CLI ${codeMode ? "code-mode-only host, " : ""}native tools/replay/usage, PDF text/images, proxy routing and ephemeral history passed (synthetic auth).`);
} catch (error) {
	console.error(diagnostics, routes); throw error;
} finally {
	await runtime.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
	await rm(dir, { recursive: true, force: true });
}
