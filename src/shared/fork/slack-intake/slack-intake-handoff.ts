import { ORCHESTRATION_SESSION_CALLER_ERROR_CODES } from '../../orchestration/orchestration-session-caller-codes'
import { errorCode } from './slack-intake-json'
import { isSlackDirectConversation, type SlackIntakeMessage } from './slack-intake-message'
import {
  formatSlackConversation,
  formatSlackThread,
  slackMessageSummary,
  slackPlainText,
  type SlackMessage
} from './slack-intake-format'
import type { SlackHandOffResult } from './slack-intake-handoff-queue'
import type { SlackIntakeMessageKind } from './slack-intake-settings'
import { slackTsSeconds } from './slack-intake-state'
import type { SlackIntakeWatchRoute } from './slack-intake-watch-windows'
import { slackIntakeArchivePointer } from './slack-intake-archive'

/** What the hand-off needs from the Orca runtime: `orchestration send --to bot:<name> --type handoff`, in process. */
export type SlackIntakeBotPort = {
  /** `chatId` null starts a new chat (`--chat new`); resolves with the chat it landed in when Orca names it.
   *  Rejects with a `SLACK_INTAKE_CHAT_*` code, nothing sent, when `chatId` can take no more mail. */
  send: (input: {
    bot: string
    chatId: string | null
    subject: string
    body: string
  }) => Promise<{ chatId: string | null }>
  /** The bots on this runtime, by name. */
  botNames?: () => string[]
}

/** How much of a DM conversation goes with each DM hand-off. */
export const SLACK_INTAKE_DM_HISTORY_MESSAGES = 20

/** How much of a watched channel's message goes with its hand-off; the cut is stated. */
export const SLACK_INTAKE_WATCH_TEXT_LIMIT = 12_000

/** The runtime's refusal when `--chat` names a chat the bot no longer has. */
export const SLACK_INTAKE_CHAT_GONE = 'bot_chat_not_found'
/** The port's own: a person closed the chat. */
export const SLACK_INTAKE_CHAT_CLOSED = 'slack_intake_chat_closed'
/** The runtime's refusal of a chat no session runs or can be proven to run; raised before mail is stored. */
export const SLACK_INTAKE_CHAT_UNREACHABLE = ORCHESTRATION_SESSION_CALLER_ERROR_CODES.notLive

const CHAT_ENDED: ReadonlyMap<string | null, string> = new Map([
  [SLACK_INTAKE_CHAT_GONE, 'is gone'],
  [SLACK_INTAKE_CHAT_CLOSED, 'was closed'],
  [SLACK_INTAKE_CHAT_UNREACHABLE, 'cannot be reached']
])

const KIND_LABEL: Record<SlackIntakeMessageKind, string> = {
  channel: 'message',
  mention: 'mention',
  'thread-reply': 'reply in your thread',
  dm: 'DM'
}

function channelLabel(message: SlackIntakeMessage): string {
  if (message.channelName) {
    return `#${message.channelName}`
  }
  return message.channelType === 'im'
    ? 'direct message'
    : message.channelType === 'mpim'
      ? 'group DM'
      : message.channelId
}

function asSlackMessage(message: SlackIntakeMessage): SlackMessage {
  return {
    ts: message.ts,
    userId: message.userId,
    userName: message.userName,
    text: message.text
  }
}

/** What was read around the message; empty lists when they could not be read. */
export type SlackHandOffContext = {
  /** Root first, as read with conversations.replies; for a DM only when the message is in a thread. */
  thread: readonly SlackMessage[]
  /** A DM or group DM's latest messages up to this one, oldest first. */
  recent?: readonly SlackMessage[]
}

function contextSections(message: SlackIntakeMessage, context: SlackHandOffContext): string[] {
  const self = [asSlackMessage(message)]
  if (!isSlackDirectConversation(message)) {
    const thread = context.thread.length > 0 ? context.thread : self
    return [
      `Full thread (root first):\n${formatSlackThread(thread)}`,
      'Later messages in this Slack thread are sent to this same chat.'
    ]
  }
  const recent = context.recent?.length ? context.recent : self
  return [
    `Recent ${channelLabel(message)} conversation (oldest first, up to ${SLACK_INTAKE_DM_HISTORY_MESSAGES} messages):\n${formatSlackConversation(recent)}`,
    ...(message.threadTs !== message.ts && context.thread.length > 0
      ? [`Thread it is in (root first):\n${formatSlackThread(context.thread)}`]
      : []),
    'Later messages in this conversation are sent to this same chat while it stays active (a new chat after 3 quiet days).'
  ]
}

function watchAuthor(message: SlackIntakeMessage): string {
  const { bot, userName, userId } = message
  if (message.relayedBy) {
    return `${userName ?? 'unknown'} (posted for them by the bot ${message.relayedBy}${bot ? `, ${bot.id}` : ''})`
  }
  if (message.isBot) {
    const ids = [bot ? `bot ${bot.id}` : 'bot id unknown', ...(userId ? [`user ${userId}`] : [])]
    return `${userName ?? 'unknown bot'} (${ids.join(', ')})`
  }
  const person = userName ? `${userName} (${userId ?? 'unknown id'})` : (userId ?? 'unknown')
  return bot ? `${person}, through ${bot.name ?? 'an app'} (bot ${bot.id})` : person
}

