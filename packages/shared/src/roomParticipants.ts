import type { RoleBotRecord, TeamRoomRecord } from "./domain.js";

// The composer and the runtime must agree. Quoting an agent's answer or
// handing off a transcript must not silently direct the next round.
export function roomParticipants(
  room: Pick<TeamRoomRecord, "currentRound" | "maxRounds" | "status">,
  members: RoleBotRecord[], moderator: RoleBotRecord, message: string, singleRound = false,
) {
  const body = message.toLowerCase().split(/\r\n|[\r\n\u2028\u2029]/).filter(line => !/^\s*>/.test(line)).join("\n");
  const names = members.flatMap(bot => [bot.name, bot.role, bot.id].filter(Boolean)
    .map(alias => ({ bot, alias: alias.toLowerCase() })));
  const ids = new Set<string>();
  for (const match of body.matchAll(/@/g)) {
    const at = match.index!;
    if (at && /[a-z0-9._%+-]/.test(body[at - 1])) continue;
    const matches = names.filter(({ alias }) => body.startsWith(alias, at + 1) &&
      !/[a-z0-9_-]/.test(body[at + alias.length + 1] ?? ""));
    const longest = Math.max(...matches.map(m => m.alias.length));
    for (const { alias, bot } of matches) if (alias.length === longest) ids.add(bot.id);
  }
  const mentioned = members.filter(b => ids.has(b.id));
  const others = members.filter(b => b.id !== moderator.id);
  const speakers = mentioned.length ? mentioned : others.length ? others : [moderator];
  const current = room.status === "converged" ? 0 : room.currentRound;
  const remaining = Math.max(0, room.maxRounds - current);
  const rounds = singleRound || mentioned.length ? Math.min(1, remaining) : remaining;
  return { mentioned, speakers, rounds, summarize: current + rounds >= room.maxRounds };
}
