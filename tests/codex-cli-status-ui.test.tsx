import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import { test, afterEach } from "node:test";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { parseHTML } from "linkedom";
import { CodexCliConnection } from "../components/settings/codex-cli-status.tsx";
const dom = parseHTML("<html><body></body></html>");
Object.assign(globalThis, { window: dom.window, document: dom.document, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement,
	CustomEvent: dom.window.CustomEvent, IS_REACT_ACT_ENVIRONMENT: true });
const originalFetch = globalThis.fetch;
let root: Root | undefined;
afterEach(async () => { await act(async () => root?.unmount()); root = undefined; document.body.innerHTML = ""; globalThis.fetch = originalFetch; });
function fixture(state = "ready", failSave = false) {
	const calls: string[] = [];
	let enabled = false;
	globalThis.fetch = (async (url, options) => {
		calls.push(`${options?.method ?? "GET"} ${url}`);
		if (url === "/api/settings") return Response.json({ settings: { version: 1, codexCli: { enabled } } });
		if (url === "/api/settings/codexCli") {
			if (failSave) return new Response(null, { status: 500 });
			enabled = JSON.parse(String(options?.body)).enabled;
			return Response.json({ settings: { version: 1, codexCli: { enabled } } });
		}
		assert.equal(url, "/api/codex-cli", "no OAuth, token or browser-opening endpoint may be invoked");
		assert.equal(new Headers(options?.headers).get("x-learnharness-codex-cli"), "1");
		return Response.json({ state, version: "0.166.0", minimumVersion: "0.166.0", models: state === "ready" ? 2 : 0 });
	}) as typeof fetch;
	return calls;
}
async function mount() {
	const host = document.createElement("div"); document.body.append(host); root = createRoot(host);
	await act(async () => root!.render(<CodexCliConnection />));
}
const toggle = () => document.querySelector<HTMLButtonElement>('[role="switch"]')!;
test("initial render is off and does not present a second sign-in flow", () => {
	const html = renderToStaticMarkup(<CodexCliConnection />);
	assert.match(html, /aria-checked="false"/); assert(!html.includes("Check again"));
});
test("enabling persists before checking the existing login; disabling performs no logout", async () => {
	const calls = fixture(); await mount();
	assert.deepEqual(calls, ["GET /api/settings"]);
	await act(async () => toggle().click());
	assert.match(document.querySelector('[role="status"]')!.textContent!, /Ready · 2 models/);
	assert.match(document.body.textContent!, /No separate LearnHarness sign-in or API key/);
	assert(calls.indexOf("PUT /api/settings/codexCli") < calls.indexOf("GET /api/codex-cli"));
	await act(async () => toggle().click());
	assert.equal(toggle().getAttribute("aria-checked"), "false");
	assert.equal(calls.filter(call => call === "GET /api/codex-cli").length, 1);
});
test("an API-key login is explained without offering an app-owned login", async () => {
	fixture("api-key"); await mount(); await act(async () => toggle().click());
	assert.match(document.querySelector('[role="status"]')!.textContent!, /must use a ChatGPT login/);
	assert.equal(document.querySelectorAll("button").length, 2);
});
test("failed opt-in never launches the CLI check", async () => {
	const calls = fixture("ready", true); await mount(); await act(async () => toggle().click());
	assert.equal(toggle().getAttribute("aria-checked"), "false");
	assert.match(document.querySelector('[role="alert"]')!.textContent!, /Could not save/);
	assert(!calls.includes("GET /api/codex-cli"));
});
