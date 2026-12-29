import { describe, expect, it } from 'vitest'
import { SlackIntakeDetector } from './slack-intake-detect'
import type { SlackIntakeHandOff } from './slack-intake-handoff-queue'
import type { SlackReadApi, SlackSearchHit } from './slack-intake-message'
import { runSlackIntakeTick } from './slack-intake-poller'
import { normalizeSlackIntakeSettings, type SlackIntakeSettings } from './slack-intake-settings'
import { normalizeSlackIntakeState, type SlackIntakeState } from './slack-intake-state'
import { runSlackIntakeWatchTick } from './slack-intake-watch-poller'
import { fakeApi, hit, NOW, OWNER, raw, SETTINGS, stateAt, ts } from './slack-intake.test-fixture'

const ALERTS = 'C0000000001'
const OTHER = 'C0000000002'
const MINUTE = 60_000
const HOUR = 60 * MINUTE

class RateLimited extends Error {}

const iso = (ms: number): string => new Date(ms).toISOString()
const window = (startMs: number, endMs: number) => ({ start: iso(startMs), end: iso(endMs) })
const OPEN = window(NOW - HOUR, NOW + HOUR)

function watching(
  windows: { start: string; end: string }[],
  extra: Record<string, unknown> = {}
): SlackIntakeSettings {
  return normalizeSlackIntakeSettings({
    ...SETTINGS,
    watches: [{ id: 'oncall', channelIds: [ALERTS], bot: 'Example bot', windows }],
    ...extra
  })
}

const alert = (secondsAgo: number, text = 'alert') =>
  raw(secondsAgo, {
    text,
    userId: null,
    isBot: true,
    bot: { id: 'B0000000001', name: 'Alerts', postsAs: null }
  })

/** Both passes as the service runs them: a detector per process, state saved after each. */
function intake(
  api: SlackReadApi,
  start: SlackIntakeState = stateAt(2 * 3600),
  fails: (bot: string) => boolean = () => false
) {
  let detector = new SlackIntakeDetector(api, {
    isTransient: (error) => error instanceof RateLimited
  })
  let chats = 0
  const sent: { bot: string; chat: string; ts: string; kind: string }[] = []
  const handOff: SlackIntakeHandOff = async (message, chatId, _archive, route) => {
    const bot = route?.watch.bot ?? 'Default bot'
    if (fails(bot)) {
      throw new Error(`No bot named ${bot}`)
    }
    const chat = chatId ?? `chat-${++chats}`
    sent.push({ bot, chat, ts: message.ts, kind: message.kind })
    return { bot, chatId: chat, detail: `handed to ${bot}` }
  }
  const self = {
    state: start,
    sent,
    async pass(which: 'watch' | 'rest', settings: SlackIntakeSettings, nowMs = NOW) {
      const deps = {
        settings,
        nowMs,
        handOff,
        state: self.state,
        save: async (state: SlackIntakeState) => {
          self.state = state
        },
        isTransient: (error: unknown) => error instanceof RateLimited
      }
      sent.length = 0
      await (which === 'watch'
        ? runSlackIntakeWatchTick({ ...deps, detect: (input) => detector.detectWatches(input) })
        : runSlackIntakeTick({ ...deps, detect: (input) => detector.detect(input) }))
      return sent.map((entry) => entry.ts)
    },
    restart() {
      self.state = normalizeSlackIntakeState(JSON.parse(JSON.stringify(self.state)))
      detector = new SlackIntakeDetector(api)
    }
  }
  return self
}

