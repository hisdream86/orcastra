import type { SlackIntakeBotUsers } from './slack-intake-bot-users'
import { SlackIntakeChannelReader } from './slack-intake-channel-read'
import {
  mergeSlackIntakeMessages,
  slackMessagePermalink,
  takeRotating,
  type SlackIntakeDetection,
  type SlackIntakeMessage,
  type SlackReadApi
} from './slack-intake-message'
import {
  maxSlackTs,
  minSlackTs,
  type SlackIntakeParticipation,
  type SlackParticipatedThread
} from './slack-intake-participation'
import { SlackIntakeNames } from './slack-intake-names'
import { applySlackRelayBots } from './slack-intake-relay'
import type { SlackIntakeSettings } from './slack-intake-settings'
import {
  compareSlackTs,
  slackTsFromMillis,
  slackTsSeconds,
  type SlackIntakeState
} from './slack-intake-state'
import {
  isSlackTsInWindow,
  slackIntakeDueReads,
  slackWatchedChannels,
  slackWatchOfChannel,
  slackWindowEndTs,
  slackWindowStartTs,
  type SlackIntakeDueRead
} from './slack-intake-watch-windows'

/** Reads watched channels: every new top-level message, bots' included, and people's replies in the
 *  threads there that the owner (or a bot with the owner's account) posted in. */

/** Threads of watched channels have their own list, so they never take a slot of the owner's others. */
export const SLACK_INTAKE_MAX_WATCHED_CHANNEL_THREADS = 45
export const SLACK_INTAKE_WATCHED_CHANNEL_THREAD_READS = 15
const THREAD_PAGES = 5
const OVERLAP_SECONDS = 60

export type SlackIntakeWatchDetectInput = {
  settings: Pick<
    SlackIntakeSettings,
    'ownerUserId' | 'teamUrl' | 'kinds' | 'relayBotIds' | 'watches' | 'maxAgeHours'
  >
  nowMs: number
  /** Nothing older is wanted (the max age). */
  floorTs: string
  sources: Readonly<Record<string, string>>
  reads: SlackIntakeState['watchReads']
  channelNames: Readonly<Record<string, string>>
}

export type SlackIntakeWatchDetection = {
  messages: SlackIntakeMessage[]
  /** Read keys tried -> how far a whole read got; null while it is unfinished or failed. */
  reads: Record<string, { latestTs: string; startedAt: number } | null>
  readErrors: Record<string, string>
  /** Thread sources read -> the ts they were read through. */
  checked: Record<string, string>
  /** Watch id -> what failed. */
  problems: Record<string, string[]>
  channelNames: Record<string, string>
  /** Set when a rate limit cut the pass short; what was read whole is still here. */
  rateLimit: unknown
}

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 200)
}

function overlapBefore(ts: string): string {
  return `${slackTsSeconds(ts) - OVERLAP_SECONDS}.000000`
}

export class SlackIntakeWatchDetector {
  private readonly reader: SlackIntakeChannelReader
  private readonly cursors = { open: 0, closed: 0 }
  private readonly names: SlackIntakeNames

  constructor(
    private readonly api: SlackReadApi,
    private readonly participation: SlackIntakeParticipation,
    private readonly botUsers: SlackIntakeBotUsers,
    private readonly isTransient: (error: unknown) => boolean
  ) {
    this.reader = new SlackIntakeChannelReader(
      (channelId, range) => api.channelPage(channelId, range),
      isTransient
    )
    this.names = new SlackIntakeNames(api, isTransient)
  }

