import type { SlackIntakeDetectInput } from './slack-intake-detect'
import {
  runSlackIntakeHandOffs,
  settledSlackSources,
  type SlackIntakeQueueDeps
} from './slack-intake-handoff-queue'
import type { SlackIntakeDetection } from './slack-intake-message'
import { mergeWatchHealth } from './slack-intake-watch-health'
import {
  isOwnedBySlackChannelRead,
  isSlackTsInWindow,
  slackIntakeDueReads
} from './slack-intake-watch-windows'
import {
  compareSlackTs,
  slackTsFromMillis,
  slackTsSeconds,
  SLACK_INTAKE_THREAD_CHAT_LIMIT,
  SLACK_INTAKE_THREAD_CHAT_TTL_MS,
  pruneSlackIntakeUnreadable,
  type SlackIntakeState
} from './slack-intake-state'

export const SLACK_INTAKE_OVERLAP_SECONDS = 10 * 60

/** Earliest message ts (seconds) the mention search reads: an overlap before the watermark, never past the max age. */
export function slackIntakeWindowStart(
  watermarkTs: string,
  nowMs: number,
  maxAgeHours: number
): number {
  return Math.max(
    slackTsSeconds(watermarkTs) - SLACK_INTAKE_OVERLAP_SECONDS,
    Math.floor(nowMs / 1000) - maxAgeHours * 3600
  )
}

export type SlackIntakeTickDeps = SlackIntakeQueueDeps & {
  state: SlackIntakeState
  /** Every kind the settings turn on; read errors other than a rate limit come back as problems. */
  detect: (input: SlackIntakeDetectInput) => Promise<SlackIntakeDetection>
}

export type SlackIntakeTickResult = {
  state: SlackIntakeState
  handedOff: number
  /** Set when a hand-off to the default bot failed; its queue stopped there. */
  failure: string | null
}

function pruneThreadChats(
  chats: SlackIntakeState['threadChats'],
  nowMs: number
): SlackIntakeState['threadChats'] {
  return Object.fromEntries(
    Object.entries(chats)
      .filter(([, chat]) => chat.at >= nowMs - SLACK_INTAKE_THREAD_CHAT_TTL_MS)
      .sort(([, left], [, right]) => right.at - left.at)
      .slice(0, SLACK_INTAKE_THREAD_CHAT_LIMIT)
  )
}

/** One poll. Detection errors propagate (the caller records and backs off); hand-off errors stop that bot's queue. */
export async function runSlackIntakeTick(
  deps: SlackIntakeTickDeps
): Promise<SlackIntakeTickResult> {
  const { settings, nowMs } = deps
  let state: SlackIntakeState = { ...deps.state, lastPollAt: nowMs }
  if (!state.watermarkTs) {
    // First start: begin from now rather than replaying the past day.
    const now = slackTsFromMillis(nowMs)
    state = {
      ...state,
      watermarkTs: now,
      startedTs: now,
      lastSuccessAt: nowMs,
      lastError: null
    }
    await deps.save?.(state)
    return { state, handedOff: 0, failure: null }
  }
  const floorSeconds = Math.max(
    Math.floor(nowMs / 1000) - settings.maxAgeHours * 3600,
    slackTsSeconds(state.startedTs ?? state.watermarkTs)
  )
  const floorTs = `${floorSeconds}.000000`
  const detection = await deps.detect({
    settings,
    nowMs,
    mentionOldestSeconds: slackIntakeWindowStart(state.watermarkTs, nowMs, settings.maxAgeHours),
    floorTs,
    sources: state.sources,
    unreadable: state.unreadable
  })
  // A watched channel's own read brings these, whole and in order.
  const due = slackIntakeDueReads(settings.watches, state.watchReads, nowMs, settings.maxAgeHours)
  const messages = detection.messages
    .filter(
      (message) =>
        slackTsSeconds(message.ts) >= floorSeconds && !isOwnedBySlackChannelRead(message, due)
    )
    // Its read fails, so what search found is handed off as the channel message it is.
    .map((message) =>
      message.threadTs === message.ts &&
      due.some(
        (read) => read.channelId === message.channelId && isSlackTsInWindow(message.ts, read.window)
      )
        ? { ...message, kind: 'channel' as const, mentionsOwner: message.kind === 'mention' }
        : message
    )
    .sort((left, right) => compareSlackTs(left.ts, right.ts))

  const queue = await runSlackIntakeHandOffs(deps, state, messages, true)
  const { handedOff, failure } = queue
  state = queue.state
  // A source moves on only when nothing read from it is still waiting for a hand-off.
  const sources = settledSlackSources(state, messages, detection.checked)
  const cutoff = nowMs - (settings.maxAgeHours * 3600 + SLACK_INTAKE_OVERLAP_SECONDS) * 1000
  state = {
    ...state,
    handled: Object.fromEntries(Object.entries(state.handled).filter(([, at]) => at >= cutoff)),
    skipped: Object.fromEntries(Object.entries(state.skipped).filter(([, at]) => at >= cutoff)),
    // An older cursor reads the same as none: both start at the floor.
    sources: Object.fromEntries(
      Object.entries(sources).filter(([, ts]) => slackTsSeconds(ts) >= floorSeconds)
    ),
    threadChats: pruneThreadChats(state.threadChats, nowMs),
    watchHealth: mergeWatchHealth({
      health: state.watchHealth,
      watches: settings.watches,
      // One with nothing due was read here, by its threads alone.
      tried: new Set(
        settings.watches
          .filter((watch) => !due.some((read) => read.watch.id === watch.id))
          .map((watch) => watch.id)
      ),
      read: new Set(),
      readAt: nowMs,
      problems: detection.watchProblems ?? {},
      failures: queue.watchFailures
    }),
    unreadable: pruneSlackIntakeUnreadable({ ...state.unreadable, ...detection.unreadable }, nowMs),
    lastError: failure ?? (detection.problems.join('; ') || null),
    ...(failure ? {} : { lastSuccessAt: nowMs })
  }
  await deps.save?.(state)
  return { state, handedOff, failure }
}
