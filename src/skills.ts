import { formatSkillsForPrompt, type Skill } from "@earendil-works/pi-coding-agent";

export const MCP_SERVER_NAME = "custom-tools";
export const MCP_TOOL_PREFIX = `mcp__${MCP_SERVER_NAME}__`;

export type SkillReadTool = "native" | "none";

export function renderSkillsBlock(skills: Skill[], readTool: SkillReadTool): string | undefined {
	if (readTool === "none" || skills.length === 0) return undefined;
	const block = formatSkillsForPrompt(skills).trim();
	return block || undefined;
}

// The skills whose entry pi rendered into `prompt`. Matching each skill's whole entry,
// rather than the block's tag, keeps a context file that quotes the tag from counting
// and leaves out skills the prompt does not list.
export function skillsListedIn(prompt: string, skills: Skill[]): Skill[] {
	return skills.filter((skill) => {
		const block = formatSkillsForPrompt([skill]);
		const start = block.indexOf("  <skill>");
		const end = block.indexOf("</available_skills>");
		return start >= 0 && end > start && prompt.includes(block.slice(start, end));
	});
}

/** The sentence pi's skills catalogue uses to name the tool that opens a skill file. */
const SKILL_READER_HINTS: ReadonlyArray<readonly [tool: string, hint: string, named: string]> = [
	["read", "Use the read tool to load a skill's file", `Use the read tool (${MCP_TOOL_PREFIX}read) to load a skill's file`],
	["bash", "Use bash to load a skill's file", `Use bash (${MCP_TOOL_PREFIX}bash) to load a skill's file`],
];

/** Name the MCP tool in the reader hint of pi's `<skills>` section, for each reader
 *  Claude Code serves over MCP. Text outside that section is left as written. */
export function rewriteSkillsSection(systemPrompt: string, servedTools: readonly string[]): string {
	return systemPrompt.replace(/<skills>\n[\s\S]*?\n<\/skills>/g, (section) => {
		let rewritten = section;
		for (const [tool, hint, named] of SKILL_READER_HINTS) {
			if (servedTools.includes(tool)) rewritten = rewritten.replace(hint, named);
		}
		return rewritten;
	});
}
