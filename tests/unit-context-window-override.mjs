import { it } from "node:test";
import assert from "node:assert/strict";
import activate, { __test } from "../src/index.js";

it("a modelOverrides contextWindow does not change the id requested from Claude Code", async (t) => {
	let provider;
	activate({
		on: () => {},
		registerProvider: (_name, config) => { provider = config; },
		registerTool: () => {},
		registerEntryRenderer: () => {},
	});
	let requested;
	__test.setQuery(({ options }) => {
		requested = options.extraArgs.model;
		const gen = (async function* () {
			yield { type: "system", subtype: "init", session_id: options.sessionId ?? options.resume };
			yield { type: "result", subtype: "success", is_error: false, result: "ok" };
		})();
		gen.interrupt = async () => {};
		gen.close = () => {};
		return gen;
	});
	t.after(() => __test.setQuery(null));

	const request = async (id, contextWindow) => {
		const model = { ...provider.models.find((m) => m.id === id), contextWindow };
		await provider.streamSimple(model, { messages: [{ role: "user", content: "hi", timestamp: 0 }], tools: [] }, { sessionId: `override-${id}` }).result();
		return requested;
	};
	assert.equal(await request("claude-opus-5", 150_000), "claude-opus-5[1m]");
	assert.equal(await request("claude-haiku-4-5", 1_000_000), "claude-haiku-4-5");
});
