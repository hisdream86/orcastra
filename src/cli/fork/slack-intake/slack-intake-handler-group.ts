import type { HandlerGroup } from '../../dispatch/handler-group-manifest'

export const FORK_SLACK_INTAKE_HANDLER_GROUP: HandlerGroup = {
  name: 'fork-slack-intake',
  keys: [
    'slack-intake status',
    'slack-intake enable',
    'slack-intake disable',
    'slack-intake set',
    'slack-intake token set',
    'slack-intake token clear',
    'slack-intake poll',
    'slack-intake watch list',
    'slack-intake watch set',
    'slack-intake watch windows',
    'slack-intake watch remove'
  ],
  load: async () => (await import('./slack-intake-handlers.js')).FORK_SLACK_INTAKE_HANDLERS
}
