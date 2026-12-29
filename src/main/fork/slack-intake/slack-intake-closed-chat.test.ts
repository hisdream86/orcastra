// A closed chat must never swallow a Slack message. Runs the real hand-off queue against the real
// `orchestration.send`, chat host and mail store.
import { afterEach, expect, it, vi } from 'vitest'
import { handOffSlackMessage } from '../../../shared/fork/slack-intake/slack-intake-handoff'
import { runSlackIntakeHandOffs } from '../../../shared/fork/slack-intake/slack-intake-handoff-queue'
import type { SlackIntakeMessage } from '../../../shared/fork/slack-intake/slack-intake-message'
import { normalizeSlackIntakeSettings } from '../../../shared/fork/slack-intake/slack-intake-settings'
import { EMPTY_SLACK_INTAKE_STATE } from '../../../shared/fork/slack-intake/slack-intake-state'
import { isOrcaSessionId } from '../../../shared/agent-session/identity/orca-session-address'
import { closeBotSession } from '../../bots/bot-chat-replacement'
import { bot } from '../../bots/team-share/home-worker-start.test-support'
import {
  rig,
  settleTeammateRig,
  stubUserData
} from '../../bots/team-share/teammate-tabs.test-support'
import { getStructuredAgentSessionHost } from '../../native-chat/agent-session-wire/host/structured-agent-session-registry'
import { createSlackIntakeBotPort } from './slack-intake-bot-port'

afterEach(settleTeammateRig)
afterEach(() => vi.restoreAllMocks())

const NOW = 1_800_000_000_000
const CHANNEL = 'C0000000001'
const THREAD = '1799999000.000100'

type Target = 'default bot' | 'watch'

/** Message `n`: a reply in one thread for the default bot, or a new message of a watched channel. */
function slackMessage(target: Target, n: number): SlackIntakeMessage {
  const ts = `1799999${String(100 + n)}.000100`
  return {
    kind: target === 'watch' ? 'channel' : 'thread-reply',
    channelId: CHANNEL,
    channelName: 'example-alerts',
    channelType: 'channel',
    ts,
    threadTs: target === 'watch' ? ts : THREAD,
    userId: 'U0000000001',
    userName: 'asker',
    isBot: false,
    viaApp: false,
    text: `text-${n}.`,
    permalink: null,
    sources: []
  }
}

async function intake(target: Target) {
  const r = await rig()
  stubUserData()
  vi.spyOn(r.runtime.bots, 'enabled').mockReturnValue(true)
  const db = r.runtime.getOrchestrationDb()
  const port = createSlackIntakeBotPort(r.runtime)
  const name = bot(r).name
  const settings = normalizeSlackIntakeSettings({
    enabled: true,
    ownerUserId: 'U0OWNER01',
    handoffBot: name,
    watches:
      target === 'watch'
        ? [
            {
              id: 'oncall',
              channelIds: [CHANNEL],
              bot: name,
              windows: [
                {
                  start: new Date(NOW - 3_600_000).toISOString(),
                  end: new Date(NOW + 3_600_000).toISOString()
                }
              ]
            }
          ]
        : []
  })
  let state = EMPTY_SLACK_INTAKE_STATE
  return {
    r,
    /** One pass over messages 1..`upTo`, as each poll finds the earlier ones again. */
    pass: async (upTo: number) => {
      const found = Array.from({ length: upTo }, (_, index) => slackMessage(target, index + 1))
      const deps = {
        settings,
        nowMs: NOW,
        handOff: (
          message: SlackIntakeMessage,
          chatId: string | null,
          archivePath: string | null,
          route: Parameters<typeof handOffSlackMessage>[0]['route']
        ) =>
          handOffSlackMessage({
            message,
            context: { thread: [] },
            bot: route?.watch.bot ?? settings.handoffBot,
            chatId,
            archivePath,
            route,
            port
          })
      }
      state = (await runSlackIntakeHandOffs(deps, state, found, false)).state
      return state
    },
    /** Every stored hand-off: which message, in which mailbox. */
    stored: () =>
      db.db
        .prepare("SELECT to_handle, body FROM messages WHERE type = 'handoff' ORDER BY rowid")
        .all()
        .map((row) => [/text-\d+/.exec(String(row.body))?.[0], row.to_handle]),
    chat: () => {
      const [chat] = Object.values(state.threadChats)
      if (!chat || !isOrcaSessionId(chat.chatId)) {
        throw new Error('no chat')
      }
      return chat.chatId
    },
    coordinate: (chatId: string) => {
      if (!isOrcaSessionId(chatId)) {
        throw new Error('not a chat')
      }
      db.createRun({
        objective: 'work the bot handed out',
        coordinatorHandle: null,
        coordinatorPaneKey: null,
        coordinatorOrcaSessionId: chatId
      })
    }
  }
}