  /** One pass over the open windows, and over ended ones not read to their end yet. */
  async detect(input: SlackIntakeWatchDetectInput): Promise<SlackIntakeWatchDetection> {
    const { settings, nowMs } = input
    const detection: SlackIntakeWatchDetection = {
      messages: [],
      reads: {},
      readErrors: {},
      checked: {},
      problems: {},
      channelNames: {},
      rateLimit: null
    }
    const owner = settings.ownerUserId
    if (!owner) {
      return detection
    }
    const due = slackIntakeDueReads(settings.watches, input.reads, nowMs, settings.maxAgeHours)
    this.reader.keepOnly(new Set(due.map((read) => read.key)))
    try {
      for (const read of due) {
        await this.readChannel(read, owner, input, detection)
      }
      await this.participation.refresh(owner, nowMs, slackWatchedChannels(settings.watches))
      await this.followThreads('open', input, detection)
    } catch (error) {
      if (this.isTransient(error)) {
        detection.rateLimit = error
      } else {
        // Only the participation search is not caught where it is read.
        for (const { watch } of due) {
          addSlackWatchProblem(
            detection.problems,
            watch.id,
            `thread participation: ${errorText(error)}`
          )
        }
      }
    }
    detection.messages = mergeSlackIntakeMessages(detection.messages)
    applySlackRelayBots(detection.messages, settings.relayBotIds)
    if (!detection.rateLimit) {
      const authors: SlackIntakeDetection = {
        messages: detection.messages.filter((message) => message.kind !== 'channel'),
        checked: {},
        problems: [],
        unreadable: {}
      }
      try {
        await this.botUsers.resolveAppAuthors(owner, nowMs, authors)
      } catch (error) {
        if (!this.isTransient(error)) {
          throw error
        }
        detection.rateLimit = error
      }
    }
    if (detection.rateLimit) {
      // Replies whose authors are not checked wait: their threads are read again.
      detection.messages = detection.messages.filter((message) => message.kind === 'channel')
      detection.checked = {}
    }
    await this.names.fill(input, detection, this.participation.threads)
    detection.messages = withoutSlackThreadNoise(detection.messages, owner)
    return detection
  }

  private async readChannel(
    due: SlackIntakeDueRead,
    owner: string,
    input: SlackIntakeWatchDetectInput,
    detection: SlackIntakeWatchDetection
  ): Promise<void> {
    const { key, window, channelId, watch, last } = due
    const { nowMs, settings } = input
    const start = maxSlackTs(input.floorTs, slackWindowStartTs(window))
    const oldestTs = last?.readTs ? maxSlackTs(start, overlapBefore(last.readTs)) : start
    const latestTs = minSlackTs(slackTsFromMillis(nowMs), slackWindowEndTs(window))
    if (compareSlackTs(latestTs, oldestTs) < 0) {
      // The window opened within this second.
      return
    }
    detection.reads[key] = null
    try {
      const read = await this.reader.read(key, channelId, { oldestTs, latestTs }, nowMs)
      if (!read) {
        return
      }
      detection.reads[key] = { latestTs: read.latestTs, startedAt: read.startedAt }
      for (const raw of read.messages) {
        if (!isSlackTsInWindow(raw.ts, window) || compareSlackTs(raw.ts, input.floorTs) < 0) {
          continue
        }
        const text = raw.content ?? raw.text
        const threadTs = raw.threadTs ?? raw.ts
        detection.messages.push({
          ...raw,
          text,
          userName: raw.isBot ? (raw.bot?.postsAs ?? raw.bot?.name ?? raw.userName) : raw.userName,
          mentionsOwner: text.includes(`<@${owner}>`),
          kind: 'channel',
          channelId,
          channelName: null,
          channelType: 'channel',
          threadTs,
          permalink: slackMessagePermalink(settings.teamUrl, channelId, raw.ts, threadTs),
          sources: [key]
        })
      }
    } catch (error) {
      if (this.isTransient(error)) {
        throw error
      }
      detection.readErrors[key] = errorText(error)
      addSlackWatchProblem(detection.problems, watch.id, `${channelId}: ${errorText(error)}`)
    }
  }

