import { describe, expect, it } from 'vitest';
import {
  AGENT_BOT_MAIN_CHAT_ACTION_TOOL_NAMES,
  AGENT_BOT_MAIN_CHAT_READ_TOOL_NAMES,
} from '../../../shared/agentBotMainChatTools.js';
import { discussionSummaryRules, reviewRules } from '../agent-bot-rules/goalRules.js';
import {
  AGENT_BOT_INTERNAL_EVENT_ACTION_TOOL_NAMES,
  AGENT_BOT_INTERNAL_EVENT_TOOL_SPECS,
  AGENT_BOT_MAIN_CHAT_ACTION_TOOL_SPECS,
  AGENT_BOT_MAIN_CHAT_READ_TOOL_SPECS,
  AGENT_BOT_MAIN_CHAT_TOOL_SPECS,
  EVENT_CONTRACT_BLOCKS,
  EVENT_CONTRACT_BUDGET_BYTES,
  MAIN_CHAT_PROMPT_BUDGET_BYTES,
  MAX_AGENT_BOT_CONSTRAINTS,
  MAX_AGENT_BOT_EMBEDDED_ACTIONS,
  MAX_AGENT_BOT_FOLLOW_UPS,
  MAX_AGENT_BOT_TARGETS,
  assembleEventRules,
  assembleMainChatRoutingPrompt,
  assembleRepairInstruction,
  computeInstructionHash,
  formatCindyActionsFence,
  isInternalRoutingEvent,
  listActionSchemaFields,
  looksLikeRawJsonEnvelope,
  mainChatAssistantInstructions,
  parseEmbeddedActionsPayload,
  renderActionSchemaSummary,
  renderInternalEventSchemaLine,
  splitEmbeddedAgentBotActions,
  stripEmbeddedActionsPreview,
} from '../agent-bot-rules/index.js';

