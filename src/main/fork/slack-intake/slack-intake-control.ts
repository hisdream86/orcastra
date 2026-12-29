import { homedir } from 'node:os'
import { slackIntakeArchiveRoot } from '../../../shared/fork/slack-intake/slack-intake-archive'
import {
  readSlackIntakeHolidayCache,
  readSlackIntakeSettings,
  readSlackIntakeState,
  writeSlackIntakeSettings
} from '../../../shared/fork/slack-intake/slack-intake-files'
import { applySlackIntakeSettingsPatch } from '../../../shared/fork/slack-intake/slack-intake-settings'
import {
  slackIntakePollPlanStatus,
  type SlackIntakeControl,
  type SlackIntakeStatus
} from '../../../shared/fork/slack-intake/slack-intake-status'
import {
  applySlackIntakeWatchChange,
  SlackIntakeWatchError
} from '../../../shared/fork/slack-intake/slack-intake-watch'
import { slackIntakeWatchStatuses } from '../../../shared/fork/slack-intake/slack-intake-watch-status'
import { jsonRecord } from '../../../shared/fork/slack-intake/slack-intake-json'
import { InvalidArgumentError } from '../../runtime/rpc/rpc-argument-errors'
import type { SlackIntakeService } from './slack-intake-service'
import {
  clearSlackIntakeToken,
  hasSlackIntakeToken,
  saveSlackIntakeToken,
  slackIntakeTokenSealing
} from './slack-intake-token-store'
import { SlackWebApi, type SlackFetch } from './slack-web-api'

const USER_TOKEN = /^xoxp-[A-Za-z0-9-]{10,}$/

function watchesAfter(...change: Parameters<typeof applySlackIntakeWatchChange>) {
  try {
    return applySlackIntakeWatchChange(...change)
  } catch (error) {
    throw error instanceof SlackIntakeWatchError ? new InvalidArgumentError(error.message) : error
  }
}

/** Settings writes one at a time, so a program setting watch windows and a person changing another
 *  setting never undo each other. */
let settingsWrites: Promise<unknown> = Promise.resolve()

function serialized<T>(write: () => Promise<T>): Promise<T> {
  const next = settingsWrites.then(write, write)
  settingsWrites = next.catch(() => undefined)
  return next
}

/** Settings, token and status operations behind both the desktop bridge and the runtime RPC methods. */
export function createSlackIntakeControl(deps: {
  userDataPath: string
  service: () => SlackIntakeService | null
  fetch?: SlackFetch
}): SlackIntakeControl {
  const { userDataPath } = deps

  const status = async (): Promise<SlackIntakeStatus> => {
    const [settings, state, saved, holidays] = await Promise.all([
      readSlackIntakeSettings(userDataPath),
      readSlackIntakeState(userDataPath),
      hasSlackIntakeToken(userDataPath),
      readSlackIntakeHolidayCache(userDataPath)
    ])
    const {
      handled: _handled,
      skipped: _skipped,
      failures: _failures,
      watchReads: _watchReads,
      watchHealth: _watchHealth,
      channelNames: _channelNames,
      archive: { byThread: _byThread, ...archive },
      ...visible
    } = state
    const service = deps.service()
    const poller = service?.pollerStatus() ?? 'not-started'
    const now = Date.now()
    return {
      settings,
      token: { saved, ...slackIntakeTokenSealing() },
      // Enabled here but idle: the profile's lock is held by another process.
      poller: settings.enabled && poller === 'idle' ? 'elsewhere' : poller,
      plan: slackIntakePollPlanStatus(settings, now, holidays),
      watches: slackIntakeWatchStatuses(settings, state, now),
      state: { ...visible, archive: { ...archive, folder: slackIntakeArchiveRoot(homedir()) } }
    }
  }

  const changed = async (): Promise<SlackIntakeStatus> => {
    deps.service()?.wake()
    return status()
  }

  return {
    status,
    configure: async (patch) => {
      const { watch, ...fields } = jsonRecord(patch)
      await serialized(async () => {
        const current = await readSlackIntakeSettings(userDataPath)
        const next = applySlackIntakeSettingsPatch(current, fields)
        await writeSlackIntakeSettings(userDataPath, {
          ...next,
          watches:
            watch === undefined
              ? next.watches
              : watchesAfter(next.watches, watch, deps.service()?.botNames() ?? null)
        })
      })
      return changed()
    },
    setToken: async (token) => {
      const trimmed = token.trim()
      if (!USER_TOKEN.test(trimmed)) {
        throw new Error('Pass a Slack user token (xoxp-…).')
      }
      // Verify before saving; the token itself is never echoed back or logged.
      const auth = await new SlackWebApi(trimmed, deps.fetch).authTest()
      await saveSlackIntakeToken(userDataPath, trimmed)
      await serialized(async () =>
        writeSlackIntakeSettings(userDataPath, {
          ...(await readSlackIntakeSettings(userDataPath)),
          ownerUserId: auth.userId,
          teamUrl: auth.teamUrl
        })
      )
      return changed()
    },
    clearToken: async () => {
      await clearSlackIntakeToken(userDataPath)
      return changed()
    },
    pollNow: async () => {
      await deps.service()?.pollNow()
      return status()
    }
  }
}