  /** `open`: threads of channels with a window open now, read at the watch's rate; `closed`: the
   *  rest, read with the other kinds. Each keeps its place in the rotation. */
  async followThreads(
    which: 'open' | 'closed',
    input: Omit<SlackIntakeWatchDetectInput, 'reads' | 'channelNames'>,
    detection: Pick<SlackIntakeWatchDetection, 'messages' | 'checked' | 'problems'>
  ): Promise<void> {
    const { settings, nowMs } = input
    const watched = slackWatchedChannels(settings.watches)
    const followed = this.participation.threads
      .filter((thread) => watched.has(thread.channelId))
      .slice(0, SLACK_INTAKE_MAX_WATCHED_CHANNEL_THREADS)
      .flatMap((thread) => {
        const on = slackWatchOfChannel(settings.watches, thread.channelId, nowMs)
        return on && on.active === (which === 'open') ? [{ thread, watch: on.watch }] : []
      })
    const [threads, next] = takeRotating(
      followed,
      this.cursors[which],
      SLACK_INTAKE_WATCHED_CHANNEL_THREAD_READS
    )
    this.cursors[which] = next
    const failed = new Set<string>()
    for (const { thread, watch } of threads) {
      if (failed.has(thread.channelId)) {
        continue
      }
      const source = `thread:${thread.channelId}/${thread.threadTs}`
      const cursor = input.sources[source]
      const oldest = maxSlackTs(
        input.floorTs,
        cursor ? overlapBefore(cursor) : firstReadTs(thread, watch.windows, nowMs)
      )
      try {
        const replies = await this.api.replies(
          thread.channelId,
          thread.threadTs,
          oldest,
          THREAD_PAGES
        )
        for (const reply of replies) {
          if (reply.ts === thread.threadTs || compareSlackTs(reply.ts, oldest) < 0) {
            continue
          }
          const mention =
            which === 'closed' &&
            settings.kinds.includes('mention') &&
            reply.text.includes(`<@${String(settings.ownerUserId)}>`)
          detection.messages.push({
            ...reply,
            text: reply.content ?? reply.text,
            // With no window open a mention goes to the default bot, whether search or this read finds it first.
            kind: mention ? 'mention' : 'thread-reply',
            channelId: thread.channelId,
            channelName: thread.channelName,
            channelType: thread.channelType,
            threadTs: thread.threadTs,
            permalink: slackMessagePermalink(
              settings.teamUrl,
              thread.channelId,
              reply.ts,
              thread.threadTs
            ),
            sources: [source]
          })
        }
        detection.checked[source] = slackTsFromMillis(nowMs)
      } catch (error) {
        if (this.isTransient(error)) {
          throw error
        }
        failed.add(thread.channelId)
        addSlackWatchProblem(
          detection.problems,
          watch.id,
          `threads in ${thread.channelId}: ${errorText(error)}`
        )
      }
    }
  }
}

/** A thread not followed before is read from the owner's newest message, as the others are, but no
 *  later than their first one in the current window: a bot may post again before its thread is found. */
function firstReadTs(
  thread: SlackParticipatedThread,
  windows: readonly { start: string; end: string }[],
  nowMs: number
): string {
  const started = windows.findLast((window) => Date.parse(window.start) <= nowMs)
  return started
    ? minSlackTs(thread.ownerTs, maxSlackTs(thread.ownerFirstTs, slackWindowStartTs(started)))
    : thread.ownerTs
}

export function addSlackWatchProblem(
  problems: Record<string, string[]>,
  watchId: string,
  problem: string
): void {
  const known = problems[watchId] ?? []
  problems[watchId] = known.includes(problem) ? known : [...known, problem]
}

/** Drops bots' and the owner's own thread replies unrecorded: they come by the dozen, and a bot's
 *  reply also sent to the channel must not count as passed over before the channel read finds it. */
export function withoutSlackThreadNoise(
  messages: SlackIntakeMessage[],
  owner: string,
  channels?: ReadonlySet<string>
): SlackIntakeMessage[] {
  return messages.filter(
    (message) =>
      message.kind !== 'thread-reply' ||
      (channels !== undefined && !channels.has(message.channelId)) ||
      (message.userId !== owner && (!message.isBot || message.botCheckError !== undefined))
  )
}
