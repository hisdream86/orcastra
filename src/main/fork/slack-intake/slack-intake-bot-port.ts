import { randomUUID } from 'node:crypto'
import type { OrcaRuntimeService } from '../../runtime/orca-runtime'
import type { RpcDispatcher } from '../../runtime/rpc/dispatcher'
import { ORCHESTRATION_CONTRACT_VERSION } from '../../../shared/orchestration/orchestration-runtime-capabilities'
import { parseOrcaSessionAddress } from '../../../shared/agent-session/identity/orca-session-address'
import { botOfAddress } from '../../../shared/bot-roster'
import {
  SLACK_INTAKE_CHAT_CLOSED,
  SLACK_INTAKE_CHAT_UNREACHABLE,
  type SlackIntakeBotPort
} from '../../../shared/fork/slack-intake/slack-intake-handoff'
import { botOfSession } from '../../bots/bot-session-tabs'
import { botChatMailReach } from '../../runtime/rpc/methods/bots-chat-reach'
import {
  errorCode,
  jsonRecord,
  jsonString
} from '../../../shared/fork/slack-intake/slack-intake-json'

/** A refusal from the runtime, keeping its code (`bot_not_found`, `bot_chat_not_found`, ...). */
export class SlackIntakeHandoffError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message)
  }
}

/** The receiving chat: bot mail is stored to its session address, `orca_session_id:<id>`. */
export function sentChatId(result: unknown): string | null {
  const message = jsonRecord(jsonRecord(result).message)
  return parseOrcaSessionAddress(jsonString(message.to_handle))
}

/** Asked before each send: Orca refuses mail for a closed chat, except that it takes it, unread, into
 *  the mailbox of a Run the chat coordinated. A chat that is not the bot's is left to the send. */
async function assertChatTakesMail(
  runtime: OrcaRuntimeService,
  botName: string,
  chatId: string
): Promise<void> {
  const bot = botOfAddress(runtime.bots.list(), botName)
  if (!bot) {
    return
  }
  const { kind } = await botChatMailReach(runtime, bot, chatId)
  if (kind === 'closed') {
    throw new SlackIntakeHandoffError(SLACK_INTAKE_CHAT_CLOSED, `${botName}: chat ${chatId} closed`)
  }
  if (kind === 'unavailable' && botOfSession(runtime.bots, chatId)?.id === bot.id) {
    throw new SlackIntakeHandoffError(
      SLACK_INTAKE_CHAT_UNREACHABLE,
      `${botName}: chat ${chatId} cannot be reached`
    )
  }
}

/**
 * `orca orchestration send --to bot:<name> [--chat <id>|new] --type handoff`, dispatched in process
 * on this runtime with the CLI's identity (as plugins call runtime methods): no subprocess, no cloud.
 * With no sending agent, the request is the owner's, as from the owner's own shell.
 */
export function createSlackIntakeBotPort(runtime: OrcaRuntimeService): SlackIntakeBotPort {
  let dispatcher: RpcDispatcher | null = null
  return {
    botNames: () => runtime.bots.list().map((bot) => bot.name),
    send: async ({ bot, chatId, subject, body }) => {
      if (chatId) {
        await assertChatTakesMail(runtime, bot, chatId)
      }
      if (!dispatcher) {
        // Loaded on first use: the method registry itself loads this feature's RPC methods.
        const [{ RpcDispatcher: Dispatcher }, { DEFAULT_RPC_DISPATCH_CONFIG }] = await Promise.all([
          import('../../runtime/rpc/dispatcher'),
          import('../../runtime/rpc/methods/eager-rpc-method-registry')
        ])
        dispatcher = new Dispatcher({ runtime, ...DEFAULT_RPC_DISPATCH_CONFIG })
      }
      // The answer's code is generic for some refusals; the handler's own error keeps the specific one.
      let thrown: unknown
      const response = await dispatcher.dispatch(
        {
          id: randomUUID(),
          authToken: 'fork-slack-intake',
          method: 'orchestration.send',
          orchestrationContractVersion: ORCHESTRATION_CONTRACT_VERSION,
          orchestrationRequestId: randomUUID(),
          params: {
            to: `bot:${bot}`,
            chat: chatId ?? 'new',
            type: 'handoff',
            subject,
            body
          }
        },
        {
          caller: { kind: 'local-cli' },
          onHandlerError: (error) => {
            thrown = error
          }
        }
      )
      if (!response.ok) {
        throw new SlackIntakeHandoffError(
          errorCode(thrown) ?? response.error.code,
          `${bot}: ${response.error.message}`.slice(0, 500)
        )
      }
      return { chatId: sentChatId(response.result) }
    }
  }
}
