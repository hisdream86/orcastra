import type { SlackIntakeMessage } from './slack-intake-message'
import {
  compareSlackTs,
  type SlackIntakeState,
  type SlackIntakeWatchRead
} from './slack-intake-state'
import type { SlackIntakeWatch, SlackIntakeWatchWindow } from './slack-intake-watch'

/** Which watch window a message belongs to, what still has to be read, and when to read next. */

/** After a window ends its last messages are read once more, this much later, so a fast local clock
 *  or a poll just before the end loses none. Nothing posted at or after the end is ever read. */
export const SLACK_INTAKE_WINDOW_CLOSE_GRACE_MS = 60_000

/** The first Slack ts at or after `ms`. */
export function slackTsAtMillis(ms: number): string {
  const whole = Math.floor(ms)
  return `${Math.floor(whole / 1000)}.${String(whole % 1000).padStart(3, '0')}000`
}

export function slackWindowStartTs(window: SlackIntakeWatchWindow): string {
  return slackTsAtMillis(Date.parse(window.start))
}

export function slackWindowEndTs(window: SlackIntakeWatchWindow): string {
  return slackTsAtMillis(Date.parse(window.end))
}

export function isSlackTsInWindow(ts: string, window: SlackIntakeWatchWindow): boolean {
  return (
    compareSlackTs(ts, slackWindowStartTs(window)) >= 0 &&
    compareSlackTs(ts, slackWindowEndTs(window)) < 0
  )
}

/** The window open at `nowMs`; of overlapping ones the first to start. */
export function activeSlackWatchWindow(
  watch: SlackIntakeWatch,
  nowMs: number
): SlackIntakeWatchWindow | null {
  return (
    watch.windows.find(
      (window) => Date.parse(window.start) <= nowMs && nowMs < Date.parse(window.end)
    ) ?? null
  )
}

export function nextSlackWatchWindow(
  watch: SlackIntakeWatch,
  nowMs: number
): SlackIntakeWatchWindow | null {
  return watch.windows.find((window) => Date.parse(window.start) > nowMs) ?? null
}

export function slackWatchedChannels(watches: readonly SlackIntakeWatch[]): Set<string> {
  return new Set(watches.flatMap((watch) => watch.channelIds))
}

/** The watch that speaks for a channel now: one with an open window, else the first that lists it. */
export function slackWatchOfChannel(
  watches: readonly SlackIntakeWatch[],
  channelId: string,
  nowMs: number
): { watch: SlackIntakeWatch; active: boolean } | null {
  const listing = watches.filter((watch) => watch.channelIds.includes(channelId))
  const open = listing.find((watch) => activeSlackWatchWindow(watch, nowMs))
  const watch = open ?? listing[0]
  return watch ? { watch, active: open !== undefined } : null
}

/** `window` null: a reply in a watched channel's thread found with no window open. */
export type SlackIntakeWatchRoute = {
  watch: SlackIntakeWatch
  window: SlackIntakeWatchWindow | null
}

/** The watch a message goes to, or null for the default hand-off bot. The window it was posted in
 *  decides, then a window open now, so everything found in a watched channel during a window goes
 *  to the watch's bot; with neither, only replies in the followed threads do. */
export function slackIntakeWatchRoute(
  message: Pick<SlackIntakeMessage, 'channelId' | 'ts' | 'kind'>,
  watches: readonly SlackIntakeWatch[],
  nowMs: number
): SlackIntakeWatchRoute | null {
  const listing = watches.filter((watch) => watch.channelIds.includes(message.channelId))
  for (const watch of listing) {
    const window = watch.windows.find((candidate) => isSlackTsInWindow(message.ts, candidate))
    if (window) {
      return { watch, window }
    }
  }
  for (const watch of listing) {
    const window = activeSlackWatchWindow(watch, nowMs)
    if (window) {
      return { watch, window }
    }
  }
  return listing.length > 0 && message.kind === 'thread-reply'
    ? { watch: listing[0], window: null }
    : null
}

function windowKey(watchId: string, window: SlackIntakeWatchWindow): string {
  return `watch:${watchId}@${Date.parse(window.start)}`
}

/** One chat per watch and window. A window is known by its start, so setting it again, or moving its
 *  end, keeps the chat. With no window, one chat per Slack thread, apart from the default bot's. */
export function slackIntakeWatchChatKey(
  route: SlackIntakeWatchRoute,
  message: Pick<SlackIntakeMessage, 'channelId' | 'threadTs'>
): string {
  return route.window
    ? windowKey(route.watch.id, route.window)
    : `watch:${route.watch.id}/${message.channelId}/${message.threadTs}`
}

