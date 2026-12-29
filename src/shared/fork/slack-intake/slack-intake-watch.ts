import { jsonArray, jsonRecord } from './slack-intake-json'

/** Channel watches: in absolute time windows, every new message of some channels goes to one bot.
 *  Another program sets the windows; the poller itself enforces their end. */

export type SlackIntakeWatchWindow = {
  /** ISO times in UTC; start inclusive, end exclusive. */
  start: string
  end: string
}

export type SlackIntakeWatch = {
  id: string
  channelIds: string[]
  bot: string
  /** By start; windows may overlap, but no two start together. */
  windows: SlackIntakeWatchWindow[]
}

/** Adds, updates or removes one watch; `windows` replaces the whole list. */
export type SlackIntakeWatchChange = {
  id: string
  remove?: boolean
  /** Refuse to add: the caller means an existing watch. */
  mustExist?: boolean
  channelIds?: string[]
  bot?: string
  windows?: SlackIntakeWatchWindow[]
}

export const SLACK_INTAKE_MAX_WATCHES = 20
export const SLACK_INTAKE_MAX_WATCH_CHANNELS = 20
export const SLACK_INTAKE_MAX_WATCH_WINDOWS = 200

/** A change the caller must fix; its message is shown as is. */
export class SlackIntakeWatchError extends Error {}

// Part of chat and read keys, which use "@", "/" and ":" as separators.
const WATCH_ID = /^[a-z0-9][a-z0-9_-]{0,39}$/
const CHANNEL_ID = /^[CG][A-Z0-9]{6,}$/
const ISO_INSTANT =
  /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:0\d|1[0-4]):[0-5]\d)$/

/** A bot is named as `orca bot list` prints it; control characters never reach an address. */
export function normalizeSlackIntakeBotName(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null
  }
  const name = value.trim().replace(/^bot:/i, '').trim()
  const control = [...name].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
  return name && name.length <= 80 && !control ? name : null
}

export function normalizeSlackIntakeWatchId(value: unknown): string | null {
  const id = typeof value === 'string' ? value.trim().toLowerCase() : ''
  return WATCH_ID.test(id) ? id : null
}

export function normalizeSlackChannelId(value: unknown): string | null {
  const id = typeof value === 'string' ? value.trim().toUpperCase() : ''
  return CHANNEL_ID.test(id) ? id : null
}

/** An ISO time with an offset -> ms; null for a time without one, or a day that does not exist. */
export function parseSlackIntakeInstant(value: unknown): number | null {
  const text = typeof value === 'string' ? value.trim() : ''
  const date = ISO_INSTANT.exec(text)?.[1]
  const midnight = date ? Date.parse(`${date}T00:00:00Z`) : Number.NaN
  // Date.parse rolls Feb 30 over to March.
  if (!Number.isFinite(midnight) || new Date(midnight).toISOString().slice(0, 10) !== date) {
    return null
  }
  const ms = Date.parse(text)
  return Number.isFinite(ms) ? ms : null
}

function parseWindow(value: unknown): SlackIntakeWatchWindow {
  const { start, end } = jsonRecord(value)
  const from = parseSlackIntakeInstant(start)
  const to = parseSlackIntakeInstant(end)
  if (from === null || to === null) {
    throw new SlackIntakeWatchError(
      `"${String(from === null ? start : end)}" is not an ISO time with an offset, such as 2027-01-15T09:00:00+09:00.`
    )
  }
  if (to <= from) {
    throw new SlackIntakeWatchError(
      `Window ${String(start)}/${String(end)} must end after it starts.`
    )
  }
  return { start: new Date(from).toISOString(), end: new Date(to).toISOString() }
}

/** By start. A window is known by its start, so of two that start together the longer one stays. */
function orderedWindows(windows: SlackIntakeWatchWindow[]): SlackIntakeWatchWindow[] {
  const byStart = new Map<string, SlackIntakeWatchWindow>()
  for (const window of windows) {
    const seen = byStart.get(window.start)
    if (!seen || Date.parse(window.end) > Date.parse(seen.end)) {
      byStart.set(window.start, window)
    }
  }
  return [...byStart.values()].sort(
    (left, right) => Date.parse(left.start) - Date.parse(right.start)
  )
}

