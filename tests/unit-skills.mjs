import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { renderSkillsBlock } from "../src/skills.js";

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
		assert.ok(result?.startsWith("The following skills"));
		assert.match(result, /Use the read tool to load/);
		assert.match(result, /<location>\/skills\/browser\/SKILL\.md<\/location>/);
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
