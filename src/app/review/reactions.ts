import { REACTIONS, type Reaction, type ReactionKind } from '../../forge/types'

export const REACTION_EMOJI: Record<ReactionKind, string> = {
  thumbsUp: '👍',
  thumbsDown: '👎',
  laugh: '😄',
  hooray: '🎉',
  confused: '😕',
  heart: '❤️',
  rocket: '🚀',
  eyes: '👀',
}

export function reactionOfEmoji(emoji: string): ReactionKind | null {
  return REACTIONS.find((kind) => REACTION_EMOJI[kind] === emoji) ?? null
}

// The reactions once the signed-in user gave or took back one of a kind.
export function toggledReactions(
  reactions: readonly Reaction[],
  kind: ReactionKind,
  isOn: boolean,
): Reaction[] {
  const current = reactions.find((reaction) => reaction.kind === kind)
  if ((current?.isMine ?? false) === isOn) {
    return [...reactions]
  }
  const count = (current?.count ?? 0) + (isOn ? 1 : -1)
  return REACTIONS.flatMap((each): Reaction[] => {
    if (each === kind) {
      return count > 0 ? [{ kind, count, isMine: isOn }] : []
    }
    const other = reactions.find((reaction) => reaction.kind === each)
    return other ? [other] : []
  })
}
