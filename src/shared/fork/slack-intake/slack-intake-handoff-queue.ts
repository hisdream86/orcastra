import { slackMessageSummary } from './slack-intake-format'
import {
  isSlackDirectConversation,
  slackMessageKey,
  slackThreadGroupKey,
  type SlackIntakeMessage
} from './slack-intake-message'
import type { SlackIntakeSettings } from './slack-intake-settings'
import {
  compareSlackTs,
  SLACK_INTAKE_DM_CHAT_IDLE_MS,
  withRecentOutcome,
  type SlackIntakeOutcome,
  type SlackIntakeState
} from './slack-intake-state'
import {
  slackIntakeWatchChatKey,
  slackIntakeWatchRoute,
  type SlackIntakeWatchRoute
} from './slack-intake-watch-windows'

/** What a hand-off did: the bot and the chat it now lives in (null when the chat could not be named). */
export type SlackHandOffResult = { bot: string; chatId: string | null; detail: string }

export const SLACK_INTAKE_MAX_HAND_OFFS_PER_TICK = 5
/** A watched channel's burst needs no further Slack calls, so more of it goes at once. */
export const SLACK_INTAKE_MAX_WATCH_HAND_OFFS_PER_PASS = 20
/** A hand-off that keeps failing is recorded as skipped after this many ticks, so it cannot wedge the queue. */
export const SLACK_INTAKE_MAX_ATTEMPTS = 5

/** Skips not listed in recent outcomes: routine, and they would crowd out the hand-offs. */
const UNRECORDED_SKIPS: ReadonlySet<string> = new Set(['own message', 'excluded user'])

/** Whether a skip is listed in recent outcomes, so status shows why a message was passed over. */
export function isRecordedSlackSkip(reason: string): boolean {
  return !UNRECORDED_SKIPS.has(reason)
}

/** Why a message is passed over without a hand-off, or null to hand it off. */
export function slackMessageSkipReason(
  message: SlackIntakeMessage,
  settings: Pick<SlackIntakeSettings, 'ownerUserId' | 'excludeUserIds'>
): string | null {
  if (message.kind === 'channel') {
    // A watched channel hands off everyone's messages, bots' and excluded users' too.
    return message.userId && message.userId === settings.ownerUserId ? 'own message' : null
  }
  if (message.isBot) {
    // A bot posting under a person's name may be a relay bot; name it so it can be listed.
    return message.botCheckError
      ? `bot message (author not checked: ${message.botCheckError})`
      : message.bot?.postsAs
        ? `bot message (${message.bot.id}, posts as ${message.bot.postsAs})`
        : 'bot message'
  }
  if (!message.userId && !message.relayedBy) {
    return 'no author'
  }
  // A relayed message has no `user`, so it is never the owner's own or an excluded user's.
  if (message.userId && message.userId === settings.ownerUserId) {
    return 'own message'
  }
  if (message.userId && settings.excludeUserIds.includes(message.userId)) {
    return 'excluded user'
  }
  if (
    message.kind === 'mention' &&
    (!settings.ownerUserId || !message.text.includes(`<@${settings.ownerUserId}>`))
  ) {
    return 'does not mention the owner'
  }
  return null
}

/** The chat a message's thread or DM conversation went to, unless a DM has been quiet too long. */
export function slackIntakeChatFor(
  state: Pick<SlackIntakeState, 'threadChats'>,
  message: SlackIntakeMessage,
  nowMs: number
): string | null {
  const chat = state.threadChats[slackThreadGroupKey(message)]
  if (!chat) {
    return null
  }
  const idle = nowMs - chat.at >= SLACK_INTAKE_DM_CHAT_IDLE_MS
  return isSlackDirectConversation(message) && idle ? null : chat.chatId
}

/** Dealt with already. A watched channel's message that was only passed over (as a bot's mention,
 *  before its watch was set) is not. */
export function isSlackMessageSettled(
  state: Pick<SlackIntakeState, 'handled' | 'skipped'>,
  message: SlackIntakeMessage
): boolean {
  const key = slackMessageKey(message)
  return (
    state.handled[key] !== undefined &&
    (message.kind !== 'channel' || state.skipped[key] === undefined)
  )
}

/** Resolves with what was done; rejects when the hand-off failed and must be retried.
 *  `chatId` is the bot chat this message's group went to before, if any; `archivePath` the archive
 *  of its earlier, deleted chat when it starts a new one; `route` null for the default bot. */
export type SlackIntakeHandOff = (
  message: SlackIntakeMessage,
  chatId: string | null,
  archivePath: string | null,
  route: SlackIntakeWatchRoute | null
) => Promise<SlackHandOffResult>

export type SlackIntakeQueueDeps = {
  settings: SlackIntakeSettings
  nowMs: number
  handOff: SlackIntakeHandOff
  /** Persist after each hand-off so a crash mid-tick never repeats one. */
  save?: (state: SlackIntakeState) => Promise<void>
  /** Errors (such as a rate limit) that end the tick without counting as a failed attempt. */
  isTransient?: (error: unknown) => boolean
}

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 500)
}

/** Hands messages (oldest first) to the default bot and to each watch's bot. Each of these targets
 *  stops at its own failure, so nothing passes it, or at its own cap; the others carry on. */
