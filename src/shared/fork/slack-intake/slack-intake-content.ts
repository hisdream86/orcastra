import { jsonArray, jsonRecord, jsonString, type JsonRecord } from './slack-intake-json'

/** Everything readable in a message: its text, blocks, attachments and files. Alert bots put their
 *  content in blocks and attachments and leave `text` empty or a one-line fallback. The result is
 *  Slack mrkdwn, for slackPlainText. */

function escaped(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function link(url: unknown, label: unknown): string {
  const href = jsonString(url)?.replace(/[|<>\s]/g, encodeURIComponent)
  const name = jsonString(label)?.trim()
  if (!href) {
    return name ?? ''
  }
  return name && name !== url
    ? `<${href}|${name.replace(/</g, '&lt;').replace(/>/g, '&gt;')}>`
    : `<${href}>`
}

function lines(parts: (string | null | undefined)[], separator = '\n'): string {
  return parts
    .map((part) => part?.trim())
    .filter(Boolean)
    .join(separator)
}

/** A text object, or the plain string some blocks use. */
function textOf(value: unknown): string {
  return jsonString(value) ?? jsonString(jsonRecord(value).text) ?? ''
}

function inlineText(value: unknown): string {
  const node = jsonRecord(value)
  switch (node.type) {
    case 'text':
      return escaped(jsonString(node.text) ?? '')
    case 'link':
      return link(node.url, node.text)
    case 'user':
      return `<@${String(node.user_id)}>`
    case 'usergroup':
      return `<!subteam^${String(node.usergroup_id)}>`
    case 'channel':
      return `<#${String(node.channel_id)}>`
    case 'broadcast':
      return `<!${String(node.range)}>`
    case 'emoji':
      return `:${String(node.name)}:`
    case 'date':
      return escaped(jsonString(node.fallback) ?? '')
    case 'image':
      return link(node.image_url, textOf(node.alt_text))
    default:
      // A button without a link (Acknowledge) is an action, not content.
      return node.type === 'mrkdwn' || node.type === 'plain_text'
        ? textOf(node)
        : node.url
          ? link(node.url, textOf(node.text))
          : ''
  }
}

function richText(value: unknown): string {
  const node = jsonRecord(value)
  const parts = jsonArray(node.elements)
  switch (node.type) {
    case 'rich_text':
      return lines(parts.map(richText))
    case 'rich_text_list':
      return lines(parts.map((item) => `- ${richText(item)}`))
    case 'rich_text_quote':
      return parts.map(inlineText).join('').replace(/^/gm, '&gt; ')
    default:
      return parts.map(inlineText).join('')
  }
}

function tableRow(row: unknown): string {
  return jsonArray(row)
    .map((cell) => (jsonRecord(cell).type === 'rich_text' ? richText(cell) : textOf(cell)))
    .join(' | ')
}

function blockText(value: unknown): string {
  const block = jsonRecord(value)
  if (block.type === 'rich_text') {
    return richText(block)
  }
  return lines([
    block.type === 'video' || block.type === 'image' ? null : textOf(block.text),
    ...jsonArray(block.fields).map(textOf),
    lines(jsonArray(block.elements).map(inlineText), ' '),
    inlineText(block.accessory),
    // Image and video blocks.
    link(block.image_url ?? block.title_url, textOf(block.title) || textOf(block.alt_text)),
    ...jsonArray(block.rows).map(tableRow)
  ])
}

function fieldText(value: unknown): string {
  const field = jsonRecord(value)
  return lines([jsonString(field.title), jsonString(field.value)], ': ')
}

function attachmentText(value: unknown): string {
  const attachment = jsonRecord(value)
  const content = lines([
    jsonString(attachment.pretext),
    jsonString(attachment.author_name),
    link(attachment.title_link, attachment.title),
    jsonString(attachment.text),
    ...jsonArray(attachment.fields).map(fieldText),
    ...jsonArray(attachment.blocks).map(blockText),
    lines(
      jsonArray(attachment.actions).map((action) =>
        jsonRecord(action).url ? link(jsonRecord(action).url, jsonRecord(action).text) : ''
      ),
      ' '
    ),
    attachment.image_url ? link(attachment.image_url, 'image') : null,
    jsonString(attachment.footer)
  ])
  return content || (jsonString(attachment.fallback) ?? '')
}

function fileText(value: unknown): string {
  const file = jsonRecord(value)
  const name = jsonString(file.title) ?? jsonString(file.name)
  return name || file.permalink ? `File: ${link(file.permalink, name)}` : ''
}

/** A line without the marks in which `text` and its rich_text block differ. */
function comparable(line: string): string {
  return line
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/^[\s>\u2022\u25e6\u25aa-]+/, '')
    .replace(/[*_~`\s]/g, '')
}

export function slackMessageContent(message: JsonRecord): string {
  const text = jsonString(message.text)?.trim() ?? ''
  const present = new Set(['', ...text.split('\n').map(comparable)])
  // A person's message repeats its text as a rich_text block; a bot's text is often only a fallback.
  const blocks = jsonArray(message.blocks)
    .map(blockText)
    .filter((block) => !block.split('\n').every((line) => present.has(comparable(line))))
  return lines([
    text,
    ...blocks,
    ...jsonArray(message.attachments).map(attachmentText),
    ...jsonArray(message.files).map(fileText)
  ])
}
