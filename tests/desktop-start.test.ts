import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";

const launcher = new URL("../scripts/desktop-start.mjs", import.meta.url).href;
const fixtureSource = `
import fs from 'node:fs';
import http from 'node:http';
const record = (event, fields = {}) => fs.appendFileSync(process.env.DESKTOP_FIXTURE_EVENTS, JSON.stringify({event, ...fields}) + '\\n');
const mode = process.env.DESKTOP_FIXTURE_MODE;
if (import.meta.url.endsWith('/server.js')) {
 if (mode === 'server-exit') process.exit(7);
 const server = http.createServer((_req, res) => { res.writeHead(200, {'Content-Type': 'application/json'}); res.end(JSON.stringify({settings: null})); });
 process.on('SIGTERM', () => { record('server-stopped'); server.close(() => process.exit(0)); });
 setTimeout(() => server.listen(Number(process.env.PORT), process.env.HOSTNAME, () => record('server-ready')), 150);
} else {
 const response = await new Promise((resolve, reject) => http.get(process.env.LH_DEV_URL + '/api/settings', res => { res.resume(); res.on('end', () => resolve(res.statusCode)); }).on('error', reject));
 if (response !== 200) throw new Error('Window opened before server readiness');
 record('window-opened', {data: process.env.LH_DATA_DIR, auth: process.env.LH_AUTH_FILE, proxy: process.env.HTTPS_PROXY, runAsNode: process.env.ELECTRON_RUN_AS_NODE ?? null});
 if (mode === 'hold-window') {
  process.on('SIGTERM', () => { record('window-stopped'); process.exit(0); });
  setInterval(() => {}, 1000);
 } else setTimeout(() => process.exit(0), 50);
}
`;

async function freePort() {
	const server = net.createServer();
	server.listen(0, "127.0.0.1"); await once(server, "listening");
	const port = (server.address() as net.AddressInfo).port;
	await new Promise<void>((resolve) => server.close(() => resolve()));
	return port;
}

async function fixture(t: TestContext) {
	const root = await mkdtemp(path.join(os.tmpdir(), "lh-desktop-start-"));
	const eventsFile = path.join(root, "events.jsonl");
	const children: ReturnType<typeof spawn>[] = [];
	t.after(async () => {
		for (const child of children) {
			if (child.exitCode !== null || child.signalCode !== null) continue;
			const exited = once(child, "exit"); child.kill("SIGTERM");
			await Promise.race([exited, delay(4000)]);
			if (child.exitCode === null && child.signalCode === null) { child.kill("SIGKILL"); await exited; }
		}
		await rm(root, { recursive: true, force: true });
	});
	await mkdir(path.join(root, "node_modules", "electron"), { recursive: true });
	await mkdir(path.join(root, ".next", "standalone", ".next", "static"), { recursive: true });
	await writeFile(path.join(root, "package.json"), JSON.stringify({ type: "module", main: "window.mjs" }));
	await writeFile(path.join(root, "node_modules", "electron", "package.json"), JSON.stringify({ main: "index.cjs" }));
	await writeFile(path.join(root, "node_modules", "electron", "index.cjs"), "module.exports = process.execPath;\n");
	await writeFile(path.join(root, ".next", "standalone", "server.js"), fixtureSource);
	await writeFile(path.join(root, "window.mjs"), fixtureSource);
	await writeFile(eventsFile, "");
	return {
		root,
		async events() { return (await readFile(eventsFile, "utf8")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)); },
		run(port: number, mode = "normal") {
			const code = `import {startDesktop} from ${JSON.stringify(launcher)}; try {process.exitCode = await startDesktop({root: ${JSON.stringify(root)}});} catch (error) {console.error(error.message); process.exitCode = 1;}`;
			const child = spawn(process.execPath, ["--input-type=module", "-e", code], {
				cwd: os.tmpdir(), stdio: ["ignore", "pipe", "pipe"],
				env: { ...process.env, PORT: String(port), LH_DATA_DIR: "", LH_AUTH_FILE: "", ELECTRON_RUN_AS_NODE: "1", HTTPS_PROXY: "http://fixture.invalid:2080", DESKTOP_FIXTURE_EVENTS: eventsFile, DESKTOP_FIXTURE_MODE: mode },
			});
			children.push(child);
			let output = "";
			child.stdout!.on("data", (chunk) => { output += String(chunk); });
			child.stderr!.on("data", (chunk) => { output += String(chunk); });
			const done = once(child, "exit").then(([exitCode]) => ({ exitCode, output }));
			return { child, done };
		},
	};
}

test("desktop launcher waits for readiness, inherits the proxy/profile and stops its server when the window closes", { timeout: 10_000 }, async (t) => {
	const f = await fixture(t);
	const result = await f.run(await freePort()).done;
	assert.equal(result.exitCode, 0, result.output);
	const events = await f.events();
	assert.deepEqual(events.map((event) => event.event), ["server-ready", "window-opened", "server-stopped"]);
	assert.deepEqual(events[1], { event: "window-opened", data: path.join(f.root, "data"), auth: path.join(f.root, "auth.json"), proxy: "http://fixture.invalid:2080", runAsNode: null });
});

test("desktop launcher reuses a running server without requiring a build or stopping that server", { timeout: 10_000 }, async (t) => {
	const f = await fixture(t);
	await rm(path.join(f.root, ".next"), { recursive: true, force: true });
	const server = http.createServer((_req, response) => { response.writeHead(200); response.end('{"settings":null}'); });
	t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
	server.listen(0, "127.0.0.1"); await once(server, "listening");
	const result = await f.run((server.address() as net.AddressInfo).port).done;
	assert.equal(result.exitCode, 0, result.output);
	assert.match(result.output, /existing LearnHarness server/);
	assert.equal(server.listening, true);
	assert.deepEqual((await f.events()).map((event) => event.event), ["window-opened"]);
});

test("desktop launcher refuses an occupied port belonging to another service", { timeout: 10_000 }, async (t) => {
	const f = await fixture(t);
	const server = http.createServer((_req, response) => { response.writeHead(200); response.end('{"other":"service"}'); });
	t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
	server.listen(0, "127.0.0.1"); await once(server, "listening");
	const result = await f.run((server.address() as net.AddressInfo).port).done;
	assert.equal(result.exitCode, 1);
	assert.match(result.output, /occupied/);
	assert.deepEqual(await f.events(), []);
});

test("desktop launcher surfaces a failed server before opening a window", { timeout: 10_000 }, async (t) => {
	const f = await fixture(t);
	const result = await f.run(await freePort(), "server-exit").done;
	assert.equal(result.exitCode, 1);
	assert.match(result.output, /Server exited before becoming ready \(code 7\)/);
	assert.deepEqual(await f.events(), []);
});

test("terminating the desktop launcher also stops its window and owned server", { timeout: 10_000 }, async (t) => {
	const f = await fixture(t);
	const run = f.run(await freePort(), "hold-window");
	const deadline = Date.now() + 5000;
	while (!(await f.events()).some((event) => event.event === "window-opened")) {
		assert(Date.now() < deadline, "window should open");
		await delay(30);
	}
	run.child.kill("SIGTERM");
	const result = await run.done;
	assert.equal(result.exitCode, 143, result.output);
	assert.deepEqual((await f.events()).map((event) => event.event), ["server-ready", "window-opened", "window-stopped", "server-stopped"]);
});
