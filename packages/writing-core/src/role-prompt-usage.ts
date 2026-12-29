export interface RolePromptUsage {
  name: string;
  whenUsed: string;
  scope: 'project' | 'workspace' | 'readers';
}

function projectUsage(name: string, whenUsed: string): RolePromptUsage {
  return { name, whenUsed, scope: 'project' };
}

function workspaceUsage(name: string, whenUsed: string): RolePromptUsage {
  return { name, whenUsed, scope: 'workspace' };
}

function readerUsage(letter: string, position: string): RolePromptUsage {
  return {
    name: `读者 ${letter}提示词`,
    whenUsed: `进入读者试读或明确要求重测时，第${position}位读者按这段提示独立阅读当前稿件并给出感受。`,
    scope: 'readers',
  };
}

export const rolePromptUsage: Readonly<Record<string, RolePromptUsage>> = {
  'conversation.intake': projectUsage('对话式需求澄清', '写作方向还在讨论时，用来回复作者、提供切入点或追问缺少的写作要求。'),
  'conversation.proposal': projectUsage('写作方向方案', '准备把已讨论的方向交给作者确认时，用来保存选题、读者、篇幅和写作要求。'),
  'conversation.intake_save': projectUsage('需求回复保存', '需求讨论的公开回复已生成、需要另一次请求保存时，用来保留同一条回复和摘要。'),
  'conversation.author': projectUsage('写作合作伙伴', '进入已有写作会话后，用来接住作者新问题、讨论稿件或把专业任务交给对应角色。'),
  'conversation.body_revision': projectUsage('按要求局部改稿', '已有正文，作者在对话里要求修改具体内容或查看修改对比时，主笔先准备预览。'),
  'conversation.fact_revision': projectUsage('按事实核查报告起草修订', '核查发现阻断项且作者同意按报告修订时，用来生成可预览的原句改稿提案。'),
  'conversation.handoff': projectUsage('作者确认与交接', '作者确认此阶段、选定标题或明确要求开始写作、核查等操作时，用来执行对应交接。'),
  'conversation.intent': projectUsage('作者意图判断', '已有需求对话、待确认方向或稿件时，用来判断作者本轮是在讨论、确认、调整还是请求下一步。'),
  'workflow.director': projectUsage('写作导演', '自动写作需要决定下一步时，用来判断资料是否够用、安排专家、提问、返工或结束。'),
  'workflow.director_resume': projectUsage('恢复原有专家任务', '恢复暂停任务并保留原先派发、仍需重新确认输入是否齐备时，用来补读后交回原专家。'),
  'workflow.material_research': projectUsage('研究与证据 · 授权材料整理', '研究走本地材料整理路径时，只从作者授权材料摘取可用于正文的依据。'),
  'workflow.outline': projectUsage('大纲架构 · 常规提纲', '沿用常规提纲流程、研究结果没有触发写前选材评估时，用来拟定待确认提纲。'),
  'workflow.draft': projectUsage('初稿主笔 · 完整初稿', '已确认的提纲没有按阅读路线起稿的安排时，用来根据已有提纲和材料写完整初稿。'),
  'workflow.cold_editor': projectUsage('编辑审校 · 冷读', '沿用旧版常规审校路径时，用来冷读初稿，指出最早读不下去的地方和应保留的内容。'),
  'workflow.excerpt_revision': projectUsage('集中修订 · 原句修订', '集中修订定位到一处可局部解决的意见时，用来替换问题原句，收窄过强的归因。'),
  'workflow.prewriting': projectUsage('提纲与选材评估', '提纲阶段需要写前评估、沿用旧版评估规则时，用来判断现有证据够支撑哪些内容。'),
  'workflow.reading_selection': projectUsage('提纲 · 阅读选材', '写前评估以读者收获为目标且写作方向尚未固定时，用来挑材料、安排阅读顺序。'),
  'workflow.confirmed_reading_selection': projectUsage('提纲 · 已确认方向选材', '作者已确认方向且提纲按读者收获组织时，用来围绕原题挑材料并安排文章结构。'),
  'workflow.column_sketch': projectUsage('提纲 · 发现线索', '独立观点、叙事和说明稿有可读资料时，先从原文找值得追问的细节，留给提纲取舍。'),
  'workflow.column_outline': projectUsage('提纲 · 观点专栏', '对照选题与原文，挑出能改变读者看法的发现，再安排开头、推进和结尾。'),
  'workflow.reading_draft': projectUsage('写初稿', '提纲已排好阅读路线时，用来按选材和结构写出第一版完整正文。'),
  'workflow.column_draft': projectUsage('写初稿 · 观点专栏', '以传播为主的独立观点稿，沿提纲里的发现写出完整文章。原来单独定制过「按阅读路线起草」的稿件，沿用原来的设置。'),
  'workflow.reading_editor': projectUsage('编辑审校 · 阅读体验', '恢复旧版按阅读路线审稿的任务时，用来检查段落有没有给读者带来新的理解。'),
  'workflow.persuasion_review': projectUsage('编辑审校 · 论点说服力', '恢复旧版逐条审校路径时，用来找出让目标读者不信服的论点和原句。'),
  'workflow.publication_review': projectUsage('发布审校', '恢复旧版在集中修订前做发布审校的任务时，用来检查初稿的发布风险、开头及来源归属。'),
  'workflow.editorial_quality': projectUsage('编辑审校 · 文章特色', '周一稿完成试读后改稿，挑刺姐独立读这一版时，用来判断文章有没有自己的内容和值得保留的特色。'),
  'workflow.final_publication_review': projectUsage('发布审校 · 成稿冷读', '林顺句润色后、拟题前，检查成稿内部的明确矛盾和关键歧义，硬伤退回主笔。'),
  'workflow.focused_revision': projectUsage('集中修订', '编辑审校后有需逐条处理的意见，且无法只改一处原句时，用来按意见调整相关段落。'),
  'workflow.reading_revision': projectUsage('集中修订 · 阅读体验', '恢复旧版按阅读体验修订的任务时，用来调整影响段落推进和读者理解的地方。'),
  'workflow.paragraph_revision': projectUsage('集中修订 · 问题段落', '修订回执定位到问题段落且沿用旧版段落修订路径时，用来只修改相关段落。'),
  'workflow.redevelopment': projectUsage('集中修订 · 重组全文', '进入整稿修订分支且审校发现文章的核心阅读收获必须重做时，用来依照原题和来源重组全文。'),
  'workflow.resolution': projectUsage('集中修订 · 整稿意见处置', '已有归总的评审意见、进入旧版整稿修订时，用来处置各条意见并交付修订全文。'),
  'workflow.reader_revision': projectUsage('试读后改稿', '三位读者试读初稿后，周一稿参考原话自主改稿，单独保存这一版给挑刺姐冷读。'),
  'workflow.revision': projectUsage('集中修订 · 综合意见', '恢复旧版未归总审校意见的任务时，用来综合各方意见和作者取舍，完成一次整稿修订。'),
  'workflow.section_layout': projectUsage('分节位置修复', '提交稿件时发现正文分节没有落在已确认的位置，用来从已有段落中找每节的起点。'),
  'research.discovery': projectUsage('选题前调研', '首轮公开事件有搜索结果且作者尚未指定写法时，包打听先找不同人物的选择与意外后果，再交给写作助手推荐选题。'),
  'research.plan': projectUsage('检索词规划', '允许公开搜索且尚无可沿用的查询词时，用来按材料缺口拟定检索词。'),
  'research.selection': projectUsage('检索材料筛选', '研究拿到候选摘录后，用来挑选实际能支撑正文的材料并记录使用边界。'),
  'fact.extraction': projectUsage('事实核查 · 定位待核事实', '正式核查开始时，用来从当前正文和已选发布标题等内容中定位可查的事实。'),
  'fact.legacy_extraction': projectUsage('事实核查 · 定位待核事实（恢复旧任务）', '恢复已按旧版整稿格式发起的事实提取任务时，用来接着定位待查事实。'),
  'fact.judgment': projectUsage('事实核查 · 逐条证据判断', '核查定位待查事实并整理可用证据后，用来判断每条事实能否得到支持。'),
  'expert.research': projectUsage('调研与证据专家 · 通用方法', '主对话把查资料交给资料员，或研究走授权材料整理路径时，用来约束查证和归因。'),
  'expert.outline': projectUsage('大纲架构专家 · 通用方法', '主对话请提纲师讨论结构，或旧任务走常规提纲路径时，用来安排文章主线和段落分工。'),
  'expert.draft': projectUsage('主笔 · 通用方法', '主对话把单独的起草或改写任务交给主笔时，用来指导这次写作。'),
  'expert.review_editor': projectUsage('主编审稿专家 · 通用方法', '共创停在编辑审校后，作者继续和编辑讨论具体意见，或在主对话单独请编辑审稿时使用。'),
  'expert.review_publish': projectUsage('发布前成稿冷读 · 通用方法', '作者在主对话单独请发布编辑看稿，或在共创的发布审校讨论里追问具体意见时使用。'),
  'expert.central_revision': projectUsage('集中修订主笔 · 通用方法', '主对话单独委派主笔修订，或旧流程走综合意见的修订路径时，用来处理作者取舍和评审分歧。'),
  'expert.language_review': projectUsage('去 AI 味', '集中修订完成进入语言终审，或作者在主对话明确请终审局部润色时，用来处理语句卡顿和工作腔。'),
  'expert.fact_check': projectUsage('最终事实核查专家 · 通用方法', '主对话把事实问题交给核查员讨论时使用。正式核查会分别使用定位事实与判断证据的提示词。'),
  'expert.director': projectUsage('工作流导演 · 通用方法', '主对话需要协调专家，或自动写作请求导演安排阶段时，用来指导派发和取舍。'),
  'expert.topic_generator': projectUsage('专业对话', '作者在主对话讨论可以写什么，助手委派选题生成专家给出候选方向时使用。'),
  'expert.topic_research': projectUsage('专业对话', '作者要比较或验证已有选题，助手委派选题验证专家评估材料、风险和角度时使用。'),
  'expert.position': projectUsage('专业对话', '作者想讨论文章应该主张什么，助手委派论证假说专家比较立场和依据时使用。'),
  'expert.concretizer': projectUsage('专业对话', '作者想把抽象观点写具体，助手委派具象化专家寻找例子、场景和行动细节时使用。'),
  'expert.empathy': projectUsage('专业对话', '作者想确定写给谁、读者可能在哪里卡住，助手委派读者关系专家讨论表达和传播时使用。'),
  'expert.title': projectUsage('标题与分发文案专家 · 通用方法', '成稿进入拟题环节，或作者在主对话要求另拟标题和分发导语时，用来生成候选。'),
  'expert.opening': projectUsage('专业对话', '作者想比较或调整开头，助手委派开头设计专家给出方案或修改提案时使用。'),
  'expert.style_modeler': projectUsage('风格建模与验证专家 · 通用方法', '主对话把写法或样文方法的讨论交给风格分析员时使用。风格库提取另有一块提示词。'),
  'expert.illustrator': projectUsage('专业对话', '作者在主对话要求做配图策划时，用来拟定插图位置、画面和目的。'),
  'expert.memory': projectUsage('专业对话', '主对话另行委派写作记忆专家梳理可复用的写作偏好时使用。'),
  'expert.retrospective': projectUsage('专业对话', '作者想比较稿件版本、复盘改了什么，助手委派写作差异复盘专家时使用。'),
  'style.analysis': workspaceUsage('样文与风格分析', '在风格库添加样文并点击“提取风格”时，用来把样文写法归纳为可复用的风格指南。'),
  'style.preview': workspaceUsage('风格试写', '在风格库输入新主题并点击“试写”时，用来按选定风格生成独立短文。'),
  desktop_failure_analysis: workspaceUsage('报错分析助手', '在桌面运行记录中点击“分析这次报错”或“重新分析”时，用来解释这次失败和可能原因。'),
  desktop_next_prompt: workspaceUsage('下一步指令预测', '开启预测后，每轮回复结束、等你输入时，用当前默认组猜你想说的下一句话。按 Tab 填入，改好后由你发送。'),
  'reader.0': readerUsage('A', '一'),
  'reader.1': readerUsage('B', '二'),
  'reader.2': readerUsage('C', '三'),
  'workflow.final_lint': projectUsage('语言终审（旧版提示词）', '已有项目缺少新语言终审配置时，可能沿用建项目时保存的旧版终审提示词。'),
  'workflow.language': projectUsage('语言终审（旧版提示词）', '已有项目缺少其他语言终审配置时，可能沿用建项目时保存的旧版语言提示词。'),
  'workflow.title': projectUsage('标题候选（旧版提示词）', '已有项目缺少新标题专家配置时，可能沿用建项目时保存的旧版拟题提示词。'),
};

export function getRolePromptUsage(id: string): RolePromptUsage | undefined {
  return Object.hasOwn(rolePromptUsage, id) ? rolePromptUsage[id] : undefined;
}
