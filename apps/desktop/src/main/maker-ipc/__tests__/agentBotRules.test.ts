import { describe, expect, it } from 'vitest';
import {
  AGENT_BOT_MAIN_CHAT_ACTION_TOOL_NAMES,
  AGENT_BOT_MAIN_CHAT_READ_TOOL_NAMES,
} from '../../../shared/agentBotMainChatTools.js';
import {
  AGENT_BOT_MAIN_CHAT_ACTION_TOOL_SPECS,
  AGENT_BOT_MAIN_CHAT_READ_TOOL_SPECS,
  AGENT_BOT_MAIN_CHAT_TOOL_SPECS,
  EVENT_CONTRACT_BLOCKS,
  EVENT_CONTRACT_BUDGET_BYTES,
  LEGACY_JSON_PROMPT_BUDGET_BYTES,
  MAIN_CHAT_PROMPT_BUDGET_BYTES,
  MAX_AGENT_BOT_CONSTRAINTS,
  MAX_AGENT_BOT_EMBEDDED_ACTIONS,
  MAX_AGENT_BOT_FOLLOW_UPS,
  MAX_AGENT_BOT_TARGETS,
  assembleEventRules,
  assembleMainChatRoutingPrompt,
  assembleRepairInstruction,
  computeInstructionHash,
  isInternalRoutingEvent,
  legacyJsonAssistantInstructions,
  listActionSchemaFields,
  mainChatAssistantInstructions,
  renderActionSchemaSummary,
  splitEmbeddedAgentBotActions,
  stripEmbeddedActionsPreview,
} from '../agent-bot-rules/index.js';

