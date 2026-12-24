#!/usr/bin/env node
// Cache keep-alive ping against the live API: after a completed turn the bridge
// forks the session and sends one request built like the session's own. The
// ping must read the whole prefix the turn cached, which proves its request
// matches the session's (tools, system prompt, model, settings).
//
// The ping delay is shortened through CLAUDE_BRIDGE_KEEPALIVE_DELAY_MS, and the
// provider config is read from a temporary agent dir.
//
// Requires: pi CLI, Claude Code (for Agent SDK subprocess).

console.log("=== int-cache-keepalive.mjs ===");

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createRpcHarness } from "./lib/rpc-harness.mjs";

const TIMEOUT = 180_000;
const DELAY_MS = 15_000;
const agentDir = mkdtempSync(join(tmpdir(), "pi-claude-bridge-keepalive-agent-"));
mkdirSync(agentDir, { recursive: true });
writeFileSync(join(agentDir, "claude-bridge.json"), JSON.stringify({ provider: { cacheKeepAlivePings: 2 } }));
const cwd = mkdtempSync(join(tmpdir(), "pi-claude-bridge-keepalive-"));

const harness = createRpcHarness({
	name: "cache-keepalive",
	args: ["--model", "claude-bridge/claude-haiku-4-5"],
	cwd,
	defaultTimeout: TIMEOUT,
	env: { PI_CODING_AGENT_DIR: agentDir, CLAUDE_BRIDGE_KEEPALIVE_DELAY_MS: String(DELAY_MS) },
});
const { startAndWait, stop, promptAndWait, waitForMatch, DEBUG_LOG } = harness;

const isPing = (e) => e.type === "extension_ui_request" && e.method === "notify" && /cache keep-alive ping/.test(e.message ?? "");

let failed = false;
try {
	await startAndWait();
	// Padding lifts the prefix past Haiku's 4096-token minimum cacheable length;
	// below it nothing is cached and no ping is scheduled.
	const padding = Array.from({ length: 400 }, (_, i) => `note ${i}: the tide log lists a calm reading.`).join("\n");
	await promptAndWait(`${padding}\n\nIgnore the notes above. Run \`echo tide\` with the bash tool, then reply with one short sentence about the sea.`);
	const first = await waitForMatch(isPing, "first keep-alive ping", DELAY_MS + 60_000);
	console.log(`  ping: ${first.message}`);
	if (first.notifyType !== "info" || !/1\/2: refreshed/.test(first.message)) throw new Error(`first ping missed the cache: ${first.message}`);
	const second = await waitForMatch((e) => isPing(e) && /2\/2/.test(e.message), "second keep-alive ping", DELAY_MS + 60_000);
	console.log(`  ping: ${second.message}`);
	if (second.notifyType !== "info") throw new Error(`second ping missed the cache: ${second.message}`);
	// A real turn after the pings still reads the session's cache.
	await promptAndWait("Now one sentence about mountains.");
	// The pings' fork transcripts are deleted; only the session's own remains.
	const projectDir = join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), "projects", realpathSync(cwd).replace(/[^a-zA-Z0-9]/g, "-"));
	const transcripts = readdirSync(projectDir).filter((f) => f.endsWith(".jsonl"));
	if (transcripts.length !== 1) throw new Error(`expected one transcript, found ${transcripts.join(", ")}`);
	console.log("PASS");
} catch (error) {
	failed = true;
	console.error(`FAIL: ${error.message}`);
	const log = readFileSync(DEBUG_LOG, "utf8").split("\n").filter((l) => l.includes("keepalive")).join("\n");
	if (log) console.error(log);
} finally {
	stop();
	rmSync(agentDir, { recursive: true, force: true });
	rmSync(cwd, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
