#!/usr/bin/env node

/**
 * Gaps the agent_start capture does NOT close, pinned so the boundary is explicit.
 *
 * AskClaude resolves the calling agent's system prompt against the recorded captures
 * to forward that agent's skills. The agent_start record keys the prompt pi renders
 * from the final before_agent_start options (ctx.getSystemPrompt()), which fixes the
 * widened-dispatch case (see unit-agent-start-capture.mjs). The shapes that still fall
 * outside it, where AskClaude fails rather than forwarding no skills:
 *
 * 1. Tail-stripped inheritance (issue #88): a child embedding its parent prompt minus
 *    pi's per-session tail (skills catalogue, cwd footer) matches no full-prompt key.
 *    (gotgenes/pi-subagents strips the tail; elidickinson/pi-subagents embeds
 *    verbatim and is covered by the agent_start record.)
 * 2. A prompt composed entirely outside pi's before_agent_start pipeline (issue #102's
 *    pi-web-ui shape) is neither a rendered-options key, a handler-returned force
 *    (which agent_start does capture — see the force test below), nor an embedding.
 * 3. A prompt that changes AFTER turn_start (issue #91's remaining shape): turn_start
 *    re-keys every turn (first included), but a prompt rewritten between turn_start and
 *    the stream call — an extension context-event handler or a forced-prompt projection
 *    on newer pi — is seen by no boundary.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { activateWithMockPi } from "./lib/mock-pi.mjs";

const { __test } = await import("../src/index.js");

const section = (name, content) => `<${name}>\n${content}\n</${name}>`;
const parentSections = [
	`You are a coding assistant running inside pi, a coding agent harness. You help users by reading files, executing commands, editing code, and writing new files.`,
	section("tools", "- read: Read a file\n- bash: Run commands\n\nIn addition to the tools above, you may have access to other custom tools depending on the project."),
	section("rules", "- Use bash for file operations like ls, rg, find\n- Be concise in your responses"),
	section("docs", "Pi documentation (read only when the user asks about pi itself):\n- Main documentation: /pi/README.md"),
	section("project_context", "Project-specific instructions and guidelines:\n\n<project_instructions path=\"/parent/AGENTS.md\">\nParent rules.\n</project_instructions>"),
	section("skills", "The following skills provide specialized instructions for specific tasks.\n\n<available_skills>\n  <skill>\n    <name>deploy</name>\n    <description>Deploy the application.</description>\n  </skill>\n</available_skills>"),
	section("cwd", "/parent"),
];
const PARENT_PROMPT = parentSections.join("\n\n");
const STRIPPED_PARENT = parentSections.slice(0, 5).join("\n\n");
const CHILD_WRAPPER = `<active_agent name=\"Explore\"/>\n\n# Environment\nWorking directory: /child\nGit repository: yes\nBranch: main\nPlatform: darwin`;
const STRIPPED_CHILD = `${STRIPPED_PARENT}\n\n${CHILD_WRAPPER}`;

describe("agent_start capture — documented gaps", () => {
	it("makes isolated subagent captures resolve via the shared registry (#64)", async () => {
		const parent = activateWithMockPi();
		// An isolated agent re-evaluates the module; its records land in the same
		// process-wide registry the pinned stream resolves against.
		const { default: activateFresh, __test: freshTest } = await import("../src/index.js?isolated-child");
		const child = activateWithMockPi(activateFresh);

		const isolatedPrompt = "You are an isolated smoke-test agent. Respond with ZZ_ISO_OK.";
		child.get("before_agent_start")({ systemPrompt: isolatedPrompt, systemPromptOptions: {} });
		child.get("agent_start")({}, { getSystemPrompt: () => isolatedPrompt });

		assert.ok(freshTest.promptCaptures.resolve(isolatedPrompt), "the child instance recorded its own prompt");
		assert.ok(
			__test.promptCaptures.resolveOrDerive(isolatedPrompt),
			"the shared registry the pinned stream resolves against resolves the child's prompt",
		);
		assert.equal(freshTest.promptCaptures, __test.promptCaptures, "both instances share one capture registry");
	});

	it("does not match a child embedding a tail-stripped parent prompt (#88)", () => {
		const handlers = activateWithMockPi();
		handlers.get("before_agent_start")({ systemPrompt: PARENT_PROMPT, systemPromptOptions: {} });
		handlers.get("agent_start")({}, { getSystemPrompt: () => PARENT_PROMPT });

		// gotgenes/pi-subagents inheritedIdentity embeds the parent minus the per-session tail.
		assert.throws(
			() => __test.promptCaptures.resolveOrDerive(STRIPPED_CHILD),
			/no capture/,
			"the full assembled prompt is not a substring of its tail-stripped embedding",
		);
	});

	it("does capture a handler-returned wholesale replacement: it resolves via the agent_start key", () => {
		const handlers = activateWithMockPi();
		handlers.get("before_agent_start")({ systemPrompt: "pi rendered prompt", systemPromptOptions: {} });
		// A before_agent_start handler that RETURNS a system prompt forces it as the request
		// head, and pi renders ctx.getSystemPrompt() as exactly that forced text
		// (buildSystemPromptState returns forceSystemPrompt verbatim).
		handlers.get("agent_start")({}, { getSystemPrompt: () => "forced replacement prompt owning the request head" });

		const capture = __test.promptCaptures.resolve("forced replacement prompt owning the request head");
		assert.ok(capture, "the forced text becomes a capture key at agent_start");
	});

	it("does not rescue a prompt composed outside the before_agent_start pipeline (#102 shape)", () => {
		const handlers = activateWithMockPi();
		handlers.get("before_agent_start")({ systemPrompt: "pi rendered prompt", systemPromptOptions: {} });
		handlers.get("agent_start")({}, { getSystemPrompt: () => "pi rendered prompt" });

		// A host composing the prompt from its own template outside pi's pipeline —
		// neither a rendered-options key, a handler-returned force, nor an embedding.
		assert.throws(
			() => __test.promptCaptures.resolveOrDerive("host-composed prompt owning the request head"),
			/no capture/,
			"out-of-pipeline composition is neither a recorded key nor an embedding of one",
		);
	});

	it("does not see a prompt replaced between turn_start and the stream call (#91 remaining shape)", () => {
		const handlers = activateWithMockPi();
		handlers.get("before_agent_start")({ systemPrompt: "turn-1 prompt", systemPromptOptions: {} });
		handlers.get("agent_start")({}, { getSystemPrompt: () => "turn-1 prompt" });
		handlers.get("turn_start")({}, { sessionManager: { getSessionId: () => "pi-session" }, getSystemPrompt: () => "turn-2 rendered prompt" });
		assert.ok(__test.promptCaptures.resolveOrDerive("turn-2 rendered prompt"), "the turn_start record resolves");

		// A rewrite landing after turn_start — a context-event handler replacing the
		// system message, or a forced-prompt projection on newer pi — is seen by no
		// recording boundary. When it neither is nor embeds a known key, it throws.
		assert.throws(
			() => __test.promptCaptures.resolveOrDerive("replacement head installed by a context handler"),
			/no capture/,
			"post-turn_start rewrites are seen by no recording boundary",
		);
	});
});
