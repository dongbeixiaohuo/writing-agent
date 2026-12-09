import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  EXPERT_INSTRUCTION_CATALOG,
  buildExpertInstructions,
} from "../src/expert-instructions.js";

describe("expert instruction migration", () => {
  it('reviews process commentary semantically while preserving factual limits and real quotations', () => {
    for (const role of ['draft', 'central_revision'] as const) {
      const instruction = buildExpertInstructions(role);
      assert.match(instruction, /保留会改变理解的对象、时间、比较口径或结论强弱/u);
      assert.match(instruction, /原话按原句引用.*查阅范围和待核状态写在给作者的记录里/u);
    }
    const editor = buildExpertInstructions('review_editor');
    assert.match(editor, /末节与结尾.*开头的追问/);
    assert.doesNotMatch(editor, /材料是否支持|逐段检查成稿中的工作备注/);
    const humanizer = buildExpertInstructions('language_review');
    assert.match(humanizer, /假设仍然写成假设/);
    assert.match(humanizer, /数字口径和真实引语/);
    assert.match(humanizer, /不要把对称句换成另一种对称句/);
    assert.doesNotMatch(humanizer, /并说明保留了什么|先指出具体问题/);
  });
  it('plans information progression instead of turning limited personal material into abstract filler', () => {
    const outline = buildExpertInstructions('outline');
    const draft = buildExpertInstructions('draft');
    assert.match(outline, /每一部分新增的信息/u);
    assert.match(outline, /不能把.*不虚构.*扩大为.*禁止具体表达/u);
    assert.match(draft, /第一人称判断.*亲历事件.*区分/u);
    assert.match(draft, /没有授权亲历.*不等于.*禁止具体表达/u);
    assert.match(draft, /不得为了.*字数.*扩写/u);
    assert.match(draft, /用户明确要求的.*篇幅.*仍须尊重/u);
  });

  it('keeps editorial focus, publication cold-read and reader reactions distinct', () => {
    const editor = buildExpertInstructions('review_editor');
    assert.match(editor, /换掉了哪个人群或处境/u);
    assert.match(editor, /改向能改变处境的人说话.*怎么帮到原来那群人.*照留/u);
    assert.match(editor, /只留下判断或追问时，无须补做法/u);
    assert.match(buildExpertInstructions('review_publish'), /改变|句子难以理解的语病/u);
    assert.doesNotMatch(buildExpertInstructions('review_publish'), /全文承诺兑现|逐段检查|传播目标/u);
    assert.doesNotMatch(buildExpertInstructions('review_reader'), /可以质疑.*提纲.*文风/u);
    assert.match(buildExpertInstructions('review_reader'), /想划走就停.*没感觉也可以直说/u);
  });

  it('prioritizes removing repetition over a director-generated word-count target', () => {
    for (const role of ['director', 'central_revision'] as const) {
      const instruction = buildExpertInstructions(role);
      assert.match(instruction, /不得为了.*字数.*扩写/u, role);
      assert.match(instruction, /没有新增.*信息.*缩短/u, role);
      assert.match(instruction, /用户明确要求.*不能擅自/u, role);
    }
    assert.match(buildExpertInstructions('director'), /提纲.*需要改变.*重新确认/u);
    assert.match(buildExpertInstructions('language_review'), /只做局部语言修改/u);
  });

  it('separates publishable prose from internal material audit notes without erasing factual uncertainty', () => {
    const director = buildExpertInstructions('director');
    assert.match(director, /不要求主笔在正文附说明/u);
    assert.match(director, /查有据核对重要事实/u);
    const findings = buildExpertInstructions('fact_check');
    assert.match(findings, /关键事实暂缺依据时写入核查报告/u);
    assert.match(findings, /不为正文加.*未经核查/u);
    assert.match(findings, /期刊或会议是否写对/u);
  });
  it("exposes the core workflow experts with distinct professional instructions", () => {
    const roles = [
      "research",
      "outline",
      "draft",
      "review_editor",
      "review_publish",
      "review_reader",
      "central_revision",
      "language_review",
      "fact_check",
      "director",
    ] as const;

    assert.deepEqual(
      roles.filter((role) => !(role in EXPERT_INSTRUCTION_CATALOG)),
      [],
    );
    const instructions = roles.map((role) => buildExpertInstructions(role));
    assert.equal(new Set(instructions).size, roles.length);
    const research = buildExpertInstructions("research");
    assert.match(research, /现有片段足以支持.*就收手/u);
    assert.match(research, /重要原话或决定论点的细节缺失时再定向回读/u);
    assert.match(research, /不编造人物经历、对话或心理/u);
    assert.match(buildExpertInstructions("central_revision"), /采纳.*不采纳.*理由/u);
  });

  it("maps every specialist role and legacy alias to audited source metadata", () => {
    const specialistRoles = [
      "topic_generator",
      "topic_research",
      "position",
      "concretizer",
      "empathy",
      "title",
      "opening",
      "style_modeler",
      "illustrator",
      "memory",
      "retrospective",
    ] as const;

    for (const role of specialistRoles) {
      const metadata = EXPERT_INSTRUCTION_CATALOG[role];
      assert.equal(metadata.role, role);
      assert.equal(metadata.category, "specialist");
      assert.ok(metadata.sourceFiles.length > 0, `${role} has no source mapping`);
      assert.equal(
        metadata.sourceFiles.every((source) => source.startsWith("claude-runtime/")),
        true,
      );
      assert.ok(buildExpertInstructions(role).length > 300, `${role} is only a slogan`);
    }

    assert.equal(
      buildExpertInstructions("humanizer"),
      buildExpertInstructions("language_review"),
    );
    assert.equal(
      buildExpertInstructions("style-modeler"),
      buildExpertInstructions("style_modeler"),
    );
    assert.throws(() => buildExpertInstructions("not-a-role"), /Unknown expert role/u);
  });

  it("keeps model instructions host-neutral and subordinate to caller protocols", () => {
    const forbiddenHostDependencies =
      /\.claude|claude-runtime|run_manifest|articles\/|\bRead\b|\bWrite\b|\bBash\b|\bPython\b|WebSearch|WebFetch|\.md\b/u;

    for (const role of Object.keys(EXPERT_INSTRUCTION_CATALOG)) {
      const instruction = buildExpertInstructions(role);
      assert.doesNotMatch(instruction, forbiddenHostDependencies, role);
      if (role === 'review_reader') continue; // A simulated reader receives a personal invitation.
      assert.match(instruction, /只补充.*专业判断/u);
      assert.match(instruction, /输出 schema.*提交格式.*工具协议/u);
      assert.match(instruction, /scoped context/u);
      assert.match(instruction, /不虚报联网、阅览、生成和其他操作/u);
    }
  });

  it("preserves the original expert methods instead of reducing them to slogans", () => {
    const editor = buildExpertInstructions("review_editor");
    const publish = buildExpertInstructions("review_publish");
    const reader = buildExpertInstructions("review_reader");
    assert.match(buildExpertInstructions('fact_check'), /作者确认的亲历以作者为来源/u);
    assert.match(editor, /角度有没有自己的发现.*作者的声音/u);
    assert.doesNotMatch(editor, /CTR|完读率/u);
    assert.match(publish, /前后明确矛盾.*关键推理断裂/u);
    assert.doesNotMatch(reader, /提出可讨论的调整建议|每个判断引用/u);
    assert.equal(new Set([editor, publish, reader]).size, 3);

    assert.match(buildExpertInstructions("position"), /推翻.*最强反例.*适用边界/u);
    assert.match(buildExpertInstructions("draft"), /作者声音.*禁止第一人称亲历/u);
    assert.match(buildExpertInstructions("language_review"), /已经自然的地方原样留下[\s\S]*只做局部语言修改/u);
    assert.match(buildExpertInstructions("fact_check"), /当前正文.*锁定标题.*实际选用的配文/u);
    assert.match(buildExpertInstructions("style_modeler"), /不凑条数/u);
    assert.match(buildExpertInstructions("style_modeler"), /连续原文示范/u);
    assert.match(buildExpertInstructions("style_modeler"), /具体动作.*适用情形.*学歪/u);
    assert.doesNotMatch(buildExpertInstructions("style_modeler"), /5—8 条|至少有两篇样文的引文/u);
    assert.match(buildExpertInstructions("style_modeler"), /风格库.*完整风格卡.*当前用户.*明确授权/u);
    assert.match(buildExpertInstructions("style_modeler"), /不要求固定 15 个维度、盲测循环或 verified 状态/u);
    assert.match(buildExpertInstructions("memory"), /只有.*user_edit.*已确认偏好/u);
    assert.match(buildExpertInstructions("retrospective"), /相关性不能写成因果/u);
    assert.match(buildExpertInstructions("illustrator"), /生成失败.*不写假路径.*不声称图片成功/u);
  });

  it('fact checks prioritize real errors and key facts, not ordinary-background paraphrase audits', () => {
    const instructions = buildExpertInstructions('fact_check');
    assert.match(instructions, /核对关键数字、时间、出处、原话和明确归属/u);
    assert.match(instructions, /作者的意见、感受、比喻和清楚的假设照留/u);
    assert.match(instructions, /官方摘要和已保存片段够用.*关键细节仍存疑时才定向补找/u);
    assert.match(instructions, /关键事实暂缺依据时写入核查报告/u);
    assert.match(instructions, /不强求论文和全文/u);
    assert.doesNotMatch(instructions, /关键事实.*必须.*外部证明/u);
    assert.match(instructions, /普通背景和同义表达无需展开/u);
  });

  it("defers unsolicited title candidates in outline and draft without discarding an existing author title", () => {
    for (const role of ["outline", "draft"] as const) {
      const instruction = buildExpertInstructions(role);
      assert.match(instruction, /非用户明确要求.*不得.*拟标题.*候选/u, role);
      assert.match(instruction, /用户明确指定.*现有标题.*保留/u, role);
      assert.match(instruction, /后期.*title.*阶段/u, role);
    }
    assert.match(buildExpertInstructions('draft'), /已确认主题.*工作标题/u);
  });

  it('keeps illustration planning concise and optional when generation is unavailable', () => {
    const instruction = buildExpertInstructions('illustrator');
    assert.match(instruction, /1张封面.*1—2张正文图/u);
    assert.match(instruction, /直接复制.*Prompt/u);
    assert.match(instruction, /不要额外展开禁画清单/u);
    assert.match(instruction, /不.*再设确认关卡/u);
    assert.match(instruction, /查看当前稿件→导出文章/u);
    assert.match(instruction, /配图是可选项.*不阻挡/u);
    assert.match(instruction, /不声称图片成功/u);
  });
});
