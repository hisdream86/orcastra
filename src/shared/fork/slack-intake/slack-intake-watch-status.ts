import { formatSlackIntakeInterval } from './slack-intake-schedule-syntax'
import type { SlackIntakeSettings } from './slack-intake-settings'
import type { SlackIntakeState } from './slack-intake-state'
import type { SlackIntakeWatchWindow } from './slack-intake-watch'
import { activeSlackWatchWindow, nextSlackWatchWindow } from './slack-intake-watch-windows'

export type SlackIntakeWatchStatus = {
  id: string
  channels: { id: string; name: string | null }[]
  bot: string
  windows: SlackIntakeWatchWindow[]
  /** The window open now; messages are read every `intervalSeconds` while it is. */
  current: SlackIntakeWatchWindow | null
  next: SlackIntakeWatchWindow | null
  intervalSeconds: number
  lastReadAt: number | null
  lastError: string | null
}

export function slackIntakeWatchStatuses(
  settings: SlackIntakeSettings,
  state: Pick<SlackIntakeState, 'channelNames' | 'watchHealth'>,
  nowMs: number
): SlackIntakeWatchStatus[] {
  return settings.watches.map((watch) => ({
    id: watch.id,
    channels: watch.channelIds.map((id) => ({ id, name: state.channelNames[id] ?? null })),
    bot: watch.bot,
    windows: watch.windows,
    current: activeSlackWatchWindow(watch, nowMs),
    next: nextSlackWatchWindow(watch, nowMs),
    intervalSeconds: settings.pollIntervalSeconds,
    lastReadAt: state.watchHealth[watch.id]?.lastReadAt ?? null,
    lastError: state.watchHealth[watch.id]?.lastError ?? null
  }))
}

/** Status lines for the CLI, times in UTC. */
export function slackIntakeWatchLines(
  watches: readonly SlackIntakeWatchStatus[],
  time: (ms: number) => string
): string[] {
  const at = (iso: string): string => time(Date.parse(iso))
  return watches.flatMap((watch) => {
    const channels = watch.channels
      .map(({ id, name }) => (name ? `#${name} (${id})` : id))
      .join(', ')
    const next = watch.next ? `next window ${at(watch.next.start)} to ${at(watch.next.end)}` : null
    const now = watch.current
      ? `open until ${at(watch.current.end)}, read every ${formatSlackIntakeInterval(watch.intervalSeconds)}`
      : 'closed'
    return [
      `Watch ${watch.id}: ${channels} -> ${watch.bot}`,
      `  ${now}; ${next ?? 'no later window'}; last read ${watch.lastReadAt === null ? 'never' : time(watch.lastReadAt)}`,
      ...(watch.lastError ? [`  Last error: ${watch.lastError}`] : [])
    ]
  })
}
