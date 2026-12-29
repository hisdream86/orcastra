import { describe, expect, it } from 'vitest'
import { slackIntakeWatchMail } from '../../../shared/fork/slack-intake/slack-intake-handoff'
import type { SlackIntakeMessage } from '../../../shared/fork/slack-intake/slack-intake-message'
import { SlackWebApi } from './slack-web-api'

const CHANNEL = 'C0000000001'
const TS = '1800000000.000100'
const WINDOW = { start: '2027-01-15T00:00:00.000Z', end: '2027-01-15T09:00:00.000Z' }

/** A Slack message as conversations.history returns it -> the mail the watch's bot gets. */
async function mailOf(slackMessage: Record<string, unknown>) {
  const api = new SlackWebApi(
    'xoxp-test',
    async () =>
      new Response(JSON.stringify({ ok: true, messages: [{ ts: TS, ...slackMessage }] }), {
        status: 200
      })
  )
  const page = await api.channelPage(CHANNEL, { oldestTs: TS, latestTs: TS, cursor: null })
  const [raw] = page.messages
  const message: SlackIntakeMessage = {
    ...raw,
    kind: 'channel',
    channelId: CHANNEL,
    channelName: 'example-alerts',
    channelType: 'channel',
    threadTs: TS,
    userName: raw.bot?.name ?? raw.userName,
    text: raw.content ?? raw.text,
    permalink: `https://acme.slack.com/archives/${CHANNEL}/p1800000000000100`,
    sources: []
  }
  const watch = { id: 'oncall', channelIds: [CHANNEL], bot: 'Example bot', windows: [WINDOW] }
  return slackIntakeWatchMail(message, { thread: [] }, { watch, window: WINDOW })
}

const BOT = {
  subtype: 'bot_message',
  text: '',
  bot_id: 'B0000000001',
  bot_profile: { id: 'B0000000001', name: 'Example alerts' }
}

describe('Slack channel watch mail', () => {
  it('carries an alert whose content is all in an attachment, with its links', async () => {
    const { subject, body } = await mailOf({
      ...BOT,
      attachments: [
        {
          fallback: 'not shown',
          title: '[FIRING:1] High error rate',
          title_link: 'https://alerts.example.com/1',
          text: 'Errors &gt; 5% on <https://example.com/api|the api>',
          fields: [
            { title: 'Severity', value: 'critical' },
            { title: 'Region', value: 'example-1' }
          ],
          actions: [{ type: 'button', text: 'Runbook', url: 'https://example.com/runbook' }],
          footer: 'example-cluster'
        }
      ]
    })
    expect(subject).toContain(
      'Slack watch oncall, message in #example-alerts: [FIRING:1] High error rate'
    )
    expect(body).toContain(
      [
        'watch: oncall',
        'window: 2027-01-15T00:00:00.000Z to 2027-01-15T09:00:00.000Z',
        'kind: channel',
        'channel: C0000000001 (#example-alerts)',
        'ts: 1800000000.000100',
        'time: 2027-01-15T08:00:00.000Z',
        'thread_ts: 1800000000.000100',
        'permalink: https://acme.slack.com/archives/C0000000001/p1800000000000100',
        'author: Example alerts (bot B0000000001)',
        '',
        'Message:',
        '[FIRING:1] High error rate (https://alerts.example.com/1)',
        'Errors > 5% on the api (https://example.com/api)',
        'Severity: critical',
        'Region: example-1',
        'Runbook (https://example.com/runbook)',
        'example-cluster'
      ].join('\n')
    )
  })

  it('carries an alert built only from blocks', async () => {
    const { body } = await mailOf({
      ...BOT,
      blocks: [
        { type: 'header', text: { type: 'plain_text', text: 'Disk almost full' } },
        {
          type: 'section',
          fields: [
            { type: 'mrkdwn', text: '*Host:* example-host' },
            { type: 'mrkdwn', text: '*Used:* 95%' }
          ],
          accessory: {
            type: 'button',
            text: { type: 'plain_text', text: 'Open' },
            url: 'https://example.com/host'
          }
        },
        {
          type: 'rich_text',
          elements: [
            {
              type: 'rich_text_list',
              elements: [
                {
                  type: 'rich_text_section',
                  elements: [
                    { type: 'text', text: 'page ' },
                    { type: 'user', user_id: 'U0000000001' }
                  ]
                }
              ]
            }
          ]
        }
      ]
    })
    expect(body).toContain(
      'Message:\nDisk almost full\n*Host:* example-host\n*Used:* 95%\nOpen (https://example.com/host)\n- page @U0000000001\n\n'
    )
  })

  it('does not repeat the blocks behind a typed message, and says when it cuts a long one', async () => {
    const typed = await mailOf({
      user: 'U0000000001',
      text: 'a &lt; b\n\u2022 *one*',
      blocks: [
        {
          type: 'rich_text',
          elements: [
            { type: 'rich_text_section', elements: [{ type: 'text', text: 'a < b' }] },
            {
              type: 'rich_text_list',
              elements: [{ type: 'rich_text_section', elements: [{ type: 'text', text: 'one' }] }]
            }
          ]
        }
      ]
    })
    expect(typed.body).toContain('Message:\na < b\n\u2022 *one*\n\n')
    const long = await mailOf({ ...BOT, text: 'x'.repeat(12_001) })
    expect(long.body).toContain(
      'x\n[Shortened: the first 12000 of 12001 characters are shown. Open the permalink for the rest.]'
    )
  })
})