it.each([
  ['default bot', false],
  ['watch', false],
  // Orca takes mail for a closed chat that coordinated a Run into that Run's mailbox, with no refusal.
  ['default bot', true],
  ['watch', true]
] as const)(
  'moves on to a new chat once the chat is closed (%s, coordinated a Run: %s)',
  async (target, coordinated) => {
    const run = await intake(target)
    await run.pass(1)
    const closed = run.chat()
    if (coordinated) {
      run.coordinate(closed)
    }
    expect(await closeBotSession(run.r.runtime, closed)).toMatchObject({ stopped: true })

    const state = await run.pass(3)
    const next = run.chat()
    expect(next).not.toBe(closed)
    expect(state.failures).toEqual({})
    expect(state.recent.map((row) => [row.action, row.chatId, row.detail])).toEqual([
      ['handed-off', next, expect.not.stringContaining('earlier chat')],
      ['handed-off', next, expect.stringContaining(`(its earlier chat ${closed} was closed)`)],
      ['handed-off', closed, expect.not.stringContaining('earlier chat')]
    ])

    await run.pass(4)
    expect(run.stored()).toEqual([
      ['text-1', `orca_session_id:${closed}`],
      ['text-2', `orca_session_id:${next}`],
      ['text-3', `orca_session_id:${next}`],
      ['text-4', `orca_session_id:${next}`]
    ])
  }
)

it('moves on when the chat closes between the check and the send', async () => {
  const run = await intake('watch')
  await run.pass(1)
  const closed = run.chat()
  const { runtime } = run.r
  const ensure = runtime.ensureStructuredAgentSessionHost.bind(runtime)
  let calls = 0
  vi.spyOn(runtime, 'ensureStructuredAgentSessionHost').mockImplementation(async () => {
    calls += 1
    if (calls === 2) {
      await closeBotSession(runtime, closed)
    }
    return ensure()
  })
  expect((await run.pass(2)).failures).toEqual({})
  expect(run.stored()).toEqual([
    ['text-1', `orca_session_id:${closed}`],
    ['text-2', `orca_session_id:${run.chat()}`]
  ])
  expect(run.chat()).not.toBe(closed)
})

it('moves on when the session after a /clear cannot be verified', async () => {
  const run = await intake('default bot')
  await run.pass(1)
  const lost = run.chat()
  const store = getStructuredAgentSessionHost()?.deps.store
  const record = store?.getConversation(lost)
  if (!store || !record) {
    throw new Error('no chat record')
  }
  const getConversation = store.getConversation.bind(store)
  vi.spyOn(store, 'getConversation').mockImplementation((id) =>
    id === lost
      ? {
          ...record,
          conversationCommand: {
            command: 'clear',
            operationId: 'op-1',
            callerKey: 'caller-1',
            phase: 'committed',
            state: 'completed',
            replacementSessionId: '99999999-9999-4999-8999-999999999999'
          }
        }
      : getConversation(id)
  )
  const state = await run.pass(2)
  expect(state.failures).toEqual({})
  expect(state.recent[0].detail).toContain(`(its earlier chat ${lost} cannot be reached)`)
  expect(run.stored()).toEqual([
    ['text-1', `orca_session_id:${lost}`],
    ['text-2', `orca_session_id:${run.chat()}`]
  ])
})
