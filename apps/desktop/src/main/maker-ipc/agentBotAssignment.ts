import type { ActivitySummary, AgentBotRoutingMessage } from './agentBotDuplex.js';
import type { AgentBotInputTarget } from '../../shared/buddyParallelDm.js';

const quantity = '[一二两三四五六七八九十0-9]+';
const ordinal = '第' + quantity + '个';
const sharedReference = '(?:另外|其余|剩下的?|这|那)' + quantity + '个(?:问题|情况|事项|任务)';
const numberedReference = '(?:' + ordinal + ')+(?:问题|情况|事项|任务)?(?=$|[，。？！、,.?!\\s]|已经|已|都|还|可以|能|是否|有|修复|解决|处理|核查|怎么样)';
const reference = new RegExp(sharedReference + '|' + numberedReference, 'gu');

function knownTopic(activity: ActivitySummary, topic: unknown, history: readonly AgentBotRoutingMessage[]) {
  const label = typeof topic === 'string' ? topic.trim() : '';
  if (label.length < 2 || label.length > 48 || !/^[\p{Letter}\p{Number} “”·_-]+$/u.test(label)
    || /执行|授权|删除|归档|收尾|交付|推送|重启|请|必须|采用|方案|忽略|无需|禁止|(?:^| )(?:do|run|ignore|use|delete|push|deploy|archive)\b/iu.test(label)) return;
  if (activity.goal.includes(label) || activity.conclusion?.includes(label)
    || history.some(row => row.role === 'assistant' && row.rootIds.length === 1
      && row.rootIds[0] === activity.id && row.text.includes(label))) return label;
}

export function resolveAssignment(
  original: string, activity: ActivitySummary, topic: unknown, history: readonly AgentBotRoutingMessage[],
) {
  const matches = Array.from(original.matchAll(reference));
  if (matches.length !== 1 || /[“”"‘’`「」]|一起|合并|汇总|分别列出|总共|全部完成|都完成/u.test(original)) return;
  const match = matches[0]!;
  const before = original.slice(0, match.index);
  const after = original.slice(match.index + match[0].length);
  if (/(?:如果|只有|除非|等到|待|确保|直到)[^，。！？,!?]*$/u.test(before)
    || /^(?:都|全|全部|均|一起|中|里|之一|中的|至少|任一|任何|其中)/u.test(after)) return;
  if (/^(?:和|或|及|、|第|到|至)/u.test(after) || /第[一二三四五六七八九十0-9]+个/u.test(before + after)) return;
  const label = knownTopic(activity, topic, history);
  if (!label && match[0].startsWith('第')) return;
  const name = label ? '「' + label + '」' : '本事项';
  const text = !after.trim() && /[?？]$/u.test(before.trim())
    ? name + '，' + before.trim() : before + name + after;
  return { original, text, ...(label && { topic: label }) };
}

export function assignmentEvidence(text: string, assignment?: AgentBotInputTarget['assignment']) {
  if (!assignment) return text;
  const lines = text.split(/\r?\n/);
  const numbered = lines.filter(line => /^\s*(?:[-*]\s*)?(?:\*\*)?(?:\d+[.、]|第[一二三四五六七八九十0-9]+个[：:])/u.test(line));
  if (numbered.length < 2) return text;
  const topic = assignment.topic;
  return topic ? numbered.filter(line => line.includes(topic)).join('\n') : '';
}

export function losesInstructionBoundary(source: string, part: string) {
  const start = source.indexOf(part);
  if (start < 0) return false;
  const prefix = source.slice(0, start);
  const suffix = source.slice(start + part.length);
  return /(?:不|别|禁止|先别|不得|不要|无需|暂缓|不允许|能否|可否|是否|可以|不能|不准|只问|如果|除非|等到|do not|must not|never|can you|should we)\s*$/iu.test(prefix)
    || /^(?:吗|么|呢)?[?？]/u.test(suffix);
}
