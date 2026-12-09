export interface AgentBotDiscussionPost {
  rootId: string;
  text: string;
  agrees?: boolean;
  hasNewInformation?: boolean;
}

export const AGENT_BOT_AUTOMATIC_ROUNDS = 6;
export const AGENT_BOT_AUTOMATIC_TURNS = 18;

export function readAgentBotDiscussionPost(text: string) {
  const source = text.trim();
  const fenced = /^\x60\x60\x60(?:json)?\s*([\s\S]*?)\s*\x60\x60\x60$/i.exec(source);
  try {
    const result = JSON.parse(fenced?.[1] ?? source);
    if (typeof result?.text === 'string' && result.text.trim()) {
      return { text: result.text.trim().slice(0, 12_000), agrees: result.agrees === true, hasNewInformation: result.hasNewInformation !== false };
    }
  } catch {
  }
  return { text: source.slice(0, 12_000), agrees: false, hasNewInformation: true };
}

interface AgentBotDiscussionTurn {
  rootId: string;
  hopCount: number;
  maxHops: number;
}

export async function runAgentBotDiscussion(
  roots: readonly string[],
  ports: {
    read(turn: AgentBotDiscussionTurn): Promise<AgentBotDiscussionPost | undefined>;
    contribute(turn: AgentBotDiscussionTurn, recent: readonly AgentBotDiscussionPost[]): Promise<AgentBotDiscussionPost>;
    reserve?(turns: readonly AgentBotDiscussionTurn[], round: number): Promise<boolean>;
    onLimit?(): void;
  },
) {
  const posts: AgentBotDiscussionPost[] = [];
  if (roots.length < 2) return posts;
  const maxHops = Math.min(AGENT_BOT_AUTOMATIC_ROUNDS, Math.floor(AGENT_BOT_AUTOMATIC_TURNS / roots.length)) * roots.length;
  for (let offset = 0; offset < maxHops; offset += roots.length) {
    const wave = roots.map((rootId, index) => ({ rootId, hopCount: offset + index, maxHops }));
    const saved = await Promise.all(wave.map(turn => ports.read(turn)));
    if (ports.reserve && !await ports.reserve(wave, offset / roots.length + 1)) {
      ports.onLimit?.();
      return posts;
    }
    const prior = posts.slice(-roots.length);
    const results = await Promise.allSettled(wave.map(async (turn, index) => saved[index] ?? await ports.contribute(turn, prior)));
    posts.push(...results.map(result => {
      if (result.status === 'rejected') throw result.reason;
      return result.value;
    }));
    const completed = posts.slice(-roots.length);
    if (completed.every(post => post.agrees || post.hasNewInformation === false)) return posts;
  }
  ports.onLimit?.();
  return posts;
}
