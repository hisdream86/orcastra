import type { SlackChannelType, SlackReadApi, SlackSearchHit } from './slack-intake-message'
import { compareSlackTs, slackTsSeconds } from './slack-intake-state'

export const SLACK_INTAKE_PARTICIPATION_SEARCH_PAGES = 2
/** With watched channels, the search reads on past the owner's posts in them, up to this many pages,
 *  until it has as many other posts as it would without. */
export const SLACK_INTAKE_WATCHED_PARTICIPATION_SEARCH_PAGES = 10
export const SLACK_INTAKE_PARTICIPATION_LOOKBACK_SECONDS = 7 * 24 * 3600
/** The participation search is re-run at most this often; new threads still start from the owner's reply. */
export const SLACK_INTAKE_PARTICIPATION_REFRESH_MS = 5 * 60_000

const SEARCH_PAGE_HITS = 100

export type SlackParticipatedThread = {
  channelId: string
  channelName: string | null
  channelType: SlackChannelType
  threadTs: string
  /** The owner's first known and newest messages in it. */
  ownerFirstTs: string
  ownerTs: string
}

export function maxSlackTs(left: string, right: string): string {
  return compareSlackTs(left, right) >= 0 ? left : right
}

export function minSlackTs(left: string, right: string): string {
  return compareSlackTs(left, right) <= 0 ? left : right
}

function newestFirst<T>(entries: [T, string][]): T[] {
  return entries.sort((left, right) => compareSlackTs(right[1], left[1])).map(([value]) => value)
}

/** The threads and DMs the owner posted in lately, from one cached search. */
export class SlackIntakeParticipation {
  private at: number | null = null
  /** Newest owner message first. */
  threads: SlackParticipatedThread[] = []
  hotDms: string[] = []

  constructor(private readonly search: SlackReadApi['search']) {}

  async refresh(owner: string, nowMs: number, watched: ReadonlySet<string>): Promise<void> {
    if (this.at !== null && nowMs - this.at < SLACK_INTAKE_PARTICIPATION_REFRESH_MS) {
      return
    }
    const oldest = Math.floor(nowMs / 1000) - SLACK_INTAKE_PARTICIPATION_LOOKBACK_SECONDS
    const query = `from:<@${owner}>`
    const wanted = SLACK_INTAKE_PARTICIPATION_SEARCH_PAGES * SEARCH_PAGE_HITS
    const hits = await (watched.size === 0
      ? this.search(query, oldest, SLACK_INTAKE_PARTICIPATION_SEARCH_PAGES)
      : this.search(
          query,
          oldest,
          SLACK_INTAKE_WATCHED_PARTICIPATION_SEARCH_PAGES,
          (found) => found.filter((hit) => !watched.has(hit.channelId)).length >= wanted
        ))
    this.read(
      hits.filter((hit) => hit.userId === owner && slackTsSeconds(hit.ts) >= oldest),
      nowMs
    )
  }

  private read(hits: readonly SlackSearchHit[], nowMs: number): void {
    const threads = new Map<string, SlackParticipatedThread>()
    const hotDms = new Map<string, string>()
    for (const hit of hits) {
      if (hit.channelType !== 'channel') {
        hotDms.set(hit.channelId, maxSlackTs(hotDms.get(hit.channelId) ?? hit.ts, hit.ts))
      }
      const key = `${hit.channelId}/${hit.threadTs}`
      const seen = threads.get(key)
      threads.set(key, {
        channelId: hit.channelId,
        channelName: hit.channelName ?? seen?.channelName ?? null,
        channelType: hit.channelType,
        threadTs: hit.threadTs,
        ownerFirstTs: seen ? minSlackTs(seen.ownerFirstTs, hit.ts) : hit.ts,
        ownerTs: seen ? maxSlackTs(seen.ownerTs, hit.ts) : hit.ts
      })
    }
    this.at = nowMs
    this.threads = newestFirst([...threads.values()].map((thread) => [thread, thread.ownerTs]))
    this.hotDms = newestFirst([...hotDms.entries()])
  }
}