describe('Slack channel watch windows', () => {
  it('includes the start, excludes the end, and reads the last messages after it ends', async () => {
    const settings = watching([window(NOW - 10 * MINUTE, NOW)])
    const late = alert(1)
    const channels = {
      [ALERTS]: [
        raw(0, { ts: `${NOW / 1000 - 601}.999999` }),
        raw(0, { ts: `${NOW / 1000 - 600}.000000` })
      ]
    }
    const api = fakeApi({ channels })
    const run = intake(api)
    expect(await run.pass('watch', settings, NOW - MINUTE)).toEqual([`${NOW / 1000 - 600}.000000`])
    // Posted in the last seconds, and exactly at the end.
    channels[ALERTS].push(late, raw(0, { ts: `${NOW / 1000}.000000` }))
    expect(await run.pass('watch', settings, NOW + 30_000)).toEqual([late.ts])
    expect(await run.pass('watch', settings, NOW + 90_000)).toEqual([])
    const reads = api.calls.length
    // Read to its end: nothing more is asked, whatever is posted.
    await run.pass('watch', settings, NOW + 150_000)
    expect(api.calls.slice(reads).filter((call) => call.startsWith('page'))).toEqual([])
  })

  it('finds messages from before the watch was set, but none past the max age', async () => {
    const api = fakeApi({ channels: { [ALERTS]: [alert(25 * 3600), alert(20 * 3600), alert(60)] } })
    // Intake itself started a minute ago.
    const run = intake(api, stateAt(60))
    expect(await run.pass('watch', watching([window(NOW - 48 * HOUR, NOW + HOUR)]))).toEqual([
      ts(20 * 3600),
      ts(60)
    ])
  })

  it('gives a message of two overlapping windows to the first, once', async () => {
    const settings = watching([
      window(NOW - 2 * HOUR, NOW - 20 * MINUTE),
      window(NOW - 40 * MINUTE, NOW + HOUR)
    ])
    const run = intake(fakeApi({ channels: { [ALERTS]: [alert(3000), alert(1800), alert(600)] } }))
    await run.pass('watch', settings)
    expect(run.sent.map((entry) => [entry.ts, entry.chat])).toEqual([
      [ts(3000), 'chat-1'],
      [ts(1800), 'chat-1'],
      [ts(600), 'chat-2']
    ])
  })

  it('keeps its place and chat over a restart, the same windows set again, and a moved end', async () => {
    const channels = { [ALERTS]: [alert(120)] }
    const run = intake(fakeApi({ channels }))
    expect(await run.pass('watch', watching([OPEN]))).toEqual([ts(120)])
    channels[ALERTS].push(alert(30))
    run.restart()
    // The same instants written with another offset.
    const again = watching([
      { start: '2027-01-15T16:00:00+09:00', end: '2027-01-15T18:00:00+09:00' }
    ])
    expect(again.watches).toEqual(watching([OPEN]).watches)
    expect(await run.pass('watch', again, NOW + MINUTE)).toEqual([ts(30)])
    expect(run.sent[0].chat).toBe('chat-1')
    channels[ALERTS].push(alert(-90))
    await run.pass('watch', watching([window(NOW - HOUR, NOW + 3 * HOUR)]), NOW + 2 * MINUTE)
    expect(run.sent).toEqual([{ bot: 'Example bot', chat: 'chat-1', ts: ts(-90), kind: 'channel' }])
  })
})

