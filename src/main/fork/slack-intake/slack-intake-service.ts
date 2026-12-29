import {
  handOffSlackMessage,
  SLACK_INTAKE_DM_HISTORY_MESSAGES,
  type SlackIntakeBotPort
} from '../../../shared/fork/slack-intake/slack-intake-handoff'
import type { SlackMessage } from '../../../shared/fork/slack-intake/slack-intake-format'
import {
  isSlackDirectConversation,
  isSlackUnreadableChannelError
} from '../../../shared/fork/slack-intake/slack-intake-message'
import { SlackIntakeDetector } from '../../../shared/fork/slack-intake/slack-intake-detect'
import {
  readSlackIntakeSettings,
  readSlackIntakeState,
  writeSlackIntakeState
} from '../../../shared/fork/slack-intake/slack-intake-files'
import { runSlackIntakeTick } from '../../../shared/fork/slack-intake/slack-intake-poller'
import type { SlackIntakeHandOff } from '../../../shared/fork/slack-intake/slack-intake-handoff-queue'
import type { SlackIntakeSettings } from '../../../shared/fork/slack-intake/slack-intake-settings'
import { failedWatchHealth } from '../../../shared/fork/slack-intake/slack-intake-watch-health'
import { runSlackIntakeWatchTick } from '../../../shared/fork/slack-intake/slack-intake-watch-poller'
import {
  isOpenSlackWatchChat,
  slackIntakeWatchWake
} from '../../../shared/fork/slack-intake/slack-intake-watch-windows'
import { SlackIntakeLock } from './slack-intake-lock'
import {
  isSlackIntakeArchiveSweepDue,
  runSlackIntakeArchiveSweep,
  type SlackIntakeChatArchivePort
} from '../../../shared/fork/slack-intake/slack-intake-archive'
import type { SlackIntakePollerStatus } from '../../../shared/fork/slack-intake/slack-intake-status'
import type { SlackIntakeState } from '../../../shared/fork/slack-intake/slack-intake-state'
import { slackIntakeWake } from '../../../shared/fork/slack-intake/slack-intake-schedule'
import { slackIntakePlanWithHolidays } from './slack-intake-holiday-calendar'
import { readSlackIntakeToken } from './slack-intake-token-store'
import { SlackApiError, SlackRateLimitedError, SlackWebApi, type SlackFetch } from './slack-web-api'

/** While disabled or locked out, how often to look again at settings and the lock. */
const IDLE_RECHECK_MS = 60_000

export type SlackIntakeServiceDeps = {
  userDataPath: string
  port: SlackIntakeBotPort
  /** Archives and deletes the chats intake made once they go quiet; absent, they stay. */
  archive?: { port: SlackIntakeChatArchivePort; root: string }
  fetch?: SlackFetch
  /** Fetches the public holiday calendar; tests pass a fake. */
  holidayFetch?: SlackFetch
  now?: () => number
}

const isTransient = (error: unknown): boolean => error instanceof SlackRateLimitedError

function message(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 500)
}

/** One poller per profile: the process holding `fork-slack-intake.lock` polls; others stay idle. */
export class SlackIntakeService {
  private timer: ReturnType<typeof setTimeout> | null = null
  private ticking: Promise<void> | null = null
  /** Settings changed during a tick, which read the old ones: look again right after it. */
  private wakeAgain = false
  private readonly lock: SlackIntakeLock
  private enabled = false
  private stopped = false
  private forceNext = false
  /** Rotation cursors and caches live as long as the token they read with. */
  private detector: { token: string; detector: SlackIntakeDetector } | null = null

  constructor(private readonly deps: SlackIntakeServiceDeps) {
    this.lock = new SlackIntakeLock(deps.userDataPath)
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now()
  }

  start(): void {
    this.stopped = false
    this.schedule(0)
  }

  stop(): void {
    this.stopped = true
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    void this.lock.release()
  }

  /** Keeps a headless host from idling out while it is the active poller. */
  keepsHostBusy(): boolean {
    return this.enabled && this.lock.held && !this.stopped
  }

  pollerStatus(): SlackIntakePollerStatus {
    if (this.stopped) {
      return 'not-started'
    }
    return this.enabled && this.lock.held ? 'running' : 'idle'
  }

  /** Re-read settings soon, e.g. after Settings or the CLI changed them. */
  wake(): void {
    if (this.ticking) {
      this.wakeAgain = true
    } else {
      this.schedule(0)
    }
  }

  /** The bots on this runtime, by name. */
  botNames(): string[] | null {
    return this.deps.port.botNames?.() ?? null
  }

  /** Polls now, ignoring the interval and schedule (not a rate-limit backoff); resolves when the tick ends. */
  async pollNow(): Promise<void> {
    this.forceNext = true
    await this.ticking
    await this.tick()
  }

  private schedule(delayMs: number): void {
    if (this.stopped) {
      return
    }
    if (this.timer) {
      clearTimeout(this.timer)
    }
    this.timer = setTimeout(
      () => {
        this.timer = null
        void this.tick()
      },
      Math.max(0, delayMs)
    )
    // Never hold a quitting process open for the poller alone.
    this.timer.unref?.()
  }

  private tick(): Promise<void> {
    if (!this.ticking) {
      this.ticking = this.runTick().finally(() => {
        this.ticking = null
        if (this.wakeAgain) {
          this.schedule(0)
        }
      })
    }
    return this.ticking
  }

