import { DISCOVERY_PROMPT } from './intake-discovery.js';
import { AUTHOR_CONVERSATION_PROMPTS } from './author-conversation.js';
import { WORKFLOW_ROLE_PROMPTS } from './collaboration.js';
import { INTAKE_DISCUSSION_PROMPT, INTAKE_PROPOSAL_PROMPT, INTAKE_SAVE_PROMPT } from './conversation-intake.js';
import { AUTHOR_INTENT_PROMPT } from './conversation-intent.js';
import { EXPERT_ROLE_PROMPTS } from './expert-role-prompts.js';
import { FAILURE_ANALYSIS_INSTRUCTION } from './failure-analysis-instruction.js';
import { FACT_ROLE_PROMPTS } from './fixed-fact-check.js';
import { LIGHT_RESEARCH_PROMPTS } from './light-research.js';
import { NEXT_PROMPT } from './next-prompt-instruction.js';
import { defineRolePrompt, type RolePrompt } from './role-prompt.js';
import { STYLE_ROLE_PROMPTS } from './style-analysis.js';
import { SECTION_LAYOUT_PROMPT } from './workflow-tools.js';

const catalog = [
  INTAKE_DISCUSSION_PROMPT, INTAKE_PROPOSAL_PROMPT, INTAKE_SAVE_PROMPT,
  ...AUTHOR_CONVERSATION_PROMPTS, AUTHOR_INTENT_PROMPT,
  ...WORKFLOW_ROLE_PROMPTS, SECTION_LAYOUT_PROMPT,
  DISCOVERY_PROMPT, ...LIGHT_RESEARCH_PROMPTS, ...FACT_ROLE_PROMPTS,
  ...EXPERT_ROLE_PROMPTS, ...STYLE_ROLE_PROMPTS,
  NEXT_PROMPT,
  defineRolePrompt('desktop_failure_analysis', '报错分析助手', '应用工具', FAILURE_ANALYSIS_INSTRUCTION),
];

export function getRolePromptCatalog(): RolePrompt[] {
  return [...catalog];
}
