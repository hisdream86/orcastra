import type { HandlerContext } from '../../dispatch/dispatch'
import { RuntimeClientError } from '../../runtime/connection/types'
import type { SlackIntakeStatus } from '../../../shared/fork/slack-intake/slack-intake-status'

/** `orca slack-intake ...` talks to the runtime's fork RPC methods, so it works for a paired server too. */
export async function callSlackIntake(context: HandlerContext, method: string, params?: unknown) {
  try {
    return params === undefined
      ? await context.client.call<SlackIntakeStatus>(method)
      : await context.client.call<SlackIntakeStatus>(method, params)
  } catch (error) {
    if (error instanceof RuntimeClientError && error.code === 'method_not_found') {
      throw new RuntimeClientError(
        'incompatible_runtime',
        'This Orca runtime has no Slack intake. It needs an Orcastra build.'
      )
    }
    throw error
  }
}

export function time(ms: number | null): string {
  return ms === null ? 'never' : new Date(ms).toISOString().replace('T', ' ').slice(0, 19)
}

export function utc(ms: number): string {
  return `${time(ms).slice(0, 16)} UTC`
}
