#!/usr/bin/env node
// Unit tests for carrying CC attachments across a rebuild (attachments.ts).

import { randomUUID } from "node:crypto";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSession, openSession } from "cc-session-io";
import { collectCarriedAttachments, placeCarriedAttachments } from "../src/attachments.js";
import { importHistory } from "../src/session-sync.js";

const user = (uuid, text) => ({ type: "user", uuid, message: { role: "user", content: [{ type: "text", text }] } });
const toolResultUser = (uuid, toolUseId = "t1") => ({
	type: "user", uuid,
	message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolUseId, content: "ok" }] },
});
const attach = (uuid, parentUuid, type, filename) => ({
	type: "attachment", uuid, parentUuid, attachment: { type, filename },
});

describe("collectCarriedAttachments", () => {
	it("keeps content-bearing kinds and drops the ones CC regenerates", () => {
		const carried = collectCarriedAttachments([
			user("u1", "review @a.js"),
			attach("a1", "u1", "file", "/a.js"),
			attach("a2", "u1", "skill_listing"),
			attach("a3", "u1", "task_reminder"),
			attach("a4", "u1", "edited_text_file", "/b.js"),
		]);
		// edited_text_file is deliberately not carried: the edit is already in pi's
		// history as a tool call, and it usually hangs off a tool-result record that
		// has no prompt ordinal. See diag/attachment-coverage.mjs.
		assert.deepEqual(carried.map((c) => c.attachment.filename), ["/a.js"]);
	});

	it("counts ordinals over prompts only, skipping tool-result user records", () => {
		const carried = collectCarriedAttachments([
			user("u1", "first"),
			toolResultUser("u2"),
			user("u3", "review @a.js"),
			attach("a1", "u3", "file", "/a.js"),
		]);
		assert.equal(carried[0].userOrdinal, 1);
		assert.equal(carried[0].parentText, "review @a.js");
	});

	it("ignores an attachment whose parent is not a prompt", () => {
		const carried = collectCarriedAttachments([
			user("u1", "first"),
			attach("a1", "missing-uuid", "file", "/a.js"),
		]);
		assert.equal(carried.length, 0);
	});
});

describe("placeCarriedAttachments", () => {
	const carried = [{ attachment: { type: "file", filename: "/a.js" }, userOrdinal: 1, parentText: "review @a.js" }];

	it("resolves the ordinal to an index in the array being imported", () => {
		const attachments = placeCarriedAttachments(carried, [
			{ role: "user", content: "first" },
			{ role: "assistant", content: [{ type: "text", text: "ok" }] },
			{ role: "user", content: [{ type: "text", text: "review @a.js" }] },
		]);
		assert.deepEqual(attachments, [{ afterIndex: 2, attachment: carried[0].attachment }]);
	});

	it("drops it when that prompt changed rather than guessing", () => {
		const attachments = placeCarriedAttachments(carried, [
			{ role: "user", content: "first" },
			{ role: "user", content: "something else entirely" },
		]);
		assert.deepEqual(attachments, []);
	});

	it("drops it when history no longer reaches that prompt", () => {
		const attachments = placeCarriedAttachments(carried, [{ role: "user", content: "first" }]);
		assert.deepEqual(attachments, []);
	});
});

