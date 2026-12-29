import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  readSlackIntakeSettings,
  readSlackIntakeState,
  writeSlackIntakeSettings,
  writeSlackIntakeState
} from '../../../shared/fork/slack-intake/slack-intake-files'
import { EMPTY_SLACK_INTAKE_STATE } from '../../../shared/fork/slack-intake/slack-intake-state'
import { createSlackIntakeControl } from './slack-intake-control'
import { SlackIntakeService } from './slack-intake-service'

vi.mock('./slack-intake-token-store', () => ({
  readSlackIntakeToken: async () => 'xoxp-test',
  hasSlackIntakeToken: async () => true,
  slackIntakeTokenSealing: () => ({ sealing: 'host-key', sealingNote: null })
}))

const T0 = 1_800_000_000_000
const MINUTE = 60_000
const CHANNEL = 'C0000000001'
const at = (ms: number): string => new Date(ms).toISOString()

let dir = ''
let service: SlackIntakeService | null = null
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'slack-intake-watch-'))
})
afterEach(async () => {
  service?.stop()
  await rm(dir, { recursive: true, force: true })
})

/** The real poller, settings files and Slack client over a fake Slack; `now` is the test's clock. */
function setup() {
  const clock = { now: T0 }
  const calls: string[] = []
  const history: Record<string, unknown>[] = []
  const limits = { history: false }
  const sent: { bot: string; chatId: string | null; body: string }[] = []
  service = new SlackIntakeService({
    userDataPath: dir,
    now: () => clock.now,
    port: {
      botNames: () => ['Default bot', 'Example bot'],
      send: async (mail) => {
        sent.push(mail)
        return { chatId: mail.chatId ?? 'chat-1' }
      }
    },
    fetch: async (url) => {
      const method = url.split('/').at(-1) ?? ''
      calls.push(method)
      if (method === 'conversations.history' && limits.history) {
        return new Response('{}', { status: 429, headers: { 'retry-after': '30' } })
      }
      const body =
        method === 'conversations.history'
          ? { messages: history }
          : method === 'conversations.info'
            ? { channel: { name: 'example-alerts' } }
            : { messages: { matches: [], paging: { pages: 1 } } }
      return new Response(JSON.stringify({ ok: true, ...body }), { status: 200 })
    }
  })
  const running = service
  const control = createSlackIntakeControl({ userDataPath: dir, service: () => running })
  const tick = async (nowMs: number) => {
    clock.now = nowMs
    calls.length = 0
    running.wake()
    return vi.waitFor(async () => {
      const state = await readSlackIntakeState(dir)
      expect(Math.max(state.lastPollAt ?? 0, state.lastWatchPollAt ?? 0)).toBe(nowMs)
      expect(state.nextPollAt ?? 0).toBeGreaterThan(nowMs)
      return state
    })
  }
  return { running, control, tick, calls, history, limits, sent }
}

it('wakes at the window start, reads at the base interval, and leaves the rest its schedule', async () => {
  const { running, control, tick, calls, history, limits, sent } = setup()
  await writeSlackIntakeSettings(dir, {
    enabled: true,
    ownerUserId: 'U0OWNER01',
    kinds: ['mention'],
    schedule: { timezone: 'UTC', defaultIntervalSeconds: 600, windows: [] },
    handoffBot: 'Default bot'
  })
  await writeSlackIntakeState(dir, {
    ...EMPTY_SLACK_INTAKE_STATE,
    watermarkTs: `${T0 / 1000}.000000`,
    startedTs: `${T0 / 1000}.000000`
  })
  const start = T0 + 5 * MINUTE
  await control.configure({
    watch: {
      id: 'oncall',
      channelIds: [CHANNEL],
      bot: 'Example bot',
      windows: [{ start: at(start), end: at(start + 60 * MINUTE) }]
    }
  })
  running.start()
  // The rest would sleep 10 minutes; the window start comes first.
  expect(await tick(T0)).toMatchObject({ lastPollAt: T0, nextPollAt: start })
  expect(calls).not.toContain('conversations.history')

  history.push({ ts: `${start / 1000}.000100`, subtype: 'bot_message', text: 'down' })
  history.push({ ts: `${start / 1000}.000200`, subtype: 'channel_join', user: 'U0000000001' })
  await tick(start)
  expect(await tick(start + MINUTE)).toMatchObject({
    lastPollAt: T0,
    nextPollAt: start + 2 * MINUTE
  })
  expect(sent.map(({ bot, chatId }) => [bot, chatId])).toEqual([['Example bot', null]])

  // A rate limit holds everything, but does not put off the rest's own next poll.
  limits.history = true
  const limited = start + 2 * MINUTE
  await tick(limited)
  await vi.waitFor(async () =>
    expect(await readSlackIntakeState(dir)).toMatchObject({
      lastPollAt: T0,
      lastWatchPollAt: limited,
      backoffUntil: limited + 30_000
    })
  )
  expect((await control.status()).watches?.[0]).toMatchObject({
    channels: [{ id: CHANNEL, name: 'example-alerts' }],
    lastReadAt: start + MINUTE,
    lastError: 'Slack rate limit; retrying in 30s'
  })
  limits.history = false
  await tick(T0 + 10 * MINUTE)
  expect(calls).toContain('search.messages')
  expect(calls).toContain('conversations.history')
  expect(sent).toHaveLength(1)
})

it('refuses an unknown bot, and keeps two settings changes made at once', async () => {
  const { control } = setup()
  const watch = { id: 'oncall', channelIds: [CHANNEL], bot: 'Example bot' }
  await expect(control.configure({ watch: { ...watch, bot: 'Nobody' } })).rejects.toMatchObject({
    name: 'InvalidArgumentError',
    message: 'No bot named "Nobody" on this runtime. Bots here: Default bot, Example bot.'
  })
  await Promise.all([control.configure({ watch }), control.configure({ maxAgeHours: 12 })])
  expect(await readSlackIntakeSettings(dir)).toMatchObject({
    maxAgeHours: 12,
    watches: [{ ...watch, windows: [] }]
  })
})
