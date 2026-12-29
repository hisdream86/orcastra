import type { CommandHandler, HandlerContext } from '../../dispatch/dispatch'
import {
  getOptionalStringFlag,
  getOptionalStringFlagAllowingEmpty,
  getRequiredStringFlag
} from '../../arguments/flags'
import { printResult } from '../../output/command-result-output'
import { RuntimeClientError } from '../../runtime/connection/types'
import { FORK_SLACK_INTAKE_RPC } from '../../../shared/fork/slack-intake/slack-intake-ipc-channels'
import type { SlackIntakeWatchWindow } from '../../../shared/fork/slack-intake/slack-intake-watch'
import {
  slackIntakeWatchLines,
  type SlackIntakeWatchStatus
} from '../../../shared/fork/slack-intake/slack-intake-watch-status'
import { callSlackIntake, utc } from './slack-intake-rpc-call'

function printWatches(watches: SlackIntakeWatchStatus[]): string {
  return watches.length > 0 ? slackIntakeWatchLines(watches, utc).join('\n') : 'No watches.'
}

/** Sends the change, if any, and prints `{ watches }`, or `{ watch }` for the one just set. */
async function watchCall(
  context: HandlerContext,
  change?: Record<string, unknown> & { id: string }
): Promise<void> {
  const response = change
    ? await callSlackIntake(context, FORK_SLACK_INTAKE_RPC.configure, { watch: change })
    : await callSlackIntake(context, FORK_SLACK_INTAKE_RPC.status)
  const { watches } = response.result
  if (!watches) {
    // Its runtime ignores fields it does not know, so nothing was set.
    throw new RuntimeClientError(
      'incompatible_runtime',
      'This Orca runtime has no Slack channel watches. It needs a newer Orcastra build.'
    )
  }
  const id = change?.id.trim().toLowerCase()
  const watch = change?.remove ? undefined : watches.find((entry) => entry.id === id)
  if (watch) {
    printResult({ ...response, result: { watch } }, context.json, () => printWatches([watch]))
  } else {
    printResult({ ...response, result: { watches } }, context.json, () => printWatches(watches))
  }
}

function listItems(value: string): string[] {
  return value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
}

/** `<start>/<end>[,<start>/<end>...]`; "" is no windows. The runtime checks the times. */
export function parseSlackIntakeWatchWindows(value: string): SlackIntakeWatchWindow[] {
  return listItems(value).map((item) => {
    const [start, end, ...rest] = item.split('/').map((part) => part.trim())
    if (!start || !end || rest.length > 0) {
      throw new RuntimeClientError(
        'invalid_argument',
        `--windows: "${item}" is not <start>/<end>, such as 2027-01-15T09:00:00+09:00/2027-01-15T18:00:00+09:00.`
      )
    }
    return { start, end }
  })
}

function windowsFlag(context: HandlerContext): SlackIntakeWatchWindow[] | undefined {
  const value = getOptionalStringFlagAllowingEmpty(context.flags, 'windows')
  return value === undefined ? undefined : parseSlackIntakeWatchWindows(value)
}

export const FORK_SLACK_INTAKE_WATCH_HANDLERS: Record<string, CommandHandler> = {
  'slack-intake watch list': (context) => watchCall(context),
  'slack-intake watch set': async (context) => {
    const channels = getOptionalStringFlag(context.flags, 'channels')
    const bot = getOptionalStringFlag(context.flags, 'bot')
    const windows = windowsFlag(context)
    if (channels === undefined && bot === undefined && windows === undefined) {
      throw new RuntimeClientError('invalid_argument', 'Pass --channels, --bot or --windows.')
    }
    await watchCall(context, {
      id: getRequiredStringFlag(context.flags, 'name'),
      ...(channels === undefined ? {} : { channelIds: listItems(channels) }),
      ...(bot === undefined ? {} : { bot }),
      ...(windows === undefined ? {} : { windows })
    })
  },
  'slack-intake watch windows': async (context) => {
    const windows = windowsFlag(context)
    if (windows === undefined) {
      throw new RuntimeClientError('invalid_argument', 'Missing required --windows')
    }
    await watchCall(context, {
      id: getRequiredStringFlag(context.flags, 'name'),
      mustExist: true,
      windows
    })
  },
  'slack-intake watch remove': (context) =>
    watchCall(context, { id: getRequiredStringFlag(context.flags, 'name'), remove: true })
}