  private async runTick(): Promise<void> {
    const { userDataPath } = this.deps
    let nextAt = this.now() + IDLE_RECHECK_MS
    let state: SlackIntakeState | null = null
    let settings: SlackIntakeSettings | null = null
    let reading: 'watches' | 'rest' = 'rest'
    this.wakeAgain = false
    try {
      settings = await readSlackIntakeSettings(userDataPath)
      this.enabled = settings.enabled
      if (!settings.enabled) {
        await this.lock.release()
        return
      }
      if (!(await this.lock.acquire())) {
        return
      }
      state = await readSlackIntakeState(userDataPath)
      const force = this.forceNext
      this.forceNext = false
      const plan = await slackIntakePlanWithHolidays({
        settings,
        userDataPath,
        nowMs: this.now(),
        fetch: this.deps.holidayFetch
      })
      const now = this.now()
      const wake = slackIntakeWake({
        plan,
        lastPollAt: state.lastPollAt,
        backoffUntil: state.backoffUntil,
        nowMs: now,
        force
      })
      const watchWake = slackIntakeWatchWake({
        watches: settings.watches,
        reads: state.watchReads,
        maxAgeHours: settings.maxAgeHours,
        intervalSeconds: settings.pollIntervalSeconds,
        lastWatchPollAt: state.lastWatchPollAt,
        backoffUntil: state.backoffUntil,
        nowMs: now,
        force
      })
      nextAt = Math.min(wake.nextAt, watchWake.nextAt)
      if (!wake.poll && !watchWake.poll) {
        return
      }
      const token = await readSlackIntakeToken(userDataPath).catch(() => null)
      if (!token || !settings.ownerUserId) {
        state = {
          ...state,
          lastPollAt: wake.poll ? now : state.lastPollAt,
          lastWatchPollAt: watchWake.poll ? now : state.lastWatchPollAt,
          lastError: 'No Slack token saved. Set one with `orca slack-intake token set`.',
          nextPollAt: nextAt
        }
        await writeSlackIntakeState(userDataPath, state)
        return
      }
      const api = new SlackWebApi(token, this.deps.fetch)
      if (this.detector?.token !== token) {
        this.detector = {
          token,
          detector: new SlackIntakeDetector(api, {
            isTransient,
            isUnreadable: (error) =>
              error instanceof SlackApiError && isSlackUnreadableChannelError(error.code)
          })
        }
      }
      const { detector } = this.detector
      const save = async (saved: SlackIntakeState): Promise<void> => {
        state = saved
        await writeSlackIntakeState(userDataPath, saved)
      }
      const queue = {
        settings,
        nowMs: now,
        handOff: this.handOff(api, settings.handoffBot),
        save,
        isTransient
      }
      let done = state
      if (watchWake.poll) {
        reading = 'watches'
        const watched = await runSlackIntakeWatchTick({
          ...queue,
          state: done,
          detect: (input) => detector.detectWatches(input)
        })
        done = watched.state
      }
      if (wake.poll) {
        reading = 'rest'
        const polled = await runSlackIntakeTick({
          ...queue,
          state: done,
          detect: (input) => detector.detect(input)
        })
        done = polled.state
      }
      const archive = this.deps.archive
      if (archive && isSlackIntakeArchiveSweepDue(done, now)) {
        const { watches, teamUrl } = settings
        done = await runSlackIntakeArchiveSweep({
          state: done,
          nowMs: now,
          teamUrl,
          root: archive.root,
          port: archive.port,
          isOpen: (key) => isOpenSlackWatchChat(key, watches, now),
          save
        })
      }
      await save({ ...done, nextPollAt: nextAt, backoffUntil: null })
    } catch (error) {
      const now = this.now()
      const limited = error instanceof SlackRateLimitedError
      // A failed watch pass skipped the rest, which is then still due: look again soon.
      nextAt = limited
        ? now + error.retryAfterSeconds * 1000
        : reading === 'watches'
          ? now + IDLE_RECHECK_MS
          : nextAt
      const current = state ?? (await readSlackIntakeState(userDataPath))
      await writeSlackIntakeState(userDataPath, {
        ...current,
        ...(reading === 'watches'
          ? {
              lastWatchPollAt: now,
              watchHealth: failedWatchHealth(current, settings?.watches ?? [], now, message(error))
            }
          : { lastPollAt: now, lastError: message(error) }),
        nextPollAt: nextAt,
        backoffUntil: limited ? nextAt : current.backoffUntil
      }).catch(() => undefined)
    } finally {
      this.schedule(nextAt - this.now())
    }
  }

  private handOff(api: SlackWebApi, defaultBot: string): SlackIntakeHandOff {
    // Context is best effort, except that a rate limit ends the tick.
    const read = (request: Promise<SlackMessage[]>): Promise<SlackMessage[]> =>
      request.catch((error) => {
        if (isTransient(error)) {
          throw error
        }
        return []
      })
    return async (message, chatId, archivePath, route) => {
      const direct = isSlackDirectConversation(message)
      const inThread = message.threadTs !== message.ts
      const [thread, recent] = await Promise.all([
        // A watched channel's new message is its own whole context.
        inThread || (!direct && !route)
          ? read(api.threadMessages(message.channelId, message.threadTs, route !== null))
          : Promise.resolve([]),
        direct && !route
          ? read(api.recentHistory(message.channelId, message.ts, SLACK_INTAKE_DM_HISTORY_MESSAGES))
          : Promise.resolve([])
      ])
      return handOffSlackMessage({
        message,
        context: { thread, recent },
        bot: route?.watch.bot ?? defaultBot,
        chatId,
        archivePath,
        route,
        port: this.deps.port
      })
    }
  }
}
