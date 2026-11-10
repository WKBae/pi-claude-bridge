import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { renderSkillsBlock, rewriteSkillsSection } from "../src/skills.js";

function skill(name, { disabled = false } = {}) {
	return {
		name,
		description: `${name} description`,
		filePath: `/skills/${name}/SKILL.md`,
		baseDir: `/skills/${name}`,
		sourceInfo: { source: "test", scope: "temporary", origin: "top-level" },
		disableModelInvocation: disabled,
	};
}

describe("skills block rendering", () => {
	it("keeps the native read-tool instruction for AskClaude", () => {
		const result = renderSkillsBlock([skill("browser")], "native");
		assert.match(result, /Use the read tool to load/);
		assert.doesNotMatch(result, /mcp__custom-tools__read/);
	});

	it("emits nothing without a usable reader or visible skills", () => {
		assert.equal(renderSkillsBlock([skill("browser")], "none"), undefined);
		assert.equal(renderSkillsBlock([], "native"), undefined);
		assert.equal(renderSkillsBlock([skill("hidden", { disabled: true })], "native"), undefined);
	});

	it("uses Pi's XML escaping", () => {
		const escaped = skill("browser");
		escaped.description = "read <this> & that";
		assert.match(renderSkillsBlock([escaped], "native"), /read &lt;this&gt; &amp; that/);
	});
});

describe("skills section reader hint", () => {
	const section = (hint) => `<skills>\nThe following skills provide specialized instructions.\n${hint} when the task matches its description.\n<available_skills>\n</available_skills>\n</skills>`;
	const READ_HINT = "Use the read tool to load a skill's file";
	const BASH_HINT = "Use bash to load a skill's file";

	it("names the MCP tool for each served reader", () => {
		assert.match(rewriteSkillsSection(section(READ_HINT), ["read", "bash"]), /Use the read tool \(mcp__custom-tools__read\) to load/);
		assert.match(rewriteSkillsSection(section(BASH_HINT), ["bash"]), /Use bash \(mcp__custom-tools__bash\) to load/);
	});

	it("leaves a reader Claude Code does not serve as written", () => {
		assert.equal(rewriteSkillsSection(section(READ_HINT), ["bash"]), section(READ_HINT));
	});

	it("leaves the same sentence outside the skills section as written", () => {
		const prompt = `${READ_HINT}.\n\n<project_context>\n${BASH_HINT}.\n</project_context>\n\n${section(READ_HINT)}`;
		const rewritten = rewriteSkillsSection(prompt, ["read", "bash"]);
		assert.ok(rewritten.startsWith(`${READ_HINT}.\n\n<project_context>\n${BASH_HINT}.\n</project_context>`));
		assert.match(rewritten, /Use the read tool \(mcp__custom-tools__read\)/);
	});
});
