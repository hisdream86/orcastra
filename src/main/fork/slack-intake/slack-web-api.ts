import type {
  SlackDirectConversation,
  SlackRawMessage,
  SlackReadApi,
  SlackSearchHit
} from '../../../shared/fork/slack-intake/slack-intake-message'
import type { SlackMessage } from '../../../shared/fork/slack-intake/slack-intake-format'
import { rawMessages, toSearchHit } from './slack-web-messages'
import { slackTsSeconds } from '../../../shared/fork/slack-intake/slack-intake-state'
import {
  jsonArray,
  jsonRecord,
  jsonString,
  type JsonRecord
} from '../../../shared/fork/slack-intake/slack-intake-json'

/** Read-only Slack Web API calls. Never posts or reacts; the token never appears in errors or logs. */

export class SlackRateLimitedError extends Error {
  constructor(readonly retryAfterSeconds: number) {
    super(`Slack rate limit; retrying in ${retryAfterSeconds}s`)
  }
}

export class SlackApiError extends Error {
  constructor(
    readonly method: string,
    readonly code: string
  ) {
    super(`Slack ${method} failed: ${code}`)
  }
}

export type SlackFetch = (url: string, init: RequestInit) => Promise<Response>

const SLACK_API = 'https://slack.com/api/'
const REQUEST_TIMEOUT_MS = 20_000

export type SlackAuth = { userId: string; teamUrl: string | null }

export class SlackWebApi implements SlackReadApi {
  constructor(
    private readonly token: string,
    private readonly fetchImpl: SlackFetch = (url, init) => fetch(url, init)
  ) {}

