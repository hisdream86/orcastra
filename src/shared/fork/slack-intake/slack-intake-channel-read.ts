import type { SlackRawMessage, SlackReadApi } from './slack-intake-message'

/** Pages of one channel read per pass; a longer read carries on in the next one. */
export const SLACK_INTAKE_CHANNEL_PAGES_PER_PASS = 5

export type SlackChannelRead = {
  messages: SlackRawMessage[]
  /** Everything from the asked start up to here was read. */
  latestTs: string
  startedAt: number
}

type UnfinishedRead = SlackChannelRead & { oldestTs: string; cursor: string | null }

/** Reads a channel's range whole, page by page. Slack returns the newest page first, so a range cut
 *  short is missing its oldest messages: it is kept, not handed over, and resumed at its cursor after
 *  a rate limit or on the next pass. A restart forgets it and reads the range again. */
export class SlackIntakeChannelReader {
  private readonly unfinished = new Map<string, UnfinishedRead>()

  constructor(
    private readonly channelPage: SlackReadApi['channelPage'],
    private readonly isTransient: (error: unknown) => boolean
  ) {}

  /** Null while more pages wait. */
  async read(
    key: string,
    channelId: string,
    range: { oldestTs: string; latestTs: string },
    nowMs: number
  ): Promise<SlackChannelRead | null> {
    const read = this.unfinished.get(key) ?? {
      ...range,
      cursor: null,
      messages: [],
      startedAt: nowMs
    }
    this.unfinished.set(key, read)
    try {
      for (let page = 0; page < SLACK_INTAKE_CHANNEL_PAGES_PER_PASS; page += 1) {
        const { messages, nextCursor } = await this.channelPage(channelId, {
          oldestTs: read.oldestTs,
          latestTs: read.latestTs,
          cursor: read.cursor
        })
        read.messages.push(...messages)
        read.cursor = nextCursor
        if (!nextCursor) {
          this.unfinished.delete(key)
          return { messages: read.messages, latestTs: read.latestTs, startedAt: read.startedAt }
        }
      }
      return null
    } catch (error) {
      if (!this.isTransient(error)) {
        // The cursor may be what failed; start over.
        this.unfinished.delete(key)
      }
      throw error
    }
  }

  /** Forgets unfinished reads of windows that are gone. */
  keepOnly(keys: ReadonlySet<string>): void {
    for (const key of this.unfinished.keys()) {
      if (!keys.has(key)) {
        this.unfinished.delete(key)
      }
    }
  }
}
