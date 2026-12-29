import { mergeWatchHealth } from './slack-intake-watch-health'
import {
  isSlackMessageSettled,
  runSlackIntakeHandOffs,
  settledSlackSources,
  type SlackIntakeQueueDeps
} from './slack-intake-handoff-queue'
import type { SlackIntakeMessage } from './slack-intake-message'
import {
  compareSlackTs,
  SLACK_INTAKE_WATCH_READ_TTL_MS,
  type SlackIntakeState,
  type SlackIntakeWatchRead
} from './slack-intake-state'
import type {
  SlackIntakeWatchDetectInput,
  SlackIntakeWatchDetection
} from './slack-intake-watch-detect'

export type SlackIntakeWatchTickDeps = SlackIntakeQueueDeps & {
  state: SlackIntakeState
  detect: (input: SlackIntakeWatchDetectInput) => Promise<SlackIntakeWatchDetection>
}

/** One pass over the watched channels, apart from the other kinds' tick. A rate limit is thrown only
 *  after what was read before it is handed off and saved. */
export async function runSlackIntakeWatchTick(
  deps: SlackIntakeWatchTickDeps
): Promise<{ state: SlackIntakeState; handedOff: number }> {
  const { settings, nowMs } = deps
  const before = deps.state
  const detection = await deps.detect({
    settings,
    nowMs,
    // Not when intake started: a window reaches back to its own start.
    floorTs: `${Math.floor(nowMs / 1000) - settings.maxAgeHours * 3600}.000000`,
    sources: before.sources,
    reads: before.watchReads,
    channelNames: before.channelNames
  })
  const messages = detection.messages.toSorted((left, right) => compareSlackTs(left.ts, right.ts))
  const queue = await runSlackIntakeHandOffs(
    deps,
    {
      ...before,
      lastWatchPollAt: nowMs,
      channelNames: { ...before.channelNames, ...detection.channelNames }
    },
    messages,
    false
  )
  let state = queue.state
  const watchReads: Record<string, SlackIntakeWatchRead> = { ...state.watchReads }
  for (const [key, read] of Object.entries(detection.reads)) {
    const last = watchReads[key]
    watchReads[key] = {
      readTs: read ? readThrough(state, messages, key, read.latestTs) : (last?.readTs ?? null),
      readAt: read ? read.startedAt : (last?.readAt ?? null),
      at: nowMs,
      error: detection.readErrors[key] ?? null
    }
  }
  const watchOfRead = (key: string): string => key.slice('watch:'.length, key.indexOf('@'))
  state = {
    ...state,
    sources: settledSlackSources(state, messages, detection.checked),
    watchReads: Object.fromEntries(
      Object.entries(watchReads).filter(
        ([, read]) => nowMs - read.at < SLACK_INTAKE_WATCH_READ_TTL_MS
      )
    ),
    watchHealth: mergeWatchHealth({
      health: state.watchHealth,
      watches: settings.watches,
      tried: new Set(Object.keys(detection.reads).map(watchOfRead)),
      readAt: nowMs,
      read: new Set(
        Object.entries(detection.reads)
          .filter(([, read]) => read !== null)
          .map(([key]) => watchOfRead(key))
      ),
      problems: detection.problems,
      failures: queue.watchFailures
    })
  }
  await deps.save?.(state)
  if (detection.rateLimit) {
    throw detection.rateLimit
  }
  return { state, handedOff: queue.handedOff }
}

/** Read through to its end, or only to the oldest message still waiting for a hand-off. */
function readThrough(
  state: SlackIntakeState,
  messages: readonly SlackIntakeMessage[],
  key: string,
  latestTs: string
): string {
  const waiting = messages.find(
    (message) => message.sources.includes(key) && !isSlackMessageSettled(state, message)
  )
  return waiting?.ts ?? latestTs
}