function storedWatch(value: unknown): SlackIntakeWatch | null {
  const raw = jsonRecord(value)
  const id = normalizeSlackIntakeWatchId(raw.id)
  const bot = normalizeSlackIntakeBotName(raw.bot)
  const channelIds = [
    ...new Set(
      jsonArray(raw.channelIds)
        .map(normalizeSlackChannelId)
        .filter((channel): channel is string => channel !== null)
    )
  ]
  if (!id || !bot || channelIds.length === 0) {
    return null
  }
  const windows = jsonArray(raw.windows).flatMap((window) => {
    try {
      return [parseWindow(window)]
    } catch {
      return []
    }
  })
  return { id, channelIds, bot, windows: orderedWindows(windows) }
}

/** Stored watches; damaged ones and damaged windows are dropped, a settings file without any gives none. */
export function normalizeSlackIntakeWatches(value: unknown): SlackIntakeWatch[] {
  const byId = new Map<string, SlackIntakeWatch>()
  for (const raw of jsonArray(value)) {
    const watch = storedWatch(raw)
    if (watch && !byId.has(watch.id)) {
      byId.set(watch.id, watch)
    }
  }
  return [...byId.values()].slice(0, SLACK_INTAKE_MAX_WATCHES)
}

function parseChannels(value: unknown): string[] {
  const channels = jsonArray(value).map((raw) => {
    const id = normalizeSlackChannelId(raw)
    if (!id) {
      throw new SlackIntakeWatchError(
        `${String(raw)} is not a Slack channel id (C or G followed by letters and digits, such as C0000000001).`
      )
    }
    return id
  })
  if (channels.length === 0) {
    throw new SlackIntakeWatchError('A watch needs at least one channel id.')
  }
  if (channels.length > SLACK_INTAKE_MAX_WATCH_CHANNELS) {
    throw new SlackIntakeWatchError(
      `A watch takes at most ${SLACK_INTAKE_MAX_WATCH_CHANNELS} channels.`
    )
  }
  return [...new Set(channels)]
}

function parseBot(value: unknown, knownBots: readonly string[] | null): string {
  const name = normalizeSlackIntakeBotName(value)
  if (!name) {
    throw new SlackIntakeWatchError('Name the bot as `orca bot list` prints it.')
  }
  if (!knownBots) {
    return name
  }
  const known = knownBots.find((bot) => bot.toLowerCase() === name.toLowerCase())
  if (!known) {
    throw new SlackIntakeWatchError(
      `No bot named "${name}" on this runtime. Bots here: ${knownBots.join(', ') || 'none'}.`
    )
  }
  return known
}

function parseWindows(value: unknown): SlackIntakeWatchWindow[] {
  const windows = orderedWindows(jsonArray(value).map(parseWindow))
  if (windows.length > SLACK_INTAKE_MAX_WATCH_WINDOWS) {
    throw new SlackIntakeWatchError(
      `A watch takes at most ${SLACK_INTAKE_MAX_WATCH_WINDOWS} windows.`
    )
  }
  return windows
}

/** Unlike the other settings, a bad value is refused: a watch that silently lost a channel or a
 *  window would miss alerts. `knownBots` null when this process cannot list them. */
export function applySlackIntakeWatchChange(
  watches: readonly SlackIntakeWatch[],
  change: unknown,
  knownBots: readonly string[] | null
): SlackIntakeWatch[] {
  const raw = jsonRecord(change)
  const id = normalizeSlackIntakeWatchId(raw.id)
  if (!id) {
    throw new SlackIntakeWatchError(
      'Name the watch with 1 to 40 letters, digits, "-" or "_", such as oncall.'
    )
  }
  const current = watches.find((watch) => watch.id === id)
  if (!current && (raw.remove === true || raw.mustExist === true)) {
    const names = watches.map((watch) => watch.id).join(', ')
    throw new SlackIntakeWatchError(`No watch named "${id}". Watches: ${names || 'none'}.`)
  }
  if (raw.remove === true) {
    return watches.filter((watch) => watch.id !== id)
  }
  if (!current && (raw.channelIds === undefined || raw.bot === undefined)) {
    throw new SlackIntakeWatchError(`"${id}" is a new watch, so give it channels and a bot.`)
  }
  if (!current && watches.length >= SLACK_INTAKE_MAX_WATCHES) {
    throw new SlackIntakeWatchError(`At most ${SLACK_INTAKE_MAX_WATCHES} watches.`)
  }
  const next: SlackIntakeWatch = {
    id,
    channelIds:
      raw.channelIds === undefined ? (current?.channelIds ?? []) : parseChannels(raw.channelIds),
    bot: raw.bot === undefined ? (current?.bot ?? '') : parseBot(raw.bot, knownBots),
    windows: raw.windows === undefined ? (current?.windows ?? []) : parseWindows(raw.windows)
  }
  return current ? watches.map((watch) => (watch.id === id ? next : watch)) : [...watches, next]
}
