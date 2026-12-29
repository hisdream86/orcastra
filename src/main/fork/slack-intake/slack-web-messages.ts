import type {
  SlackBotIdentity,
  SlackChannelType,
  SlackRawMessage,
  SlackSearchHit
} from '../../../shared/fork/slack-intake/slack-intake-message'
import {
  isSlackBlockOnlyMessage,
  slackMessageText
} from '../../../shared/fork/slack-intake/slack-intake-format'
import { slackMessageContent } from '../../../shared/fork/slack-intake/slack-intake-content'
import { isSlackTs } from '../../../shared/fork/slack-intake/slack-intake-state'
import { parseSlackThreadUrl } from '../../../shared/fork/slack/slack-thread-url'
import {
  jsonArray,
  jsonRecord,
  jsonString,
  type JsonRecord
} from '../../../shared/fork/slack-intake/slack-intake-json'

/** Slack's message JSON reduced to what intake needs. */

function hasAppMarkers(message: JsonRecord): boolean {
  return (
    typeof message.bot_id === 'string' ||
    typeof message.app_id === 'string' ||
    (message.bot_profile !== undefined && message.bot_profile !== null)
  )
}

/** A bot identity posted it. A person posting through an app with their own token keeps their own
 *  `user` beside the app's `bot_id`, as does an app posting as its bot user; see `viaApp`. */
function isBotMessage(message: JsonRecord): boolean {
  return message.subtype === 'bot_message' || (!jsonString(message.user) && hasAppMarkers(message))
}

/** Search drops app markers, so a block-built message with a person as `user` counts as via an app too. */
function isViaApp(message: JsonRecord): boolean {
  return (
    !isBotMessage(message) &&
    Boolean(jsonString(message.user)) &&
    (hasAppMarkers(message) || isSlackBlockOnlyMessage(message))
  )
}

function botIdentity(message: JsonRecord): SlackBotIdentity | null {
  const profile = jsonRecord(message.bot_profile)
  const id = jsonString(message.bot_id) ?? jsonString(profile.id)
  return id ? { id, name: jsonString(profile.name), postsAs: jsonString(message.username) } : null
}

/** Membership and channel-setting notices: nobody wrote these to the owner. */
const NOTICE_SUBTYPES: readonly unknown[] = [
  'channel_join',
  'channel_leave',
  'group_join',
  'group_leave',
  'channel_topic',
  'channel_purpose',
  'channel_name',
  'channel_archive',
  'channel_unarchive',
  'channel_posting_permissions',
  'channel_convert_to_private',
  'channel_convert_to_public',
  'group_topic',
  'group_purpose',
  'group_name',
  'group_archive',
  'group_unarchive',
  'bot_add',
  'bot_remove',
  'pinned_item',
  'unpinned_item'
]

function toRawMessage(raw: unknown): SlackRawMessage | null {
  const message = jsonRecord(raw)
  if (!isSlackTs(message.ts) || NOTICE_SUBTYPES.includes(message.subtype)) {
    return null
  }
  const profile = jsonRecord(message.user_profile)
  const name = profile.display_name || profile.real_name || message.username
  const text = slackMessageText(message)
  const content = slackMessageContent(message)
  return {
    ts: message.ts,
    threadTs: isSlackTs(message.thread_ts) ? message.thread_ts : null,
    userId: jsonString(message.user),
    userName: typeof name === 'string' && name ? name : null,
    isBot: isBotMessage(message),
    viaApp: isViaApp(message),
    bot: botIdentity(message),
    text,
    ...(content === text ? {} : { content })
  }
}

export function rawMessages(value: unknown): SlackRawMessage[] {
  return jsonArray(value)
    .map(toRawMessage)
    .filter((message): message is SlackRawMessage => message !== null)
}

function channelTypeOf(channel: JsonRecord): SlackChannelType {
  return channel.is_mpim === true ? 'mpim' : channel.is_im === true ? 'im' : 'channel'
}

export function toSearchHit(raw: unknown): SlackSearchHit | null {
  const match = jsonRecord(raw)
  const channel = jsonRecord(match.channel)
  const channelId = typeof channel.id === 'string' ? channel.id : null
  if (!channelId || !isSlackTs(match.ts)) {
    return null
  }
  const permalink = typeof match.permalink === 'string' ? match.permalink : null
  // Reply permalinks name their root in ?thread_ts=; a root's permalink names itself.
  const threadTs = (permalink ? parseSlackThreadUrl(permalink)?.threadTs : null) ?? match.ts
  const channelType = channelTypeOf(channel)
  return {
    channelId,
    channelName:
      channelType === 'channel' && typeof channel.name === 'string' ? channel.name : null,
    channelType,
    ts: match.ts,
    threadTs,
    userId: jsonString(match.user),
    userName: jsonString(match.username),
    isBot: isBotMessage(match),
    viaApp: isViaApp(match),
    text: slackMessageText(match),
    permalink
  }
}
