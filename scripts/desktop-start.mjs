/** Start a prepared source build and its Electron window in one process tree. */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Read a small, model-free endpoint. A foreign service must not become our UI.
function probe(origin) {
	return new Promise((resolve) => {
		const request = http.get(`${origin}/api/settings`, (response) => {
			let body = "";
			response.setEncoding("utf8");
			response.on("data", (chunk) => {
				body += chunk;
				if (body.length > 256_000) request.destroy(new Error("Readiness response too large."));
			});
			response.on("error", () => resolve("busy"));
			response.on("end", () => {
				try {
					const value = JSON.parse(body);
					resolve(response.statusCode === 200 && value !== null && Object.hasOwn(value, "settings")
						&& (value.settings === null || (typeof value.settings === "object" && !Array.isArray(value.settings))) ? "ready" : "busy");
				} catch { resolve("busy"); }
			});
		});
		request.on("error", (error) => resolve(error.code === "ECONNREFUSED" ? "offline" : "busy"));
		request.setTimeout(1000, () => request.destroy(new Error("Readiness request timed out.")));
	});
}

function start(command, args, options) {
	const child = spawn(command, args, { ...options, stdio: "inherit" });
	const tracked = { child, result: null, done: null };
	tracked.done = new Promise((resolve) => {
		const finish = (result) => { tracked.result ??= result; resolve(tracked.result); };
		child.once("error", (error) => finish({ code: 1, error }));
		child.once("exit", (code, signal) => finish({ code: code ?? 1, signal }));
	});
	return tracked;
}

async function stop(tracked) {
	if (!tracked || tracked.result) return;
	tracked.child.kill("SIGTERM");
	await Promise.race([tracked.done, delay(3000, undefined, { ref: false })]);
	if (!tracked.result) { tracked.child.kill("SIGKILL"); await tracked.done; }
}

export async function startDesktop({ root = ROOT, env = process.env } = {}) {
	const port = env.PORT ?? "3000";
	if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) throw new Error("PORT must be between 1 and 65535.");
	const origin = `http://127.0.0.1:${Number(port)}`;
	const electron = createRequire(path.join(root, "package.json"))("electron");
	const serverEntry = path.join(root, ".next", "standalone", "server.js");
	const launchEnv = {
		...env, HOSTNAME: "127.0.0.1", PORT: String(Number(port)),
		LH_DATA_DIR: path.resolve(root, env.LH_DATA_DIR || "data"),
		LH_AUTH_FILE: path.resolve(root, env.LH_AUTH_FILE || "auth.json"),
	};
	delete launchEnv.ELECTRON_RUN_AS_NODE;
	delete launchEnv.LH_DEV_URL;
	const controller = new AbortController();
	let signalCode = 130;
	const handlers = ["SIGINT", "SIGTERM"].map((signal) => {
		const handler = () => { signalCode = signal === "SIGINT" ? 130 : 143; controller.abort(); };
		process.on(signal, handler);
		return [signal, handler];
	});
	const interrupted = new Promise((resolve) => controller.signal.addEventListener("abort", () => resolve({ code: signalCode }), { once: true }));
	let server;
	let window;
	try {
		const state = await probe(origin);
		controller.signal.throwIfAborted();
		if (state === "busy") throw new Error(`Port ${port} is occupied or its server is not ready. Stop that service or choose another PORT.`);
		if (state === "offline") {
			if (!existsSync(serverEntry) || !existsSync(path.join(root, ".next", "standalone", ".next", "static"))) {
				throw new Error("Prepare the desktop server first: npm run build && node scripts/build-server.mjs");
			}
			console.log(`[desktop] Starting server at ${origin}`);
			server = start(process.execPath, [serverEntry], { cwd: root, env: { ...launchEnv, NODE_ENV: "production" } });
			const deadline = Date.now() + 30_000;
			while (await probe(origin) !== "ready") {
				controller.signal.throwIfAborted();
				if (server.result) throw server.result.error ?? new Error(`Server exited before becoming ready (code ${server.result.code}).`);
				if (Date.now() >= deadline) throw new Error(`Server did not become ready at ${origin} within 30 seconds.`);
				await delay(200, undefined, { signal: controller.signal });
			}
		} else console.log(`[desktop] Using the existing LearnHarness server at ${origin}`);
		controller.signal.throwIfAborted();
		if (server?.result) throw server.result.error ?? new Error("Server stopped before the window opened.");
		console.log("[desktop] Opening LearnHarness");
		window = start(electron, ["."], { cwd: root, env: { ...launchEnv, LH_DEV_URL: origin } });
		const result = await Promise.race([
			window.done, interrupted,
			...(server ? [server.done.then((result) => { throw result.error ?? new Error(`Server stopped while the window was open (code ${result.code}).`); })] : []),
		]);
		if (result.error) throw result.error;
		return result.code;
	} catch (error) {
		if (controller.signal.aborted) return signalCode;
		throw error;
	} finally {
		await stop(window);
		await stop(server); // An already-running server is never ours to stop.
		for (const [signal, handler] of handlers) process.off(signal, handler);
	}
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
	try { process.exitCode = await startDesktop(); }
	catch (error) { console.error(`[desktop] ${error.message}`); process.exitCode = 1; }
}
