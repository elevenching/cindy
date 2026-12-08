export interface AgentBotDiscussionPost {
  rootId: string;
  text: string;
  agrees?: boolean;
}

export function nextAgentBotDiscussionTurn(
  roots: readonly string[],
  posts: readonly AgentBotDiscussionPost[],
): { rootId: string; hopCount: number; maxHops: number; summarize: boolean } {
  const maxHops = roots.length * 2;
  const hopCount = posts.length;
  const lastCycle = posts.slice(-roots.length);
  const consensus = lastCycle.length === roots.length && lastCycle.every(post => post.agrees);
  const summarize = consensus || hopCount >= maxHops;
  return { rootId: roots[summarize ? 0 : hopCount % roots.length]!, hopCount, maxHops, summarize };
}

export function readAgentBotDiscussionPost(text: string) {
  const source = text.trim();
  const fenced = /^\x60\x60\x60(?:json)?\s*([\s\S]*?)\s*\x60\x60\x60$/i.exec(source);
  try {
    const result = JSON.parse(fenced?.[1] ?? source);
    if (typeof result?.text === 'string' && result.text.trim()) {
      return { text: result.text.trim().slice(0, 12_000), agrees: result.agrees === true };
    }
  } catch {
    // Plain text remains a contribution and does not count toward consensus.
  }
  return { text: source.slice(0, 12_000), agrees: false };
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
  },
) {
  const posts: AgentBotDiscussionPost[] = [];
  if (roots.length < 2) return posts;
  for (;;) {
    const { summarize, ...turn } = nextAgentBotDiscussionTurn(roots, posts);
    if (summarize) return posts;
    posts.push(await ports.read(turn) ?? await ports.contribute(turn, posts.slice(-roots.length)));
  }
}
