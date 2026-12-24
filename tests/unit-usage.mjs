/**
 * Tests for updateUsage in src/usage.ts.
 * Pins: reasoning is read only from the nested output_tokens_details.thinking_tokens
 * shape, never from a flat thinking_tokens or a reasoning_tokens field; reasoning
 * tokens stay out of totalTokens (they are a subset of output_tokens); cachePct
 * divides by zero-safe prompt tokens; and a partial usage frame only overwrites
 * the counters it actually carries. lastContextUsage follows pi's own context
 * accounting when it picks the usage a rebuilt transcript is stamped with.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { lastContextUsage, updateUsage } from "../src/usage.js";

// pi-ai bills per million tokens, so a rate of 1_000_000 makes one token cost exactly 1
// and keeps the expected totals below readable.
const model = {
	api: "anthropic-messages", provider: "anthropic", id: "claude-haiku-4-5",
	cost: { input: 1_000_000, output: 2_000_000, cacheRead: 0, cacheWrite: 0 },
};

const emptyOutput = () => ({
	usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
});

describe("updateUsage", () => {
	it("maps the counters and keeps thinking tokens out of the total and the bill", () => {
		const output = emptyOutput();
		const report = updateUsage(output, {
			input_tokens: 10, output_tokens: 100, cache_read_input_tokens: 30, cache_creation_input_tokens: 40,
			output_tokens_details: { thinking_tokens: 40 },
		}, model);

		assert.deepEqual(
			[output.usage.input, output.usage.output, output.usage.cacheRead, output.usage.cacheWrite],
			[10, 100, 30, 40],
		);
		assert.equal(output.usage.reasoning, 40);
		assert.equal(report.reasoning, 40);
		// Thinking tokens are a subset of output_tokens, not additional tokens.
		assert.equal(output.usage.totalTokens, 180);
		// 10 input at 1 plus 100 output at 2. Folding the 40 reasoning tokens into output
		// would bill 290 instead, which is the regression a zero-rate model cannot catch.
		assert.equal(output.usage.cost.total, 210);
	});

	it("ignores flat thinking_tokens and reasoning_tokens, which no SDK version emits", () => {
		const output = emptyOutput();
		// The flat thinking_tokens is the exact shape the old code read; reading either would
		// mean the nesting contract was misunderstood again.
		updateUsage(output, { output_tokens: 100, thinking_tokens: 40, reasoning_tokens: 40 }, model);
		assert.equal(output.usage.reasoning, undefined);
	});

	it("reports the cache share of the prompt, and zero when there is no prompt", () => {
		assert.equal(updateUsage(emptyOutput(), { input_tokens: 25, cache_read_input_tokens: 75 }, model).cachePct, 75);
		assert.equal(updateUsage(emptyOutput(), { output_tokens: 10 }, model).cachePct, 0);
	});

	it("only overwrites counters the frame actually carries", () => {
		const output = emptyOutput();
		output.usage.input = 5;
		// The three call sites read different subsets of the usage shape, so a partial frame must not zero the others.
		updateUsage(output, { output_tokens: 7 }, model);
		assert.equal(output.usage.input, 5);
	});

	it("prices mixed cache writes and preserves the one-hour subset across partial frames", () => {
		const output = emptyOutput();
		const priced = { ...model, cost: { input: 1_000_000, output: 2_000_000, cacheRead: 0, cacheWrite: 1_250_000 } };
		updateUsage(output, {
			input_tokens: 10, output_tokens: 20, cache_creation_input_tokens: 100,
			cache_creation: { ephemeral_1h_input_tokens: 40 },
		}, priced);
		assert.equal(output.usage.cacheWrite, 100);
		assert.equal(output.usage.cacheWrite1h, 40);
		assert.equal(output.usage.totalTokens, 130, "one-hour writes are already in cacheWrite");
		assert.equal(output.usage.cost.cacheWrite, 60 * 1.25 + 40 * 2);
		assert.equal(output.usage.cost.total, 10 + 20 * 2 + 155);

		for (const frame of [{ output_tokens: 30 }, { cache_creation: null }, { cache_creation: { ephemeral_1h_input_tokens: null } }]) {
			updateUsage(output, frame, priced);
			assert.equal(output.usage.cacheWrite1h, 40);
			assert.equal(output.usage.totalTokens, 140);
			assert.equal(output.usage.cost.cacheWrite, 155);
			assert.equal(output.usage.cost.total, 10 + 30 * 2 + 155);
		}

		updateUsage(output, { cache_creation: { ephemeral_1h_input_tokens: 0 } }, priced);
		assert.equal(output.usage.cacheWrite1h, 0, "explicit zero replaces the subset");
		assert.equal(output.usage.cost.cacheWrite, 125);
		assert.equal(output.usage.cost.total, 195);
		assert.equal(output.usage.totalTokens, 140);
	});

	it("keeps the one-hour subset within a smaller replacement cache-write total", () => {
		const output = emptyOutput();
		updateUsage(output, { cache_creation_input_tokens: 100, cache_creation: { ephemeral_1h_input_tokens: 40 } }, model);
		updateUsage(output, { cache_creation_input_tokens: 10 }, model);
		assert.equal(output.usage.cacheWrite1h, 10);
		assert.equal(output.usage.totalTokens, 10);
		updateUsage(output, { cache_creation_input_tokens: 0 }, model);
		assert.equal(output.usage.cacheWrite1h, 0);
		assert.equal(output.usage.totalTokens, 0);
	});

	it("omits reasoning for a frame that carries none, even after one that did", () => {
		const output = emptyOutput();
		updateUsage(output, { output_tokens: 100, output_tokens_details: { thinking_tokens: 40 } }, model);
		const report = updateUsage(output, { output_tokens: 120 }, model);

		// output.usage.reasoning deliberately keeps the earlier 40; the report must not,
		// or the debug line reprints a stale count on every later frame.
		assert.equal(report.reasoning, undefined);
		assert.equal(output.usage.reasoning, 40);
	});
});

describe("lastContextUsage", () => {
	const user = (content) => ({ role: "user", content, timestamp: 0 });
	const assistant = (usage, stopReason = "stop") => ({
		role: "assistant", content: [{ type: "text", text: "ok" }], stopReason, timestamp: 0,
		usage: { output: 10, cacheRead: 0, cacheWrite: 0, ...usage, totalTokens: 0 },
	});

	it("maps the latest assistant's usage onto Claude Code's counters", () => {
		const measured = lastContextUsage([
			user("a"), assistant({ input: 1 }), user("b"), assistant({ input: 3, cacheRead: 900, cacheWrite: 40 }), user("c"),
		]);
		assert.deepEqual(measured, {
			usage: { input_tokens: 3, output_tokens: 10, cache_read_input_tokens: 900, cache_creation_input_tokens: 40 },
			index: 3,
		});
	});

	it("skips aborted, errored and zero-usage turns", () => {
		const measured = lastContextUsage([
			user("a"), assistant({ input: 5 }),
			assistant({ input: 9 }, "aborted"), assistant({ input: 9 }, "error"), assistant({ input: 0, output: 0 }),
		]);
		assert.equal(measured?.usage.input_tokens, 5);
		assert.equal(measured?.index, 1);
	});

	// After compaction the kept assistants measured the context before it, which can sit
	// at the blocking limit; stamping that would make Claude Code refuse the compacted session.
	it("ignores assistants from before the latest compaction summary", () => {
		const summary = [{ type: "text", text: "The conversation history before this point was compacted into the following summary:\n\n<summary>\nx\n</summary>" }];
		assert.equal(lastContextUsage([assistant({ input: 190_000 }), user(summary), user("next")]), undefined);
		assert.equal(lastContextUsage([user(summary), assistant({ input: 4 })])?.usage.input_tokens, 4);
	});

	it("returns undefined when no assistant measured anything", () => {
		assert.equal(lastContextUsage([user("a")]), undefined);
	});
});
