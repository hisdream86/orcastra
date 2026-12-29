import { describe, expect, it } from 'vitest'
import {
  applySlackIntakeSettingsPatch,
  DEFAULT_SLACK_INTAKE_SETTINGS,
  normalizeSlackIntakeSettings
} from './slack-intake-settings'
import { EMPTY_SLACK_INTAKE_STATE, normalizeSlackIntakeState } from './slack-intake-state'
import { applySlackIntakeWatchChange, normalizeSlackIntakeWatches } from './slack-intake-watch'
import { slackIntakeWatchWake } from './slack-intake-watch-windows'
import { NOW, SETTINGS } from './slack-intake.test-fixture'

const BOTS = ['Example bot', 'Other bot']
const NINE_TO_SIX = { start: '2027-01-15T09:00:00+09:00', end: '2027-01-15T18:00:00+09:00' }
const ONCALL = {
  id: 'oncall',
  channelIds: ['C0000000001'],
  bot: 'Example bot',
  windows: [{ start: '2027-01-15T00:00:00.000Z', end: '2027-01-15T09:00:00.000Z' }]
}

describe('Slack channel watch settings', () => {
  it('adds, changes and removes a watch', () => {
    const added = applySlackIntakeWatchChange(
      [],
      { id: 'OnCall', channelIds: ['c0000000001'], bot: 'bot:example BOT', windows: [NINE_TO_SIX] },
      BOTS
    )
    expect(added).toEqual([ONCALL])
    // The same windows again, whatever their offset or order, change nothing.
    expect(
      applySlackIntakeWatchChange(
        added,
        { id: 'oncall', mustExist: true, windows: [...ONCALL.windows, NINE_TO_SIX] },
        BOTS
      )
    ).toEqual(added)
    expect(applySlackIntakeWatchChange(added, { id: 'oncall', bot: 'Other bot' }, BOTS)).toEqual([
      { ...ONCALL, bot: 'Other bot' }
    ])
    expect(applySlackIntakeWatchChange(added, { id: 'oncall', remove: true }, BOTS)).toEqual([])
  })

  it('refuses bad values by name instead of dropping them', () => {
    const change = (fields: Record<string, unknown>) => () =>
      applySlackIntakeWatchChange([ONCALL], { id: 'oncall', ...fields }, BOTS)
    const at = (start: string, end: string) => change({ windows: [{ start, end }] })
    expect(at(NINE_TO_SIX.end, NINE_TO_SIX.start)).toThrow('must end after it starts')
    expect(at(NINE_TO_SIX.start, NINE_TO_SIX.start)).toThrow('must end after it starts')
    expect(at('2027-01-15T09:00:00', NINE_TO_SIX.end)).toThrow(
      '"2027-01-15T09:00:00" is not an ISO time with an offset'
    )
    expect(at('2027-02-30T09:00:00Z', '2027-03-05T09:00:00Z')).toThrow('is not an ISO time')
    expect(change({ bot: 'Nobody' })).toThrow('No bot named "Nobody"')
    expect(change({ channelIds: ['C0000000001', '#example-alerts'] })).toThrow(
      '#example-alerts is not a Slack channel id'
    )
    expect(change({ id: 'nightly', mustExist: true, windows: [] })).toThrow(
      'No watch named "nightly". Watches: oncall.'
    )
    expect(change({ id: 'nightly', bot: 'Example bot' })).toThrow('is a new watch')
  })

  it('reads settings and state files from before watches, and drops only damaged parts', () => {
    const { watches: _watches, ...old } = SETTINGS
    expect(normalizeSlackIntakeSettings(old)).toEqual({ ...old, watches: [] })
    const { watchReads, watchHealth, channelNames, skipped, lastWatchPollAt, ...before } = {
      ...EMPTY_SLACK_INTAKE_STATE,
      watermarkTs: '1800000000.000000',
      startedTs: '1800000000.000000',
      handled: { 'C0000000001/1800000000.000100': NOW },
      threadChats: { 'C0000000001/1800000000.000100': { chatId: 'chat-1', at: NOW } }
    }
    expect(normalizeSlackIntakeState(before)).toEqual({
      ...before,
      watchReads,
      watchHealth,
      channelNames,
      skipped,
      lastWatchPollAt
    })
    expect(
      normalizeSlackIntakeWatches([
        { ...ONCALL, windows: [...ONCALL.windows, { start: 'x', end: 'y' }] },
        { id: 'broken' }
      ])
    ).toEqual([ONCALL])
    // A client that sends the whole settings back cannot change watches.
    expect(
      applySlackIntakeSettingsPatch(
        { ...DEFAULT_SLACK_INTAKE_SETTINGS, watches: [ONCALL] },
        { watches: [], maxAgeHours: 12 }
      )
    ).toMatchObject({ watches: [ONCALL], maxAgeHours: 12 })
  })
})

describe('Slack channel watch wake', () => {
  const start = Date.parse(ONCALL.windows[0].start)
  const end = Date.parse(ONCALL.windows[0].end)
  const read = { readTs: `${start / 1000}.000000`, readAt: start, at: start, error: null }
  const wake = (nowMs: number, extra: Partial<Parameters<typeof slackIntakeWatchWake>[0]> = {}) =>
    slackIntakeWatchWake({
      watches: [ONCALL],
      reads: { [`watch:oncall@${start}/C0000000001`]: read },
      maxAgeHours: 24,
      intervalSeconds: 60,
      lastWatchPollAt: start,
      backoffUntil: null,
      nowMs,
      force: false,
      ...extra
    })

  it('sleeps until the start, then reads at once and every base interval, held only by a backoff', () => {
    expect(wake(start - 1, { reads: {} })).toEqual({ poll: false, nextAt: start })
    // Another watch was read seconds ago; the new window does not wait for its turn.
    expect(wake(start, { reads: {}, lastWatchPollAt: start - 5000 })).toEqual({
      poll: true,
      nextAt: start + 60_000
    })
    expect(wake(start + 59_000)).toEqual({ poll: false, nextAt: start + 60_000 })
    expect(wake(start + 60_000)).toEqual({ poll: true, nextAt: start + 120_000 })
    expect(wake(start + 60_000, { backoffUntil: start + 90_000, force: true })).toEqual({
      poll: false,
      nextAt: start + 90_000
    })
  })

  it('stops by itself once the ended window is read to its end', () => {
    const done = { readTs: `${end / 1000}.000000`, readAt: end + 60_000, at: end, error: null }
    const reads = { [`watch:oncall@${start}/C0000000001`]: done }
    expect(wake(end + 120_000)).toMatchObject({ poll: true })
    expect(wake(end + 120_000, { reads })).toEqual({ poll: false, nextAt: Infinity })
    // Down through the whole window: read out within the max age, not after it.
    expect(wake(end + 23 * 3600_000, { reads: {} })).toMatchObject({ poll: true })
    expect(wake(end + 24 * 3600_000, { reads: {} })).toMatchObject({ poll: false })
  })
})
