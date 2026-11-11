// Carrying Claude Code's own attachments across a session rebuild.
//
// CC expands an `@file` mention itself — pi passes `@` through untouched — and
// writes the expansion as a `type: "attachment"` record in its session file. pi
// never sees it, so rebuilding a session from pi's history drops the file while
// keeping the prompt text that referred to it: the model silently loses
// something it was reasoning about, with nothing logged.
//
// Extracted from index.ts so tests can import it without activating the extension.

import type { JsonlRecord, ImportAttachment } from "cc-session-io";
import { messageContentToText } from "./convert.js";

// `@file` expansions are carried because pi never sees them, so a rebuild is the
// only chance to keep them.
//
// `edited_text_file` is deliberately excluded even though it also carries file
// content. CC writes one after editing a file, and the edit itself is already in
// pi's history as a tool call and its result, so the attachment duplicates context
// the rebuild reproduces anyway.
//
// `silent_turn_reminder` is the system message CC sends after a tool result when
// the model has gone a while without telling the user anything, recorded as an
// attachment on the tool-result record. Dropped, the rebuilt history loses the
// messages CC already sent and no longer matches the cached request from the
// first one on.
//
// Everything else CC rewrites every turn (`skill_listing`, `task_reminder`,
// `agent_listing_delta`, `mcp_instructions_delta`, …) and loses nothing.
const CARRIED = new Set(["file", "silent_turn_reminder"]);

type PromptAnchor = {
	/** Position of the parent among the session's text-bearing user records. */
	userOrdinal: number;
	/** That record's text, to verify the ordinal still points at the same turn. */
	parentText: string;
};
/**
 * A tool-result parent, keyed by the first tool-use id it answers. `steers` are
 * the texts of the steers CC queued in between, in order: CC records a steer as
 * a `queued_command` attachment, while pi holds it as a user message after the
 * tool result, so an attachment past one belongs after that message.
 */
type ToolResultAnchor = { toolUseId: string; steers: string[] };

export type CarriedAttachment = {
	attachment: { type: string; [key: string]: unknown };
} & (PromptAnchor | ToolResultAnchor);

type Rec = Record<string, unknown>;

/** The first tool-use id a user record answers, if it holds tool results. */
function toolResultId(record: Rec): string | undefined {
	if (record.type !== "user") return undefined;
	const content = (record.message as Rec | undefined)?.content;
	if (!Array.isArray(content)) return undefined;
	const block = content.find((b) => (b as Rec)?.type === "tool_result") as Rec | undefined;
	return typeof block?.tool_use_id === "string" ? block.tool_use_id : undefined;
}

/** A user record holding a prompt, as opposed to one holding tool results. */
function userPromptText(record: Rec): string | undefined {
	if (record.type !== "user") return undefined;
	const content = (record.message as Rec | undefined)?.content;
	if (Array.isArray(content) && content.some((b) => (b as Rec)?.type === "tool_result")) return undefined;
	const text = messageContentToText(content as never);
	return text ? text : undefined;
}

/**
 * Carried attachments in a session, each tagged with where its parent
 * sits: a prompt by its position among the text-bearing user records, or a
 * tool-result record by the tool-use id it answers.
 *
 * The ordinal is the mapping key rather than the record index: a rebuild does not
 * reproduce the old record list one-for-one — `importMessages` splits a message
 * carrying tool results into two records, and CC appends records of its own — but
 * the sequence of user prompts is the same conversation either way.
 *
 * Attachments also chain to one another, so an ordinal is resolved transitively up
 * the parent links until it reaches a prompt. Most real attachments are
 * `edited_text_file` records CC writes after editing a file, which have nothing to
 * do with at-mentions; only their position in the conversation matters here.
 */
export function collectCarriedAttachments(records: readonly JsonlRecord[]): CarriedAttachment[] {
	const anchorOf = new Map<string, PromptAnchor | ToolResultAnchor>();
	let ordinal = 0;
	const carried: CarriedAttachment[] = [];

	for (const raw of records) {
		const record = raw as Rec;
		const prompt = userPromptText(record);
		if (prompt !== undefined) {
			anchorOf.set(record.uuid as string, { userOrdinal: ordinal++, parentText: prompt });
			continue;
		}
		const toolUseId = toolResultId(record);
		if (toolUseId !== undefined) {
			anchorOf.set(record.uuid as string, { toolUseId, steers: [] });
			continue;
		}
		if (record.type !== "attachment") continue;
		const parent = record.parentUuid as string | null;
		// Attachments chain to each other — a run of them hangs off one message, and
		// 63 of 179 in real sessions parent to another attachment rather than to a
		// message. Inherit the anchor so the whole run keys to the message that
		// caused it. Recorded for every attachment, not just the ones carried, since
		// a carried one can chain off a `skill_listing` we ignore.
		const anchor = parent === null ? undefined : anchorOf.get(parent);
		if (!anchor) continue;
		const attachment = record.attachment as { type: string; [key: string]: unknown } | undefined;
		anchorOf.set(
			record.uuid as string,
			attachment?.type === "queued_command" && "toolUseId" in anchor
				? { ...anchor, steers: [...anchor.steers, messageContentToText(attachment.prompt as never)] }
				: anchor,
		);

		if (!attachment || !CARRIED.has(attachment.type)) continue;
		carried.push({ attachment, ...anchor });
	}
	return carried;
}

/**
 * Resolve each carried attachment to a position in the array about to be
 * imported — the messages *after* conversion and repair, since that is the index
 * space `importMessages` reads. Repair is idempotent, so an already-repaired array
 * passes through its second run unchanged and the indices stay valid.
 *
 * Deliberately conservative: attaching a file to the wrong turn tells the model it
 * saw something at a point it did not, which is worse than the loss this exists to
 * prevent. So the ordinal has to land on a prompt whose text still matches; any
 * disagreement is dropped rather than approximated. A tool-use id is unique, so
 * a tool-result anchor only has to find the message answering it.
 */
export function placeCarriedAttachments(
	carried: readonly CarriedAttachment[],
	messages: readonly { role: string; content: unknown }[],
): ImportAttachment[] {
	const prompts: { index: number; text: string }[] = [];
	const resultIndex = new Map<string, number>();
	messages.forEach((msg, index) => {
		if (msg.role !== "user") return;
		if (Array.isArray(msg.content) && msg.content.some((b) => (b as Rec)?.type === "tool_result")) {
			for (const b of msg.content as Rec[]) {
				if (b?.type === "tool_result") resultIndex.set(b.tool_use_id as string, index);
			}
			return;
		}
		const text = messageContentToText(msg.content as never);
		if (text) prompts.push({ index, text });
	});

	const attachments: ImportAttachment[] = [];
	for (const item of carried) {
		if ("toolUseId" in item) {
			const index = resultIndex.get(item.toolUseId);
			if (index === undefined) continue;
			const steersFollow = item.steers.every((text, i) => {
				const msg = messages[index + 1 + i];
				return msg?.role === "user" && messageContentToText(msg.content as never) === text;
			});
			if (steersFollow) attachments.push({ afterIndex: index + item.steers.length, attachment: item.attachment });
			continue;
		}
		const candidate = prompts[item.userOrdinal];
		if (!candidate || candidate.text !== item.parentText) continue;
		attachments.push({ afterIndex: candidate.index, attachment: item.attachment });
	}
	return attachments;
}
