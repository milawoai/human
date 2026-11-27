/**
 * cortex 既有 topic 与模型配置维护（ModelConfigAdminHandler）共用的 Neural actor。
 * 两边引用同一个对象，这些能力在 Neural 登记里归属同一个 actor。
 */
export const BRAIN_CORTEX_ACTOR = {
  actorId: 'brain-main',
  runtime: 'nest' as const,
  system: 'brain' as const,
  module: 'cortex',
};
