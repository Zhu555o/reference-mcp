export { buildServerInstructions, type InstructionsStats } from './instructions.js';
export {
  formatOutline,
  formatQueryResponse,
  formatResolveResults,
  formatSearchAllResponse,
  formatSectionReadResult,
  formatUnknownDocError,
  registerTools,
} from './tools.js';
export { registerResources } from './resources.js';
export { registerPrompts } from './prompts.js';
export {
  createReferenceMcpServer,
  isAllowedLocalhostHost,
  isAllowedLocalhostOrigin,
  resolveLoopbackHost,
  startHttpServer,
  startStdioServer,
  type CreateServerOptions,
  type RunningHttpServer,
  type RunningStdioServer,
  type StartHttpOptions,
  type StartStdioOptions,
} from './server.js';