describe('agent-bot-rules single-source contracts and budgets', () => {
  it('keeps main-chat, legacy JSON, and event contract prompts within UTF-8 byte budgets', () => {
    expect(Buffer.byteLength(mainChatAssistantInstructions, 'utf8')).toBeLessThanOrEqual(MAIN_CHAT_PROMPT_BUDGET_BYTES);
    expect(Buffer.byteLength(legacyJsonAssistantInstructions, 'utf8')).toBeLessThanOrEqual(LEGACY_JSON_PROMPT_BUDGET_BYTES);
    for (const [, block] of Object.entries(EVENT_CONTRACT_BLOCKS)) {
      expect(Buffer.byteLength(block, 'utf8')).toBeLessThanOrEqual(EVENT_CONTRACT_BUDGET_BYTES);
    }
  });

  it('derives the model-facing action schema summary from tool specs without drift', () => {
    const summary = renderActionSchemaSummary();
    expect(mainChatAssistantInstructions).toContain(summary);
    expect(AGENT_BOT_MAIN_CHAT_READ_TOOL_SPECS.map(spec => spec.name)).toEqual([...AGENT_BOT_MAIN_CHAT_READ_TOOL_NAMES]);
    expect(AGENT_BOT_MAIN_CHAT_ACTION_TOOL_SPECS.map(spec => spec.name)).toEqual([...AGENT_BOT_MAIN_CHAT_ACTION_TOOL_NAMES]);
    expect(MAX_AGENT_BOT_EMBEDDED_ACTIONS).toBe(MAX_AGENT_BOT_TARGETS);
    expect(MAX_AGENT_BOT_FOLLOW_UPS).toBe(MAX_AGENT_BOT_TARGETS);

    for (const toolName of AGENT_BOT_MAIN_CHAT_ACTION_TOOL_NAMES) {
      expect(summary).toContain(`${toolName}: `);
      for (const field of listActionSchemaFields(toolName)) {
        expect(summary).toMatch(new RegExp(`\\b${field}\\??:`));
      }
    }

    const dispatchSpec = AGENT_BOT_MAIN_CHAT_TOOL_SPECS.find(spec => spec.name === 'dispatch_task');
    const dispatchProps = (dispatchSpec?.parameters as { properties?: Record<string, { maxItems?: number; enum?: string[] }> }).properties;
    expect(dispatchProps?.constraints?.maxItems).toBe(MAX_AGENT_BOT_CONSTRAINTS);
    for (const value of dispatchProps?.after_delivery?.enum ?? []) {
      expect(summary).toContain(JSON.stringify(value));
    }
    const controlSpec = AGENT_BOT_MAIN_CHAT_TOOL_SPECS.find(spec => spec.name === 'control_goal');
    const controlProps = (controlSpec?.parameters as { properties?: Record<string, { enum?: string[] }> }).properties;
    expect(controlProps?.mode?.enum).toEqual(['now']);
    for (const action of controlProps?.action?.enum ?? []) {
      expect(summary).toContain(JSON.stringify(action));
    }
  });

  it('keeps main-chat single-turn rules mutually exclusive with internal event contracts', () => {
    const mainChatRules = assembleEventRules({
      sources: ['user'],
      hasBatch: false,
      hasRepair: false,
      hasQuotableUserHistory: false,
      useMainChatTools: true,
    });
    expect(isInternalRoutingEvent({ sources: ['user'], hasBatch: false })).toBe(false);
    expect(mainChatRules).toEqual([EVENT_CONTRACT_BLOCKS.mainChatSingleTurn]);

    const internalMatrix: { sources: string[]; hasBatch: boolean; mustContain: string[]; mustExclude: string[] }[] = [
      {
        sources: ['user'],
        hasBatch: true,
        mustContain: [EVENT_CONTRACT_BLOCKS.batch],
        mustExclude: [EVENT_CONTRACT_BLOCKS.mainChatSingleTurn],
      },
      {
        sources: ['goal_review'],
        hasBatch: false,
        mustContain: [EVENT_CONTRACT_BLOCKS.goalReview],
        mustExclude: [EVENT_CONTRACT_BLOCKS.mainChatSingleTurn],
      },
      {
        sources: ['execution_user_input'],
        hasBatch: false,
        mustContain: [EVENT_CONTRACT_BLOCKS.executionConversation, EVENT_CONTRACT_BLOCKS.executionResult],
        mustExclude: [EVENT_CONTRACT_BLOCKS.mainChatSingleTurn],
      },
      {
        sources: ['execution_result'],
        hasBatch: false,
        mustContain: [EVENT_CONTRACT_BLOCKS.executionConversation, EVENT_CONTRACT_BLOCKS.executionResult],
        mustExclude: [EVENT_CONTRACT_BLOCKS.mainChatSingleTurn],
      },
      {
        sources: ['activity_receipt'],
        hasBatch: false,
        mustContain: [EVENT_CONTRACT_BLOCKS.activityReceipt],
        mustExclude: [EVENT_CONTRACT_BLOCKS.mainChatSingleTurn, EVENT_CONTRACT_BLOCKS.system],
      },
      {
        sources: ['system'],
        hasBatch: false,
        mustContain: [EVENT_CONTRACT_BLOCKS.system],
        mustExclude: [EVENT_CONTRACT_BLOCKS.mainChatSingleTurn, EVENT_CONTRACT_BLOCKS.activityReceipt],
      },
      {
        sources: ['user', 'activity_receipt'],
        hasBatch: false,
        mustContain: [EVENT_CONTRACT_BLOCKS.activityReceipt],
        mustExclude: [EVENT_CONTRACT_BLOCKS.mainChatSingleTurn],
      },
      {
        sources: ['user', 'system'],
        hasBatch: false,
        mustContain: [EVENT_CONTRACT_BLOCKS.system],
        mustExclude: [EVENT_CONTRACT_BLOCKS.mainChatSingleTurn],
      },
      {
        sources: ['user', 'execution_result'],
        hasBatch: false,
        mustContain: [EVENT_CONTRACT_BLOCKS.executionResult],
        mustExclude: [EVENT_CONTRACT_BLOCKS.mainChatSingleTurn],
      },
    ];

    for (const row of internalMatrix) {
      expect(isInternalRoutingEvent(row)).toBe(true);
      const rules = assembleEventRules({
        sources: row.sources,
        hasBatch: row.hasBatch,
        hasRepair: false,
        hasQuotableUserHistory: false,
        useMainChatTools: true,
      });
      for (const expected of row.mustContain) expect(rules).toContain(expected);
      for (const forbidden of row.mustExclude) expect(rules).not.toContain(forbidden);
    }

    const legacyLifecycle = assembleEventRules({
      sources: ['user'],
      hasBatch: false,
      hasRepair: false,
      hasQuotableUserHistory: false,
      useMainChatTools: false,
      lifecycleRetry: true,
    });
    expect(legacyLifecycle).toEqual([EVENT_CONTRACT_BLOCKS.lifecycleRetryLegacy]);
    const mainLifecycle = assembleEventRules({
      sources: ['user'],
      hasBatch: false,
      hasRepair: false,
      hasQuotableUserHistory: false,
      useMainChatTools: true,
      lifecycleRetry: true,
    });
    expect(mainLifecycle).toEqual([EVENT_CONTRACT_BLOCKS.mainChatSingleTurn, EVENT_CONTRACT_BLOCKS.lifecycleRetryMainChat]);
  });

  it('computes instructionHash automatically from assembled prompt content', () => {
    const mainPrompt = assembleMainChatRoutingPrompt({ useMainChatTools: true });
    const legacyPrompt = assembleMainChatRoutingPrompt({ useMainChatTools: false });
    expect(mainPrompt.mode).toBe('main-chat');
    expect(legacyPrompt.mode).toBe('legacy-json');
    expect(mainPrompt.instructionHash).toBe(computeInstructionHash(mainPrompt.instructions));
    expect(legacyPrompt.instructionHash).toBe(computeInstructionHash(legacyPrompt.instructions));
    expect(mainPrompt.instructionHash).not.toBe(legacyPrompt.instructionHash);
    expect(computeInstructionHash(mainPrompt.instructions + '!')).not.toBe(mainPrompt.instructionHash);
    expect(mainPrompt.instructionHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('shares one canonical fence parser and preview stripper for embedded cindy-actions', () => {
    expect(splitEmbeddedAgentBotActions('普通答复')).toEqual({
      replyText: '普通答复',
      hasActionsFence: false,
    });
    expect(splitEmbeddedAgentBotActions('\uFEFF答复\n\n```cindy-actions\n{"actions":[]}\n```')).toEqual({
      replyText: '答复',
      actionsJson: '{"actions":[]}',
      hasActionsFence: true,
    });
    expect(splitEmbeddedAgentBotActions('答复\n\n```cindy-actions\n{"actions":[]}')).toMatchObject({
      replyText: '答复',
      hasActionsFence: true,
      malformedFence: true,
    });
    expect(splitEmbeddedAgentBotActions('答复\n\n```cindy-actions\n{"actions":[]}\n```\nextra')).toMatchObject({
      replyText: '答复',
      hasActionsFence: true,
      malformedFence: true,
    });
    expect(stripEmbeddedActionsPreview('你好\n```cindy-')).toBe('你好');
    expect(stripEmbeddedActionsPreview('你好\n\n```cindy-actions\n{"actions":[')).toBe('你好');
    expect(stripEmbeddedActionsPreview('你好\n```ts\nconst x = 1;')).toBe('你好\n```ts\nconst x = 1;');
  });

  it('assembles repair prompts including Markdown-preserving execution_result repairs', () => {
    const draft = '结论：**完成**\n\n- A\n- `code`';
    const resultRepair = assembleRepairInstruction({
      reason: 'format',
      errorKind: 'json_syntax',
      toolTurnEnabled: true,
      isExecutionResult: true,
      invalidShared: false,
      invalidQuote: false,
      batchSize: 1,
      hasSessionTools: true,
      rawOutput: draft,
    });
    expect(resultRepair).toContain("preserve the draft's natural Markdown formatting");
    expect(resultRepair).toContain('\\n\\n');
    expect(resultRepair).toContain(draft);

    const toolRepair = assembleRepairInstruction({
      reason: 'format',
      errorKind: 'json_syntax',
      toolTurnEnabled: true,
      isExecutionResult: false,
      invalidShared: false,
      invalidQuote: false,
      batchSize: 1,
      hasSessionTools: true,
      validationError: 'bad field',
      rawOutput: '{',
    });
    expect(toolRepair).toContain('natural Markdown text');
    expect(toolRepair).toContain('Validation error: bad field');
    expect(toolRepair).not.toContain('never a {"decisions":[...]} wrapper');
  });
});
