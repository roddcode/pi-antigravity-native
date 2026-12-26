// Run before pushing: `node scripts/preflight.mjs`. It repeats locally what has broken CI: the other Node version, and slow machines.
//
//   1. type check
//   2. the whole suite on this Node and on Node 22 (found through NODE22 or nvm; missing is a failure, not a skip)
//   3. the process-driven tests on both versions with every CPU core kept busy; the machine is slow for a few minutes
import { spawn, spawnSync } from "node:child_process";
import { existsSync, globSync, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const ROUNDS = Number(process.env.ROUNDS ?? 2);
const all = globSync("tests/*.test.ts").sort();
const processDriven = all.filter((file) => /account-usage|acp-integration|extension|image|protocol-fidelity|quota|search/.test(file));

function findNode22() {
	const roots = [process.env.NVM_HOME && path.join(process.env.NVM_HOME, "installs"), process.env.NVM_HOME, path.join(os.homedir(), ".nvm", "versions", "node"), process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Author Software", "nvm", "installs")];
	const found = roots.filter((root) => root && existsSync(root)).flatMap((root) =>
		readdirSync(root).filter((name) => /^v22\.\d+\.\d+$/.test(name)).map((name) => path.join(root, name, process.platform === "win32" ? "node.exe" : "bin/node")));
	return process.env.NODE22 ?? found.filter((file) => existsSync(file)).at(-1);
}

function runTests(node, files, label) {
	// Node 22 strips types without a flag only since 22.18.
	const env = { ...process.env, NODE_OPTIONS: node === process.execPath ? "" : "--experimental-strip-types --no-warnings" };
	delete env.NODE_TEST_CONTEXT;
	const run = spawnSync(node, ["--test", "--test-reporter=tap", ...files], { env, encoding: "utf8", maxBuffer: 1 << 28 });
	const count = (name) => Number(new RegExp(`^# ${name} (\\d+)`, "m").exec(run.stdout)?.[1] ?? NaN);
	// A cancelled test also fails CI, although "fail" stays at 0.
	const ok = run.status === 0 && count("fail") === 0 && count("cancelled") === 0;
	console.log(`${ok ? "ok  " : "FAIL"} ${label}: ${count("pass")} pass, ${count("fail")} fail, ${count("cancelled")} cancelled, ${count("skipped")} skipped`);
	if (!ok) console.log((run.stdout.match(/^ *not ok .*$(?:\n(?! *(?:not )?ok ).*$){0,12}/gm) ?? [run.stderr]).slice(0, 6).join("\n"));
	return ok;
}

const results = [];
const tsc = spawnSync(process.execPath, ["node_modules/typescript/bin/tsc", "--noEmit"], { encoding: "utf8" });
results.push(tsc.status === 0);
console.log(`${tsc.status === 0 ? "ok  " : "FAIL"} type check${tsc.stdout}`);
results.push(runTests(process.execPath, all, `suite, Node ${process.version}`));
const node22 = findNode22();
if (node22) results.push(runTests(node22, all, "suite, Node 22"));
else {
	console.log("FAIL Node 22 not found: install it or set NODE22=/path/to/node");
	results.push(false);
}
const load = Array.from({ length: os.cpus().length * 2 }, () => spawn(process.execPath, ["-e", "for(;;){}"], { stdio: "ignore" }));
try {
	for (let round = 1; round <= ROUNDS; round += 1) {
		const node = round % 2 && node22 ? node22 : process.execPath;
		results.push(runTests(node, processDriven, `busy machine, round ${round}`));
	}
} finally {
	for (const child of load) child.kill("SIGKILL");
}
if (results.includes(false)) {
	console.log("\npreflight failed: do not push");
	process.exit(1);
}
console.log("\npreflight passed");