export type SlackIntakeWatchChatKeyParts =
  | { watchId: string; windowStartMs: number }
  | { watchId: string; channelId: string; threadTs: string }

export function parseSlackIntakeWatchChatKey(key: string): SlackIntakeWatchChatKeyParts | null {
  const window = /^watch:([^@/]+)@(\d+)$/.exec(key)
  if (window) {
    return { watchId: window[1], windowStartMs: Number(window[2]) }
  }
  const thread = /^watch:([^@/]+)\/([^/]+)\/([^/]+)$/.exec(key)
  return thread ? { watchId: thread[1], channelId: thread[2], threadTs: thread[3] } : null
}

/** Whether a chat belongs to a window that is still open, however quiet. */
export function isOpenSlackWatchChat(
  key: string,
  watches: readonly SlackIntakeWatch[],
  nowMs: number
): boolean {
  return watches.some((watch) =>
    watch.windows.some(
      (window) => nowMs < Date.parse(window.end) && windowKey(watch.id, window) === key
    )
  )
}

export type SlackIntakeDueRead = {
  key: string
  watch: SlackIntakeWatch
  window: SlackIntakeWatchWindow
  channelId: string
  last: SlackIntakeWatchRead | null
}

function isReadOut(read: SlackIntakeWatchRead, window: SlackIntakeWatchWindow): boolean {
  return (
    read.readTs !== null &&
    compareSlackTs(read.readTs, slackWindowEndTs(window)) >= 0 &&
    read.readAt !== null &&
    read.readAt >= Date.parse(window.end) + SLACK_INTAKE_WINDOW_CLOSE_GRACE_MS
  )
}

/** Channel windows that have started and are not read to their end, within the max age. A window is
 *  read out even when it ended while the host was down. */
export function slackIntakeDueReads(
  watches: readonly SlackIntakeWatch[],
  reads: SlackIntakeState['watchReads'],
  nowMs: number,
  maxAgeHours: number
): SlackIntakeDueRead[] {
  const floorMs = nowMs - maxAgeHours * 3600_000
  return watches.flatMap((watch) =>
    watch.windows
      .filter((window) => Date.parse(window.start) <= nowMs && Date.parse(window.end) > floorMs)
      .flatMap((window) =>
        watch.channelIds.map((channelId) => {
          const key = `${windowKey(watch.id, window)}/${channelId}`
          return { key, watch, window, channelId, last: reads[key] ?? null }
        })
      )
      .filter((due) => !due.last || !isReadOut(due.last, due.window))
  )
}

/** Whether the channel read will bring this message itself, whole and in order: a top-level message
 *  of a window still being read. Not when that read fails; then whoever found it hands it off. */
export function isOwnedBySlackChannelRead(
  message: Pick<SlackIntakeMessage, 'channelId' | 'ts' | 'threadTs'>,
  due: readonly SlackIntakeDueRead[]
): boolean {
  return (
    message.threadTs === message.ts &&
    due.some(
      (read) =>
        read.channelId === message.channelId &&
        isSlackTsInWindow(message.ts, read.window) &&
        !read.last?.error
    )
  )
}

/** Watched channels keep the base interval whatever the schedule says, and a window or channel not
 *  read yet (a window start, a new watch) is read at once. A rate-limit backoff holds all of it. */
export function slackIntakeWatchWake(input: {
  watches: readonly SlackIntakeWatch[]
  reads: SlackIntakeState['watchReads']
  maxAgeHours: number
  intervalSeconds: number
  lastWatchPollAt: number | null
  backoffUntil: number | null
  nowMs: number
  force: boolean
}): { poll: boolean; nextAt: number } {
  const { watches, nowMs } = input
  const nextStart = Math.min(
    ...watches.map((watch) => {
      const next = nextSlackWatchWindow(watch, nowMs)
      return next ? Date.parse(next.start) : Infinity
    })
  )
  const due = slackIntakeDueReads(watches, input.reads, nowMs, input.maxAgeHours)
  if (due.length === 0) {
    return { poll: false, nextAt: nextStart }
  }
  const interval = input.intervalSeconds * 1000
  const backoff = input.backoffUntil ?? 0
  const at =
    input.force || due.some((read) => !read.last)
      ? backoff
      : Math.max(backoff, (input.lastWatchPollAt ?? -Infinity) + interval)
  return nowMs < at
    ? { poll: false, nextAt: Math.min(at, nextStart) }
    : { poll: true, nextAt: Math.min(nowMs + interval, nextStart) }
}