describe('Slack channel watch reads', () => {
  it('pages a burst through and hands all of it off, oldest first, over several passes', async () => {
    const burst = Array.from({ length: 45 }, (_, i) => alert(1000 - i))
    const run = intake(fakeApi({ channels: { [ALERTS]: burst }, pageSize: 10 }))
    const got: string[] = []
    for (let pass = 0; pass < 3; pass += 1) {
      got.push(...(await run.pass('watch', watching([OPEN]), NOW + pass * MINUTE)))
    }
    expect(got).toEqual(burst.map((message) => message.ts))
  })

  it('resumes a read cut by a rate limit, and still hands off the channel read before it', async () => {
    const api = fakeApi({
      channels: { [ALERTS]: [alert(500)], [OTHER]: [alert(400), alert(300), alert(200)] },
      pageSize: 1
    })
    const page = api.channelPage
    let limited = false
    api.channelPage = async (channelId, range) => {
      if (range.cursor === '1' && !limited) {
        limited = true
        throw new RateLimited('Slack rate limit')
      }
      return page(channelId, range)
    }
    const settings = watching([], {
      watches: [{ id: 'oncall', channelIds: [ALERTS, OTHER], bot: 'Example bot', windows: [OPEN] }]
    })
    const run = intake(api)
    await expect(run.pass('watch', settings)).rejects.toThrow('Slack rate limit')
    expect(run.sent.map((entry) => entry.ts)).toEqual([ts(500)])
    api.calls.length = 0
    expect(await run.pass('watch', settings, NOW + MINUTE)).toEqual([ts(400), ts(300), ts(200)])
    // The first page is not read again.
    expect(api.calls.filter((call) => call.startsWith(`page ${OTHER}`))).toEqual([
      `page ${OTHER} ${NOW / 1000 - 3600}.000000..${NOW / 1000}.000000 at 1`,
      `page ${OTHER} ${NOW / 1000 - 3600}.000000..${NOW / 1000}.000000 at 2`
    ])
  })

  it('leaves out only the owner, and shows a failing channel as the watch error', async () => {
    const api = fakeApi({
      channels: {
        [ALERTS]: [raw(50, { userId: OWNER }), raw(40, { userId: 'U0NOTIFY01' }), alert(30)]
      }
    })
    const run = intake(api)
    expect(await run.pass('watch', watching([OPEN]))).toEqual([ts(40), ts(30)])
    api.channelPage = async () => {
      throw new Error('Slack conversations.history failed: not_in_channel')
    }
    await run.pass('watch', watching([OPEN]), NOW + MINUTE)
    expect(run.state.watchHealth.oncall).toEqual({
      lastReadAt: NOW,
      lastError: `${ALERTS}: Slack conversations.history failed: not_in_channel`
    })
    expect(run.state.lastError).toBeNull()
  })
})

describe('Slack channel watch and the default bot', () => {
  const mention = (secondsAgo: number, extra: Partial<SlackSearchHit> = {}) =>
    hit(secondsAgo, { channelId: ALERTS, ...extra })

  it('keeps handing off to one bot while the other fails, and loses nothing of either', async () => {
    let broken = 'Example bot'
    // One mention in a watched channel's thread, one elsewhere and newer.
    const inThread = mention(1500, { threadTs: ts(3000) })
    const api = fakeApi({
      mentions: [inThread, hit(100)],
      channels: { [ALERTS]: [alert(500), alert(400)] }
    })
    const run = intake(api, undefined, (bot) => bot === broken)
    const settings = watching([OPEN], { kinds: ['mention'] })
    expect(await run.pass('watch', settings)).toEqual([])
    expect(run.state.watchHealth.oncall.lastError).toBe('No bot named Example bot')
    expect(await run.pass('rest', settings)).toEqual([ts(100)])
    // The search must reach back to the mention still waiting for the failing bot.
    expect(Number(run.state.watermarkTs)).toBeLessThan(Number(inThread.ts))
    broken = 'Default bot'
    api.search = async (query) => (query.startsWith('from:') ? [] : [inThread, hit(50)])
    expect(await run.pass('watch', settings, NOW + MINUTE)).toEqual([ts(500), ts(400)])
    expect(await run.pass('rest', settings, NOW + MINUTE)).toEqual([inThread.ts])
    expect(run.state.lastError).toBe('No bot named Default bot')
    broken = ''
    expect(await run.pass('rest', settings, NOW + 2 * MINUTE)).toEqual([ts(50)])
  })

  it('hands off a message found as a mention and in the channel once, to the watch bot', async () => {
    const text = `<@${OWNER}> look`
    const api = fakeApi({
      mentions: [mention(300), mention(200, { userId: null, isBot: true }), mention(7200)],
      channels: { [ALERTS]: [raw(300, { text }), alert(200, text)] }
    })
    const run = intake(api, stateAt(3 * 3600))
    const settings = watching([OPEN], { kinds: ['mention'] })
    // Whichever pass comes first, the channel's own read brings them, as the bot's in-window mail.
    expect(await run.pass('rest', settings)).toEqual([ts(7200)])
    expect(run.sent[0].bot).toBe('Example bot')
    expect(await run.pass('watch', settings)).toEqual([ts(300), ts(200)])
    expect(await run.pass('rest', settings, NOW + MINUTE)).toEqual([])
  })

  it('sends a mention outside a window to the default bot, and a later watch never repeats it', async () => {
    const text = `<@${OWNER}> look`
    const api = fakeApi({
      mentions: [mention(300), mention(200, { userId: null, isBot: true })],
      channels: { [ALERTS]: [raw(300, { text }), alert(200, text)] }
    })
    const run = intake(api)
    expect(await run.pass('rest', watching([], { kinds: ['mention'] }))).toEqual([ts(300)])
    expect(run.sent[0].bot).toBe('Default bot')
    // The bot's mention was passed over then; the window covers it, so it is handed off now.
    expect(await run.pass('watch', watching([OPEN]), NOW + MINUTE)).toEqual([ts(200)])
    expect(await run.pass('watch', watching([OPEN]), NOW + 2 * MINUTE)).toEqual([])
  })
})

