import type { SlackIntakeMessage, SlackReadApi } from './slack-intake-message'
import type { SlackParticipatedThread } from './slack-intake-participation'
import type { SlackIntakeWatch } from './slack-intake-watch'
import { slackWatchedChannels } from './slack-intake-watch-windows'

const NAME_LOOKUPS_PER_PASS = 10
const NAME_TTL_MS = 24 * 3600 * 1000
const NAME_CACHE_LIMIT = 500

/** Channel and author names for watched channels' messages, which Slack's history gives as ids. They
 *  are for the reader only: a few lookups a pass, and one that fails never holds a message. */
export class SlackIntakeNames {
  private readonly cache = new Map<string, { at: number; name: string | null }>()

  constructor(
    private readonly api: Pick<SlackReadApi, 'channelName' | 'userName'>,
    private readonly isTransient: (error: unknown) => boolean
  ) {}

  async fill(
    input: {
      settings: { watches: readonly SlackIntakeWatch[] }
      nowMs: number
      channelNames: Readonly<Record<string, string>>
    },
    detection: {
      messages: SlackIntakeMessage[]
      channelNames: Record<string, string>
      rateLimit: unknown
    },
    threads: readonly SlackParticipatedThread[]
  ): Promise<void> {
    const { nowMs } = input
    let lookups = 0
    const nameOf = async (
      id: string,
      find: (id: string) => Promise<string | null>
    ): Promise<string | null> => {
      const cached = this.cache.get(id)
      if (cached && nowMs - cached.at < NAME_TTL_MS) {
        return cached.name
      }
      if (detection.rateLimit || lookups >= NAME_LOOKUPS_PER_PASS) {
        return null
      }
      lookups += 1
      let name: string | null = null
      try {
        name = await find(id)
      } catch (error) {
        if (this.isTransient(error)) {
          detection.rateLimit = error
          return null
        }
      }
      if (this.cache.size >= NAME_CACHE_LIMIT) {
        this.cache.clear()
      }
      this.cache.set(id, { at: nowMs, name })
      return name
    }
    for (const channelId of slackWatchedChannels(input.settings.watches)) {
      const name =
        input.channelNames[channelId] ??
        threads.find((thread) => thread.channelId === channelId && thread.channelName)
          ?.channelName ??
        (await nameOf(channelId, (id) => this.api.channelName(id)))
      if (name) {
        detection.channelNames[channelId] = name
      }
    }
    for (const message of detection.messages) {
      message.channelName ??= detection.channelNames[message.channelId] ?? null
      if (!message.userName && message.userId) {
        message.userName = await nameOf(message.userId, (id) => this.api.userName(id))
      }
    }
  }
}
