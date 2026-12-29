import type { SlackIntakeState, SlackIntakeWatchHealth } from './slack-intake-state'
import type { SlackIntakeWatch } from './slack-intake-watch'
import { activeSlackWatchWindow } from './slack-intake-watch-windows'

/** Each watch's last read and error after a pass; `tried` ones without a problem are well again. */
export function mergeWatchHealth(input: {
  health: Readonly<Record<string, SlackIntakeWatchHealth>>
  watches: readonly SlackIntakeWatch[]
  tried: ReadonlySet<string>
  read: ReadonlySet<string>
  readAt: number
  problems: Readonly<Record<string, string[]>>
  failures: Readonly<Record<string, string>>
}): Record<string, SlackIntakeWatchHealth> {
  return Object.fromEntries(
    input.watches.map(({ id }) => {
      const last = input.health[id] ?? { lastReadAt: null, lastError: null }
      const error = [
        ...(input.failures[id] ? [input.failures[id]] : []),
        ...(input.problems[id] ?? [])
      ]
      return [
        id,
        {
          lastReadAt: input.read.has(id) ? input.readAt : last.lastReadAt,
          lastError: error.join('; ') || (input.tried.has(id) ? null : last.lastError)
        }
      ]
    })
  )
}

/** A pass that ended early (a rate limit) shows on every watch with an open window. */
export function failedWatchHealth(
  state: Pick<SlackIntakeState, 'watchHealth'>,
  watches: readonly SlackIntakeWatch[],
  nowMs: number,
  error: string
): Record<string, SlackIntakeWatchHealth> {
  const failed = watches
    .filter((watch) => activeSlackWatchWindow(watch, nowMs))
    .map(({ id }): [string, SlackIntakeWatchHealth] => [
      id,
      { lastReadAt: state.watchHealth[id]?.lastReadAt ?? null, lastError: error }
    ])
  return { ...state.watchHealth, ...Object.fromEntries(failed) }
}