describe('Slack channel watch threads', () => {
  const root = ts(2000)
  const own = (secondsAgo: number, channelId: string, threadTs: string) =>
    hit(secondsAgo, { channelId, threadTs, userId: OWNER, text: 'on it' })

  it('never counts watched channels toward the 30 threads the owner took part in', async () => {
    const watched = Array.from({ length: 60 }, (_, i) => own(100 + i, ALERTS, ts(3000 + i)))
    const others = Array.from({ length: 5 }, (_, i) => own(500 + i, OTHER, ts(4000 + i)))
    const api = fakeApi({ own: [...watched, ...others] })
    const run = intake(api)
    await run.pass('rest', watching([], { kinds: ['thread-reply'] }))
    const reads = api.calls.filter((call) => call.startsWith('replies'))
    expect(reads.filter((call) => call.includes(OTHER))).toHaveLength(5)
    // Followed apart, with their own cap.
    expect(reads.filter((call) => call.includes(ALERTS))).toHaveLength(15)
  })

  it("hands people's replies there to the watch bot, never bots' or the owner's", async () => {
    const replies = {
      [`${ALERTS}/${root}`]: [
        raw(1500, { threadTs: root, text: 'before the owner posted' }),
        raw(1000, { threadTs: root, userId: OWNER }),
        raw(900, { threadTs: root, text: 'is it down?' }),
        { ...alert(800), threadTs: root },
        raw(700, { threadTs: root, userId: OWNER })
      ]
    }
    const api = fakeApi({
      // The bot posted again, as the owner, before the thread was found.
      own: [own(700, ALERTS, root), own(1000, ALERTS, root)],
      replies,
      channels: { [ALERTS]: [alert(600)] }
    })
    const run = intake(api)
    await run.pass('watch', watching([OPEN]))
    expect(run.sent.map(({ ts: at, kind, chat }) => [at, kind, chat])).toEqual([
      [ts(900), 'thread-reply', 'chat-1'],
      [ts(600), 'channel', 'chat-1']
    ])
    // After the window the rest of intake follows them: still the watch's bot, in a chat of its own,
    // except a mention, which goes to the default bot as always.
    const later = NOW + 2 * HOUR
    replies[`${ALERTS}/${root}`].push(
      raw(-7000, { threadTs: root, text: 'and now?' }),
      raw(-7100, { threadTs: root, text: `<@${OWNER}> ping` })
    )
    await run.pass('rest', watching([OPEN]), later)
    expect(run.sent).toEqual([
      { bot: 'Example bot', chat: 'chat-2', ts: ts(-7000), kind: 'thread-reply' },
      { bot: 'Default bot', chat: 'chat-3', ts: ts(-7100), kind: 'mention' }
    ])
    expect(run.state.recent.filter((outcome) => outcome.action === 'skipped')).toEqual([])
  })
})