  private async call(method: string, params: Record<string, string>): Promise<JsonRecord> {
    let response: Response
    try {
      response = await this.fetchImpl(`${SLACK_API}${method}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.token}`,
          'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8'
        },
        body: new URLSearchParams(params).toString(),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      })
    } catch (error) {
      // Network errors carry no request headers; keep only the message.
      throw new SlackApiError(method, error instanceof Error ? error.name : 'network_error')
    }
    if (response.status === 429) {
      const seconds = Number(response.headers.get('retry-after'))
      throw new SlackRateLimitedError(
        Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds) : 60
      )
    }
    if (!response.ok) {
      throw new SlackApiError(method, `http_${response.status}`)
    }
    const body = jsonRecord(await response.json().catch(() => null))
    if (body.ok !== true) {
      const code = jsonString(body.error) ?? 'invalid_response'
      if (code === 'ratelimited') {
        throw new SlackRateLimitedError(60)
      }
      throw new SlackApiError(method, code)
    }
    return body
  }

  async authTest(): Promise<SlackAuth> {
    const body = await this.call('auth.test', {})
    const userId = typeof body.user_id === 'string' ? body.user_id : ''
    if (!userId) {
      throw new SlackApiError('auth.test', 'no_user_id')
    }
    return { userId, teamUrl: typeof body.url === 'string' ? body.url : null }
  }

  /** Newest first, page by page, until a page reaches past `oldestSeconds` or the hits are `enough`
   *  (at most `maxPages`). */
  async search(
    query: string,
    oldestSeconds: number,
    maxPages: number,
    enough?: (hits: readonly SlackSearchHit[]) => boolean
  ): Promise<SlackSearchHit[]> {
    const hits: SlackSearchHit[] = []
    for (let page = 1; page <= maxPages; page += 1) {
      const body = await this.call('search.messages', {
        query,
        sort: 'timestamp',
        sort_dir: 'desc',
        count: '100',
        page: String(page)
      })
      const messages = jsonRecord(body.messages)
      const matches = jsonArray(messages.matches)
        .map(toSearchHit)
        .filter((hit): hit is SlackSearchHit => hit !== null)
      hits.push(...matches)
      const reachedOldest = matches.some((hit) => slackTsSeconds(hit.ts) < oldestSeconds)
      if (
        reachedOldest ||
        enough?.(hits) ||
        matches.length === 0 ||
        page >= (Number(jsonRecord(messages.paging).pages) || 1)
      ) {
        break
      }
    }
    return hits
  }

  async replies(
    channelId: string,
    threadTs: string,
    oldestTs: string,
    maxPages = 1
  ): Promise<SlackRawMessage[]> {
    const messages: SlackRawMessage[] = []
    let cursor: string | null = null
    for (let page = 0; page < maxPages; page += 1) {
      const body = await this.call('conversations.replies', {
        channel: channelId,
        ts: threadTs,
        oldest: oldestTs,
        inclusive: 'true',
        limit: '200',
        ...(cursor ? { cursor } : {})
      })
      messages.push(...rawMessages(body.messages))
      cursor = nextCursor(body)
      if (!cursor) {
        break
      }
    }
    return messages
  }

  async channelPage(
    channelId: string,
    range: { oldestTs: string; latestTs: string; cursor: string | null }
  ): Promise<{ messages: SlackRawMessage[]; nextCursor: string | null }> {
    const body = await this.call('conversations.history', {
      channel: channelId,
      oldest: range.oldestTs,
      latest: range.latestTs,
      inclusive: 'true',
      limit: '200',
      ...(range.cursor ? { cursor: range.cursor } : {})
    })
    return { messages: rawMessages(body.messages), nextCursor: nextCursor(body) }
  }

  /** The owner's DMs and group DMs, up to 1000. */
  async directConversations(maxPages = 5): Promise<SlackDirectConversation[]> {
    const conversations: SlackDirectConversation[] = []
    let cursor = ''
    for (let page = 0; page < maxPages; page += 1) {
      const body = await this.call('users.conversations', {
        types: 'im,mpim',
        exclude_archived: 'true',
        limit: '200',
        ...(cursor ? { cursor } : {})
      })
      for (const raw of jsonArray(body.channels)) {
        const channel = jsonRecord(raw)
        if (typeof channel.id === 'string' && channel.is_user_deleted !== true) {
          conversations.push({ id: channel.id, type: channel.is_mpim === true ? 'mpim' : 'im' })
        }
      }
      cursor = nextCursor(body) ?? ''
      if (!cursor) {
        break
      }
    }
    return conversations
  }

  async history(channelId: string, oldestTs: string): Promise<SlackRawMessage[]> {
    const body = await this.call('conversations.history', {
      channel: channelId,
      oldest: oldestTs,
      inclusive: 'true',
      limit: '100'
    })
    return rawMessages(body.messages)
  }

  /** The conversation's last `limit` top-level messages up to `latestTs`, oldest first. */
  async recentHistory(channelId: string, latestTs: string, limit: number): Promise<SlackMessage[]> {
    const body = await this.call('conversations.history', {
      channel: channelId,
      latest: latestTs,
      inclusive: 'true',
      limit: String(limit)
    })
    return rawMessages(body.messages)
      .toReversed()
      .map(({ ts, userId, userName, text }) => ({ ts, userId, userName, text }))
  }

  async isBotUser(userId: string): Promise<boolean> {
    const body = await this.call('users.info', { user: userId })
    return jsonRecord(body.user).is_bot === true
  }

  async userName(userId: string): Promise<string | null> {
    const user = jsonRecord((await this.call('users.info', { user: userId })).user)
    const profile = jsonRecord(user.profile)
    return (
      jsonString(profile.display_name) ?? jsonString(profile.real_name) ?? jsonString(user.name)
    )
  }

  async channelName(channelId: string): Promise<string | null> {
    const body = await this.call('conversations.info', { channel: channelId })
    return jsonString(jsonRecord(body.channel).name)
  }

  /** The whole thread, root first, for the hand-off; `whole` adds attachments, blocks and files. */
  async threadMessages(
    channelId: string,
    threadTs: string,
    whole = false
  ): Promise<SlackMessage[]> {
    const body = await this.call('conversations.replies', {
      channel: channelId,
      ts: threadTs,
      limit: '200'
    })
    return rawMessages(body.messages).map((message) => ({
      ts: message.ts,
      userId: message.userId,
      userName: message.userName ?? (whole ? (message.bot?.name ?? null) : null),
      text: whole ? (message.content ?? message.text) : message.text
    }))
  }
}

function nextCursor(body: JsonRecord): string | null {
  return jsonString(jsonRecord(body.response_metadata).next_cursor)
}