export async function runSlackIntakeHandOffs(
  deps: SlackIntakeQueueDeps,
  start: SlackIntakeState,
  messages: readonly SlackIntakeMessage[],
  /** The mention search starts from the watermark, so only its own tick may move it. */
  movesWatermark: boolean
): Promise<{
  state: SlackIntakeState
  handedOff: number
  /** The default bot's failure. */
  failure: string | null
  /** Watch id -> its bot's failure. */
  watchFailures: Record<string, string>
}> {
  const { settings, nowMs } = deps
  let state = start
  let settledUpTo = 0

  const settle = (message: SlackIntakeMessage, passedOver: boolean): void => {
    const key = slackMessageKey(message)
    const { [key]: _done, ...failures } = state.failures
    const { [key]: _skipped, ...skipped } = state.skipped
    state = {
      ...state,
      handled: { ...state.handled, [key]: nowMs },
      skipped: passedOver && message.kind !== 'channel' ? { ...skipped, [key]: nowMs } : skipped,
      failures
    }
    // Up to the first message still waiting for either bot, so the next search finds that one again.
    while (
      movesWatermark &&
      settledUpTo < messages.length &&
      isSlackMessageSettled(state, messages[settledUpTo])
    ) {
      const { ts } = messages[settledUpTo]
      if (compareSlackTs(ts, state.watermarkTs ?? ts) > 0) {
        state = { ...state, watermarkTs: ts }
      }
      settledUpTo += 1
    }
  }
  const record = (
    message: SlackIntakeMessage,
    result: Pick<SlackIntakeOutcome, 'action' | 'detail'> & Partial<SlackHandOffResult>
  ): void => {
    const outcome: SlackIntakeOutcome = {
      key: slackMessageKey(message),
      at: nowMs,
      kind: message.kind,
      channelId: message.channelId,
      channelName: message.channelName,
      ts: message.ts,
      threadTs: message.threadTs,
      author: message.userName ?? message.userId ?? message.bot?.id ?? null,
      summary: slackMessageSummary(message.text),
      permalink: message.permalink,
      action: result.action,
      detail: message.relayedBy ? `${result.detail} (via ${message.relayedBy})` : result.detail
    }
    if (result.bot) {
      outcome.bot = result.bot
    }
    if (result.chatId) {
      outcome.chatId = result.chatId
    }
    state = withRecentOutcome(state, outcome)
  }

  const sent = new Map<string | null, number>()
  const stopped = new Set<string | null>()
  let failure: string | null = null
  const watchFailures: Record<string, string> = {}
  for (const message of messages) {
    if (isSlackMessageSettled(state, message)) {
      continue
    }
    const route = slackIntakeWatchRoute(message, settings.watches, nowMs)
    const target = route?.watch.id ?? null
    if (stopped.has(target)) {
      continue
    }
    const skip = slackMessageSkipReason(message, settings)
    if (skip) {
      if (isRecordedSlackSkip(skip)) {
        record(message, { action: 'skipped', detail: skip })
      }
      settle(message, true)
      continue
    }
    const count = sent.get(target) ?? 0
    if (
      count >=
      (route ? SLACK_INTAKE_MAX_WATCH_HAND_OFFS_PER_PASS : SLACK_INTAKE_MAX_HAND_OFFS_PER_TICK)
    ) {
      stopped.add(target)
      continue
    }
    sent.set(target, count + 1)
    const key = slackMessageKey(message)
    const group = route ? slackIntakeWatchChatKey(route, message) : slackThreadGroupKey(message)
    try {
      const chatId = route
        ? (state.threadChats[group]?.chatId ?? null)
        : slackIntakeChatFor(state, message, nowMs)
      const archived = chatId === null ? (state.archive.byThread[group]?.path ?? null) : null
      const result = await deps.handOff(message, chatId, archived, route)
      record(message, { ...result, action: 'handed-off' })
      settle(message, false)
      if (result.chatId) {
        state = {
          ...state,
          threadChats: { ...state.threadChats, [group]: { chatId: result.chatId, at: nowMs } }
        }
      }
      await deps.save?.(state)
    } catch (error) {
      if (deps.isTransient?.(error)) {
        await deps.save?.(state)
        throw error
      }
      const reason = errorText(error)
      if (route) {
        watchFailures[route.watch.id] = reason
      } else {
        failure = reason
      }
      const attempts = (state.failures[key] ?? 0) + 1
      if (attempts >= SLACK_INTAKE_MAX_ATTEMPTS) {
        record(message, {
          action: 'skipped',
          detail: `gave up after ${attempts} failed attempts: ${reason}`
        })
        settle(message, false)
      } else {
        record(message, { action: 'failed', detail: reason })
        state = { ...state, failures: { ...state.failures, [key]: attempts } }
      }
      // Stop this target here so nothing passes a message that still has to be handed off.
      stopped.add(target)
    }
  }
  return {
    state,
    handedOff: [...sent.values()].reduce((total, count) => total + count, 0),
    failure,
    watchFailures
  }
}

/** Sources read this time -> where they were read through, for those with nothing left waiting. */
export function settledSlackSources(
  state: SlackIntakeState,
  messages: readonly SlackIntakeMessage[],
  checked: Readonly<Record<string, string>>
): Record<string, string> {
  const pending = new Set(
    messages
      .filter((message) => !isSlackMessageSettled(state, message))
      .flatMap((message) => message.sources)
  )
  return {
    ...state.sources,
    ...Object.fromEntries(Object.entries(checked).filter(([source]) => !pending.has(source)))
  }
}