function shortenedText(text: string): string {
  return text.length <= SLACK_INTAKE_WATCH_TEXT_LIMIT
    ? text
    : `${text.slice(0, SLACK_INTAKE_WATCH_TEXT_LIMIT).replace(/[\ud800-\udbff]$/, '')}\n[Shortened: the first ${SLACK_INTAKE_WATCH_TEXT_LIMIT} of ${text.length} characters are shown. Open the permalink for the rest.]`
}

/** What a watch's bot gets: the message whole, bots' attachments and blocks included, and its window. */
export function slackIntakeWatchMail(
  message: SlackIntakeMessage,
  context: SlackHandOffContext,
  route: SlackIntakeWatchRoute,
  archivePath: string | null = null
): { subject: string; body: string } {
  const { watch, window } = route
  const summary = slackMessageSummary(message.text, context.thread[0]?.text ?? '')
  const subject = `Slack watch ${watch.id}, ${KIND_LABEL[message.kind]} in ${channelLabel(message)}: ${summary || 'no text'}`
  const inThread = message.threadTs !== message.ts
  const body = [
    'Orcastra Slack intake found a new Slack message in a channel it watches for you. It only detected it; what to do with it is yours to decide. Orcastra never posts or reacts in Slack.',
    [
      `watch: ${watch.id}`,
      `window: ${window ? `${window.start} to ${window.end}` : 'none open'}`,
      `kind: ${message.kind}`,
      `channel: ${message.channelId}${message.channelName ? ` (#${message.channelName})` : ''}`,
      `ts: ${message.ts}`,
      `time: ${new Date(slackTsSeconds(message.ts) * 1000).toISOString()}`,
      `thread_ts: ${message.threadTs}`,
      `permalink: ${message.permalink ?? 'unknown'}`,
      `author: ${watchAuthor(message)}`,
      ...(message.mentionsOwner || message.kind === 'mention' ? ['mentions_owner: yes'] : [])
    ].join('\n'),
    `Message:\n${shortenedText(slackPlainText(message.text, true, true).trim()) || '(no readable text; open the permalink)'}`,
    ...(archivePath ? [slackIntakeArchivePointer(archivePath)] : []),
    ...(inThread ? [`Full thread (root first):\n${formatSlackThread(context.thread)}`] : []),
    window
      ? "This window's messages are sent to this same chat, oldest first."
      : 'Later messages in this Slack thread are sent to this same chat while no window is open.'
  ].join('\n\n')
  return { subject: subject.slice(0, 120), body }
}

/** Subject (the new chat's title) and body: the message's facts and its thread or DM history, no judgment.
 *  `archivePath`: where the thread's earlier, deleted chat was archived. */
export function slackIntakeHandoffMail(
  message: SlackIntakeMessage,
  context: SlackHandOffContext,
  archivePath: string | null = null
): { subject: string; body: string } {
  const { thread } = context
  const author = message.relayedBy
    ? `${message.userName ?? 'unknown'} (posted for them by the bot ${message.relayedBy})`
    : message.userName
      ? `${message.userName} (${message.userId ?? 'unknown id'})`
      : (message.userId ?? 'unknown')
  const summary = slackMessageSummary(message.text, thread[0]?.text ?? '')
  const subject = `Slack ${KIND_LABEL[message.kind]} in ${channelLabel(message)}: ${summary || 'no text'}`
  const body = [
    'Orcastra Slack intake found a new Slack message for you. It only detected it; what to do with it is yours to decide. Orcastra never posts or reacts in Slack.',
    [
      `kind: ${message.kind}`,
      `channel: ${message.channelId}${message.channelName ? ` (#${message.channelName})` : ` (${channelLabel(message)})`}`,
      `ts: ${message.ts}`,
      `thread_ts: ${message.threadTs}`,
      `permalink: ${message.permalink ?? 'unknown'}`,
      `author: ${author}`
    ].join('\n'),
    `Message:\n${slackPlainText(message.text, true).trim() || '(no text)'}`,
    ...(archivePath ? [slackIntakeArchivePointer(archivePath)] : []),
    ...contextSections(message, context)
  ].join('\n\n')
  return { subject: subject.slice(0, 120), body }
}

/** Sends to the thread's earlier chat when there is one, else (or once it has ended) to a new chat. */
export async function handOffSlackMessage(input: {
  message: SlackIntakeMessage
  context: SlackHandOffContext
  bot: string
  chatId: string | null
  archivePath?: string | null
  /** Set when it goes to a watch's bot. */
  route?: SlackIntakeWatchRoute | null
  port: SlackIntakeBotPort
}): Promise<SlackHandOffResult> {
  const archivePath = input.archivePath ?? null
  const { subject, body } = input.route
    ? slackIntakeWatchMail(input.message, input.context, input.route, archivePath)
    : slackIntakeHandoffMail(input.message, input.context, archivePath)
  const send = (chatId: string | null) => input.port.send({ bot: input.bot, chatId, subject, body })
  let note = ''
  let sent: { chatId: string | null }
  if (input.chatId) {
    try {
      sent = { chatId: (await send(input.chatId)).chatId ?? input.chatId }
    } catch (error) {
      const ended = CHAT_ENDED.get(errorCode(error) ?? null)
      if (!ended) {
        throw error
      }
      note = ` (its earlier chat ${input.chatId} ${ended})`
      sent = await send(null)
    }
  } else {
    sent = await send(null)
  }
  return {
    bot: input.bot,
    chatId: sent.chatId,
    detail: `handed to ${input.bot} chat ${sent.chatId ?? '(unnamed)'}${note}`
  }
}
