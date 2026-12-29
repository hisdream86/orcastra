import type { CommandSpec } from '../../discovery/command-spec'
import { CLI_GLOBAL_FLAGS as GLOBAL_FLAGS } from '../../../shared/cli/cli-argument-boundary'

const WINDOWS_NOTE =
  '--windows takes "<start>/<end>", several separated by commas, in ISO time with an offset. The start is included, the end is not. It replaces every window of the watch; "" clears them. Setting the same windows again changes nothing: no message is handed off twice and the window keeps its chat. A window is known by its start, so moving only its end keeps the chat too.'

export const FORK_SLACK_INTAKE_WATCH_SPECS: CommandSpec[] = [
  {
    path: ['slack-intake', 'watch', 'list'],
    summary: 'List channel watches: channels, bot, windows, last read and last error',
    usage: 'orca slack-intake watch list [--json]',
    allowedFlags: [...GLOBAL_FLAGS]
  },
  {
    path: ['slack-intake', 'watch', 'set'],
    summary: 'Add or change a watch that hands every new message of some channels to a bot',
    usage:
      'orca slack-intake watch set <name> [--channels <C...,C...>] [--bot <name>] [--windows <start>/<end>,...] [--json]',
    allowedFlags: [...GLOBAL_FLAGS, 'name', 'channels', 'bot', 'windows'],
    positionalArgs: ['name'],
    notes: [
      "During its windows, every new message in the watch's channels goes to its bot, bots' messages and mentions of you included, oldest first, in one chat per window. Your own messages and join, leave and channel-setting notices are left out. Outside its windows it reads no new messages.",
      'A new watch needs --channels and --bot; later, each flag changes only its own part. --channels replaces the channel ids.',
      WINDOWS_NOTE,
      'Slack intake itself must be enabled. When two watches list a channel, the first with a matching window gets its messages.'
    ],
    examples: [
      "orca slack-intake watch set oncall --channels C0000000001,C0000000002 --bot 'Example bot'",
      'orca slack-intake watch set oncall --channels C0000000001 --windows 2027-01-15T09:00:00+09:00/2027-01-15T18:00:00+09:00'
    ]
  },
  {
    path: ['slack-intake', 'watch', 'windows'],
    summary: "Replace a watch's time windows",
    usage: 'orca slack-intake watch windows <name> --windows <start>/<end>,... [--json]',
    allowedFlags: [...GLOBAL_FLAGS, 'name', 'windows'],
    positionalArgs: ['name'],
    notes: [WINDOWS_NOTE, 'The poller stops at the end by itself, so nothing has to turn it off.'],
    examples: [
      'orca slack-intake watch windows oncall --windows 2027-01-15T09:00:00+09:00/2027-01-15T18:00:00+09:00,2027-01-16T09:00:00+09:00/2027-01-16T18:00:00+09:00',
      "orca slack-intake watch windows oncall --windows ''"
    ]
  },
  {
    path: ['slack-intake', 'watch', 'remove'],
    summary: 'Remove a watch',
    usage: 'orca slack-intake watch remove <name> [--json]',
    allowedFlags: [...GLOBAL_FLAGS, 'name'],
    positionalArgs: ['name']
  }
]

export const SLACK_INTAKE_WATCH_FLAG_HELP: Record<string, string> = {
  name: '--name <name>          The watch: letters, digits, "-" or "_"',
  channels: '--channels <C...,C...>  Slack channel ids to watch (replaces the list)',
  bot: '--bot <name>           Orca bot that gets the messages, as `orca bot list` prints it',
  windows: '--windows <start>/<end>,...  ISO times with an offset (replaces the list; "" clears it)'
}
