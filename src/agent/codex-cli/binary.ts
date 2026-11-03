import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

/** Direct spawning, including GUI launch environments with a sparse PATH. */
export function codexBinary(env: NodeJS.ProcessEnv = process.env): string | null {
	const windows = process.platform === "win32";
	const home = homedir();
	const directories = [
		...(env.PATH ?? "").split(path.delimiter), path.join(home, ".local", "bin"),
		...(windows ? [env.APPDATA ? path.join(env.APPDATA, "npm") : ""]
			: ["/opt/homebrew/bin", "/usr/local/bin", path.join(env.npm_config_prefix ?? path.join(home, ".npm-global"), "bin")]),
	];
	for (const directory of directories.filter(Boolean)) {
		const candidate = path.resolve(directory, windows ? "codex.exe" : "codex");
		try {
			accessSync(candidate, constants.X_OK);
			if (statSync(candidate).isFile()) return candidate;
		} catch { /* Continue discovery. Windows .cmd launchers require a shell and are excluded. */ }
	}
	return null;
}
