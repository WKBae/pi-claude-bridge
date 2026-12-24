import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { createSession, getSessionPath } from "cc-session-io";
import { CacheKeepAlive } from "../src/cache-keepalive.js";
import activate, { __test } from "../src/index.js";

const DELAY = 50;
const tick = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

describe("CacheKeepAlive", () => {
	it("pings once per delay while pings hit, up to the cap", async () => {
		const keepAlive = new CacheKeepAlive(DELAY);
		const attempts = [];
		keepAlive.arm("s", Date.now(), 2, async (_signal, attempt) => {
			attempts.push(attempt);
			return { requestAt: Date.now(), hit: true };
		});
		await tick(DELAY * 4);
		assert.deepEqual(attempts, [1, 2]);
	});

	it("stops after a miss", async () => {
		const keepAlive = new CacheKeepAlive(DELAY);
		const attempts = [];
		keepAlive.arm("s", Date.now(), 3, async (_signal, attempt) => {
			attempts.push(attempt);
			return { requestAt: Date.now(), hit: false };
		});
		await tick(DELAY * 4);
		assert.deepEqual(attempts, [1]);
	});

	it("cancel drops the timer and aborts a ping in flight", async () => {
		const keepAlive = new CacheKeepAlive(DELAY);
		let pinged = false;
		keepAlive.arm("a", Date.now(), 1, async () => { pinged = true; return null; });
		keepAlive.cancel("a");
		let aborted = false;
		keepAlive.arm("b", Date.now(), 2, (signal) => new Promise((resolve) => {
			signal.addEventListener("abort", () => { aborted = true; resolve({ requestAt: Date.now(), hit: true }); });
		}));
		await tick(DELAY * 1.5);
		keepAlive.cancel("b");
		await tick(DELAY * 2);
		assert.equal(pinged, false);
		assert.equal(aborted, true);
	});

	it("skips a ping whose timer fired long after the cache expired", async () => {
		let clock = 0;
		const keepAlive = new CacheKeepAlive(DELAY, () => clock);
		let pinged = false;
		keepAlive.arm("s", 0, 1, async () => { pinged = true; return null; });
		clock = DELAY + 61_000;
		await tick(DELAY * 2);
		assert.equal(pinged, false);
	});

	it("does not ping when the cap is zero", async () => {
		const keepAlive = new CacheKeepAlive(DELAY);
		let pinged = false;
		keepAlive.arm("s", Date.now(), 0, async () => { pinged = true; return null; });
		await tick(DELAY * 2);
		assert.equal(pinged, false);
	});
});

describe("arming after a completed provider query", () => {
	const KEY = Symbol.for("claude-bridge:cacheKeepAlive");
	const handlers = {};
	let providerConfig;
	activate({
		on: (name, fn) => { (handlers[name] ??= []).push(fn); },
		registerProvider: (_name, config) => { providerConfig = config; },
		registerEntryRenderer: () => {},
		events: { emit: () => {} },
	});
	const model = providerConfig.models[0];

	/** Answers one prompt, writing the transcript records Claude Code would. */
	function answerOnce({ prompt, options }) {
		const sessionId = options.sessionId ?? options.resume;
		const path = getSessionPath(sessionId, options.cwd, process.env.CLAUDE_CONFIG_DIR);
		let parentUuid = null;
		const record = (role, content, uuid) => {
			const builder = createSession({ projectPath: options.cwd, sessionId });
			if (role === "assistant") builder.addAssistantMessage(content);
			else builder.addUserMessage(content);
			const value = { ...builder.records[0], ...(uuid ? { uuid } : {}), parentUuid };
			parentUuid = value.uuid;
			mkdirSync(dirname(path), { recursive: true });
			appendFileSync(path, JSON.stringify(value) + "\n");
			return value;
		};
		const gen = (async function* () {
			const input = prompt[Symbol.asyncIterator]();
			const initial = (await input.next()).value;
			void input.next().catch(() => {});
			record("user", initial.message.content, initial.uuid);
			yield { type: "system", subtype: "init", session_id: sessionId };
			yield { type: "user", isReplay: true, parent_tool_use_id: null, uuid: initial.uuid, session_id: sessionId, message: initial.message };
			const usage = { input_tokens: 2, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 5000 };
			const streamed = (event) => ({ type: "stream_event", parent_tool_use_id: null, session_id: sessionId, event });
			yield streamed({ type: "message_start", message: { id: "msg_1", model: model.id, usage } });
			yield streamed({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
			yield streamed({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "answer" } });
			const content = [{ type: "text", text: "answer" }];
			yield { type: "assistant", parent_tool_use_id: null, uuid: record("assistant", content).uuid, session_id: sessionId, message: { id: "msg_1", model: model.id, content } };
			yield streamed({ type: "content_block_stop", index: 0 });
			yield streamed({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage });
			yield streamed({ type: "message_stop" });
			yield { type: "result", subtype: "success", is_error: false, result: "answer", session_id: sessionId };
		})();
		gen.interrupt = async () => {};
		gen.close = () => {};
		return gen;
	}

	async function armedBy(t, sessionId) {
		const armed = [];
		const previous = globalThis[KEY];
		globalThis[KEY] = { arm: (key) => armed.push(key), cancel: () => {} };
		__test.setQuery(answerOnce);
		t.after(() => {
			globalThis[KEY] = previous;
			__test.setQuery(null);
			__test.resetSharedSession();
		});
		const context = { messages: [{ role: "user", content: "hi", timestamp: 1 }], tools: [] };
		const reply = await providerConfig.streamSimple(model, context, { sessionId }).result();
		assert.equal(reply.stopReason, "stop", reply.errorMessage);
		await tick(20);
		return armed;
	}

	it("arms for a session pi started", async (t) => {
		const ctx = { cwd: process.cwd(), sessionManager: { getSessionId: () => "pi-session" } };
		for (const fn of handlers.session_start) fn({}, ctx);
		t.after(() => { for (const fn of handlers.session_shutdown) fn({}, ctx); });
		assert.deepEqual(await armedBy(t, "pi-session"), ["pi-session"]);
	});

	it("does not arm for a session id pi never started", async (t) => {
		assert.deepEqual(await armedBy(t, "extension-call"), []);
	});
});