describe('agent-bot-rules unified single-protocol contracts and budgets', () => {
  it('keeps main-chat and event contract prompts within UTF-8 byte budgets', () => {
    expect(Buffer.byteLength(mainChatAssistantInstructions, 'utf8')).toBeLessThanOrEqual(MAIN_CHAT_PROMPT_BUDGET_BYTES);
    for (const [, block] of Object.entries(EVENT_CONTRACT_BLOCKS)) {
      expect(Buffer.byteLength(block, 'utf8')).toBeLessThanOrEqual(EVENT_CONTRACT_BUDGET_BYTES);
      expect(block).not.toContain('Return minified JSON only');
      expect(block).not.toContain('Return {"targets":[]}');
    }
    expect(mainChatAssistantInstructions).not.toContain('Return minified JSON only');
    expect(mainChatAssistantInstructions).not.toContain('No tool loops');
    expect(mainChatAssistantInstructions).not.toContain('max 600 chars');
    expect(mainChatAssistantInstructions).not.toContain('send_to_session');
    expect(mainChatAssistantInstructions).toContain('visionDelivered');
    expect(mainChatAssistantInstructions).toContain('Previous attempts or rejected actions never prove dispatch; only a host receipt confirms sending.');
    expect(mainChatAssistantInstructions).toContain('messageUpdates[].attachments[]');
  });

  it('reserves original judgments for execution in both conversation and dispatch', () => {
    const dialogue = assembleMainChatRoutingPrompt(true).instructions;
    for (const rules of [dialogue, mainChatAssistantInstructions]) {
      expect(rules).toContain('new professional judgment or a deliverable');
      expect(rules).toContain('analysis, design, planning, review or recommendations');
      expect(rules).toContain('even when the chat contains enough information or the user only wants discussion');
      expect(rules).toContain('explain existing conclusions');
      expect(rules).not.toMatch(/discuss plans naturally|conversation suffices to answer|answer known parts directly/i);
    }
    expect(dialogue).toContain('Clarify ambiguous project ownership');
    expect(dialogue).toContain('do not propose a solution');
    expect(mainChatAssistantInstructions).toContain('exact sessionTools.projects path');
    expect(mainChatAssistantInstructions).toContain('project_path:null for the Agent Bot’s own workspace');
    expect(EVENT_CONTRACT_BLOCKS.dispatch).toContain('discussion-only scope');
  });

  it('leaves the verdict to the reviewer even when a discussion is incomplete', () => {
    expect(reviewRules.independent).toContain('Independently evaluate the proposals');
    const summary = discussionSummaryRules('compete_and_review', true, false).join(' ');
    expect(summary).toContain('If the assessment is missing, state that gap');
    expect(summary).not.toContain('Give an independent verdict');
    for (const rules of [summary, discussionSummaryRules('round_robin', false, true).join(' ')]) {
      expect(rules).toContain('Never add your own verdict or proposal');
    }
  });

  it('checks delivered goals beyond narrow task titles before proposing a new goal in single and batch dispatch', () => {
    for (const hasBatch of [false, true]) {
      const rules = assembleEventRules({ stage: 'dispatch', sources: ['user'], hasBatch, hasRepair: false }).join(' ');
      expect(rules).toContain('check continuableActivities by underlying requirement');
      expect(rules).toContain('use goal_id and update narrow titles via manage_goal');
      expect(rules).toContain('never merely cite it in context_goal_ids');
    }
  });

  it('keeps a dispatch acknowledgement brief without shortening the execution request', () => {
    const [rule] = assembleEventRules({ sources: ['user'], hasBatch: false, hasRepair: false });
    expect(rule).toContain('For dispatch alone use one short line');
    expect(rule).not.toContain('forwards the original verbatim');
    const dialogue = assembleEventRules({ stage: 'dialogue', sources: ['user'], hasBatch: false, hasRepair: false });
    const dispatch = assembleEventRules({ stage: 'dispatch', sources: ['user', 'user'], hasBatch: true, hasRepair: false });
    const prompt = assembleMainChatRoutingPrompt(true);
    expect(prompt.instructionHash).not.toBe(assembleMainChatRoutingPrompt().instructionHash);
    expect(prompt.instructions).toContain('only to ownerMessage.text');
    expect(prompt.instructions).not.toContain(renderActionSchemaSummary());
    expect(dialogue.join(' ')).toContain('request_decision');
    expect(dialogue.join(' ')).toContain('already visible history');
    expect(dispatch.join(' ')).toContain('self-contained instruction');
    expect(dispatch.join(' ')).toContain('ONE complete dispatch');
  });

  it('derives both main-chat and internal event schema summaries from single-source specs', () => {
    const summary = renderActionSchemaSummary();
    expect(mainChatAssistantInstructions).toContain(summary);
    expect(AGENT_BOT_MAIN_CHAT_READ_TOOL_SPECS.map(spec => spec.name)).toEqual([...AGENT_BOT_MAIN_CHAT_READ_TOOL_NAMES]);
    expect(AGENT_BOT_MAIN_CHAT_ACTION_TOOL_SPECS.map(spec => spec.name)).toEqual([...AGENT_BOT_MAIN_CHAT_ACTION_TOOL_NAMES]);
    expect(AGENT_BOT_INTERNAL_EVENT_TOOL_SPECS.map(spec => spec.name)).toEqual([...AGENT_BOT_INTERNAL_EVENT_ACTION_TOOL_NAMES]);
    expect(MAX_AGENT_BOT_EMBEDDED_ACTIONS).toBe(MAX_AGENT_BOT_TARGETS);
    expect(MAX_AGENT_BOT_FOLLOW_UPS).toBe(MAX_AGENT_BOT_TARGETS);

    for (const toolName of AGENT_BOT_MAIN_CHAT_ACTION_TOOL_NAMES) {
      expect(summary).toContain(`${toolName}: `);
      for (const field of listActionSchemaFields(toolName)) {
        expect(summary).toMatch(new RegExp(`\\b${field}\\??:`));
      }
    }
    expect(EVENT_CONTRACT_BLOCKS.batch).toContain(renderInternalEventSchemaLine('batch_decision'));
    expect(EVENT_CONTRACT_BLOCKS.batch).toContain('{"actions":[{"tool":"batch_decision"');
    expect(EVENT_CONTRACT_BLOCKS.executionConversation).toContain(renderInternalEventSchemaLine('submit_review'));
    expect(EVENT_CONTRACT_BLOCKS.executionResult).toContain('hold_result');

    const dispatchSpec = AGENT_BOT_MAIN_CHAT_TOOL_SPECS.find(spec => spec.name === 'dispatch_task');
    const dispatchProps = (dispatchSpec?.parameters as { properties?: Record<string, { maxItems?: number; enum?: string[]; description?: string }> }).properties;
    expect(dispatchProps?.constraints?.maxItems).toBe(MAX_AGENT_BOT_CONSTRAINTS);
    expect(dispatchProps?.constraints?.description).toContain('Only exact, unique verbatim slices copied from the current user message');
    expect(dispatchProps?.constraints?.description).toContain('Put extra task requirements in instruction.');
    expect(mainChatAssistantInstructions).toContain('never a plain string, summary, or model-authored policy');
    for (const value of dispatchProps?.after_delivery?.enum ?? []) {
      expect(summary).toContain(JSON.stringify(value));
    }
    const controlSpec = AGENT_BOT_MAIN_CHAT_TOOL_SPECS.find(spec => spec.name === 'control_goal');
    const controlProps = (controlSpec?.parameters as { properties?: Record<string, { enum?: string[] }> }).properties;
    expect(controlProps?.mode?.enum).toEqual(['now']);
  });

  it('keeps main-chat single-turn rules strictly mutually exclusive with every internal event contract', () => {
    const mainChatRules = assembleEventRules({
      sources: ['user'],
      hasBatch: false,
      hasRepair: false,
    });
    expect(isInternalRoutingEvent({ sources: ['user'], hasBatch: false })).toBe(false);
    expect(mainChatRules).toEqual([EVENT_CONTRACT_BLOCKS.mainChatSingleTurn]);

    const internalMatrix: { sources: string[]; hasBatch: boolean; hasConversation?: boolean; mustContain: string[]; mustExclude: string[] }[] = [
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
        mustContain: [EVENT_CONTRACT_BLOCKS.executionConversation],
        mustExclude: [EVENT_CONTRACT_BLOCKS.mainChatSingleTurn, EVENT_CONTRACT_BLOCKS.executionResult],
      },
      {
        sources: ['execution_result'],
        hasBatch: false,
        hasConversation: true,
        mustContain: [EVENT_CONTRACT_BLOCKS.executionConversation],
        mustExclude: [EVENT_CONTRACT_BLOCKS.mainChatSingleTurn, EVENT_CONTRACT_BLOCKS.executionResult],
      },
      {
        sources: ['execution_result'],
        hasBatch: false,
        hasConversation: false,
        mustContain: [EVENT_CONTRACT_BLOCKS.executionResult],
        mustExclude: [EVENT_CONTRACT_BLOCKS.mainChatSingleTurn, EVENT_CONTRACT_BLOCKS.executionConversation],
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
        hasConversation: row.hasConversation,
      });
      for (const expected of row.mustContain) expect(rules).toContain(expected);
      for (const forbidden of row.mustExclude) expect(rules).not.toContain(forbidden);
    }

    expect(Object.keys(EVENT_CONTRACT_BLOCKS)).not.toContain('lifecycleRetry');
  });

  it('computes instructionHash automatically from unified prompt content', () => {
    const prompt = assembleMainChatRoutingPrompt();
    expect(prompt.instructions).toBe(mainChatAssistantInstructions);
    expect(prompt.instructionHash).toBe(computeInstructionHash(prompt.instructions));
    expect(computeInstructionHash(prompt.instructions + '!')).not.toBe(prompt.instructionHash);
    expect(prompt.instructionHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('shares canonical fence parsing, formatting, preview stripping, and raw JSON detection', () => {
    const fenced = '答复\n\n' + formatCindyActionsFence([{ tool: 'open_task', task_id: 't1' }]);
    expect(splitEmbeddedAgentBotActions('普通答复')).toEqual({ replyText: '普通答复', hasActionsFence: false });
    expect(parseEmbeddedActionsPayload('\uFEFF' + fenced)).toEqual({
      replyText: '答复',
      hasActionsFence: true,
      actions: [{ tool: 'open_task', task_id: 't1' }],
    });
    expect(parseEmbeddedActionsPayload('答复\n\n```cindy-actions\n{"actions":[]}')).toMatchObject({
      hasActionsFence: true,
      error: expect.stringContaining('could not be parsed'),
    });
    expect(parseEmbeddedActionsPayload('答复\n\n```cindy-actions\n{"actions":[]}\n```\nextra')).toMatchObject({
      hasActionsFence: true,
      error: expect.stringContaining('could not be parsed'),
    });
    expect(parseEmbeddedActionsPayload('```cindy-actions\n[{"tool":"batch_decision","event_id":1,"actions":[]}]\n```')).toEqual({
      replyText: '',
      hasActionsFence: true,
      actions: [{ tool: 'batch_decision', event_id: 1, actions: [] }],
    });
    expect(parseEmbeddedActionsPayload('```cindy-actions\n{"batch_decision":[{"event_id":1,"reply":"好"}]}\n```')).toEqual({
      replyText: '',
      hasActionsFence: true,
      actions: [{ tool: 'batch_decision', event_id: 1, reply: '好' }],
    });
    expect(stripEmbeddedActionsPreview('你好\n```cindy-')).toBe('你好');
    expect(stripEmbeddedActionsPreview('你好\n\n```cindy-actions\n{"actions":[')).toBe('你好');
    expect(stripEmbeddedActionsPreview('你好\n```ts\nconst x = 1;')).toBe('你好\n```ts\nconst x = 1;');
    expect(looksLikeRawJsonEnvelope('{"reply":"hi","targets":[]}')).toBe(true);
    expect(looksLikeRawJsonEnvelope('```json\n{"reply":"hi"}\n```')).toBe(true);
    expect(looksLikeRawJsonEnvelope('普通 Markdown 答复')).toBe(false);
  });

  it('assembles unified repair prompts for every event kind without legacy JSON envelopes', () => {
    const draft = '结论：**完成**\n\n- A\n- `code`';
    const resultRepair = assembleRepairInstruction({
      kind: 'execution_result',
      reason: 'format',
      errorKind: 'json_syntax',
      rawOutput: draft,
    });
    expect(resultRepair).toContain('directly as natural Markdown text');
    expect(resultRepair).toContain('hold_result');
    expect(resultRepair).not.toContain('{"targets":[]}');
    expect(resultRepair).toContain(draft);

    const reviewRepair = assembleRepairInstruction({
      kind: 'goal_review',
      reason: 'format',
      errorKind: 'json_syntax',
      rawOutput: '{"targets":[]}',
    });
    expect(reviewRepair).toContain('submit_review');
    expect(reviewRepair).toContain('cindy-actions');

    const batchRepair = assembleRepairInstruction({
      kind: 'batch',
      reason: 'format',
      errorKind: 'json_syntax',
      rawOutput: '{"decisions":[]}',
    });
    expect(batchRepair).toContain('batch_decision');
    expect(batchRepair).toContain('cindy-actions');
    expect(batchRepair).toContain('{"actions":[{"tool":"batch_decision"');
    expect(batchRepair).toContain('Never return a top-level array');

    const receiptRepair = assembleRepairInstruction({
      kind: 'activity_receipt',
      reason: 'format',
      errorKind: 'json_syntax',
      rawOutput: 'bad',
    });
    expect(receiptRepair).toContain('submit_follow_ups');
    expect(receiptRepair).toContain('Output no reply text');

    const systemRepair = assembleRepairInstruction({
      kind: 'system',
      reason: 'scope',
      errorKind: 'invalid_scope',
      rawOutput: 'bad',
    });
    expect(systemRepair).toContain('System event cannot reply or execute actions');
  });
});