describe("silent-turn reminders", () => {
	it("keys the reminder to the tool result it follows, through a chained attachment", () => {
		const carried = collectCarriedAttachments([
			user("u1", "first"),
			toolResultUser("r1", "toolu_a"),
			attach("a1", "r1", "skill_listing"),
			attach("a2", "a1", "silent_turn_reminder"),
		]);
		assert.deepEqual(carried, [{ attachment: { type: "silent_turn_reminder", filename: undefined }, toolUseId: "toolu_a", steers: [] }]);
	});

	it("places a reminder CC wrote after a queued steer after pi's steer message", () => {
		const queued = { ...attach("q1", "r1", "queued_command"), attachment: { type: "queued_command", prompt: [{ type: "text", text: "steer" }] } };
		const carried = collectCarriedAttachments([
			user("u1", "first"),
			toolResultUser("r1", "toolu_a"),
			queued,
			attach("a1", "q1", "silent_turn_reminder"),
		]);
		assert.deepEqual(carried.map((c) => c.steers), [["steer"]]);
		const messages = [
			{ role: "user", content: "first" },
			{ role: "assistant", content: [{ type: "tool_use", id: "toolu_a", name: "bash", input: {} }] },
			{ role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_a", content: "ok" }] },
			{ role: "user", content: "steer" },
		];
		assert.deepEqual(placeCarriedAttachments(carried, messages).map((a) => a.afterIndex), [3]);
		assert.deepEqual(placeCarriedAttachments(carried, messages.slice(0, 3)), []);
	});

	it("places it after the message holding that result, or drops it when the result is gone", () => {
		const carried = [{ attachment: { type: "silent_turn_reminder" }, toolUseId: "toolu_b", steers: [] }];
		const messages = [
			{ role: "user", content: "first" },
			{ role: "assistant", content: [{ type: "tool_use", id: "toolu_a", name: "bash", input: {} }, { type: "tool_use", id: "toolu_b", name: "bash", input: {} }] },
			{ role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_a", content: "ok" }, { type: "tool_result", tool_use_id: "toolu_b", content: "ok" }] },
		];
		assert.deepEqual(placeCarriedAttachments(carried, messages), [{ afterIndex: 2, attachment: carried[0].attachment }]);
		assert.deepEqual(placeCarriedAttachments(carried, messages.slice(0, 1)), []);
	});

	it("writes the reminder into the rebuilt session right after the tool result", (t) => {
		const cwd = mkdtempSync(join(tmpdir(), "attachment-silent-"));
		t.after(() => rmSync(cwd, { recursive: true, force: true }));
		const session = createSession({ sessionId: randomUUID(), projectPath: cwd, claudeDir: cwd });
		const reminder = { type: "silent_turn_reminder", content: "keep the user posted" };
		importHistory(session, [
			{ role: "user", content: "go", timestamp: 1 },
			{ role: "assistant", content: [{ type: "toolCall", id: "toolu_a", name: "bash", arguments: {} }], stopReason: "toolUse", timestamp: 2 },
			{ role: "toolResult", toolCallId: "toolu_a", toolName: "bash", content: [{ type: "text", text: "ok" }], isError: false, timestamp: 3 },
			{ role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop", timestamp: 4 },
		], undefined, [{ attachment: reminder, toolUseId: "toolu_a", steers: [] }]);
		const records = session.records.filter((r) => r.type === "user" || r.type === "assistant" || r.type === "attachment");
		assert.deepEqual(records.map((r) => r.type), ["user", "assistant", "user", "attachment", "assistant"]);
		assert.deepEqual(records[3].attachment, reminder);
		assert.equal(records[3].parentUuid, records[2].uuid);
		assert.equal(records[4].parentUuid, records[3].uuid);
	});
});

describe("session request-audit records", () => {
	it("keeps attachments and the next parent across uuid-less audit records", (t) => {
		const cwd = mkdtempSync(join(tmpdir(), "attachment-audit-"));
		t.after(() => rmSync(cwd, { recursive: true, force: true }));
		const sessionId = randomUUID();
		const session = createSession({ sessionId, projectPath: cwd, claudeDir: cwd });
		const promptUuid = session.addUserMessage([{ type: "text", text: "review @a.js" }]);
		session.dangerousAppendRecord({ type: "api-request" });
		session.addAttachment({ type: "file", filename: "/a.js" }, { parentUuid: promptUuid });
		session.dangerousAppendRecord({ type: "api-request-shape" });
		const lastUuid = session.addAssistantMessage([{ type: "text", text: "done" }]);
		session.dangerousAppendRecord({ type: "api-request-blob" });
		session.save();

		const reopened = openSession({ sessionId, projectPath: cwd, claudeDir: cwd });
		assert.deepEqual(collectCarriedAttachments(reopened.records), [
			{ attachment: { type: "file", filename: "/a.js" }, userOrdinal: 0, parentText: "review @a.js" },
		]);
		reopened.addUserMessage("next");
		reopened.save();
		assert.equal(reopened.records.at(-1).parentUuid, lastUuid);
	});
});

describe("attachments chained to other attachments", () => {
	it("inherits the ordinal up a run so the whole run keys to one prompt", () => {
		const carried = collectCarriedAttachments([
			user("u1", "first"),
			user("u2", "edit the files"),
			attach("a1", "u2", "file", "/a.js"),
			attach("a2", "a1", "edited_text_file", "/b.js"),
			attach("a3", "a2", "file", "/c.js"),
		]);
		// The uncarried kind still has to resolve, or the run breaks after it.
		assert.deepEqual(carried.map((c) => c.attachment.filename), ["/a.js", "/c.js"]);
		assert.deepEqual(carried.map((c) => c.userOrdinal), [1, 1]);
	});

	it("resolves through a kind it does not carry", () => {
		const carried = collectCarriedAttachments([
			user("u1", "go"),
			attach("a1", "u1", "skill_listing"),
			attach("a2", "a1", "file", "/a.js"),
		]);
		assert.deepEqual(carried.map((c) => c.attachment.filename), ["/a.js"]);
		assert.equal(carried[0].userOrdinal, 0);
	});
});
