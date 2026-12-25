// Server

// Addons
export {
  AddonHost,
  AddonHostHandlers,
  type AddonHostShape,
  Addons,
  AddonsHandlers,
  type AddonsShape,
} from './addons/addons';
// Downloads
export {
  controlEngine,
  DownloadControl,
  type DownloadControlShape,
  type DownloadPatch,
  Downloads,
  DownloadsHandlers,
  DownloadsLive,
  type DownloadsShape,
} from './downloads/downloads';
// Events
export {
  Events,
  EventsHandlers,
  EventsLive,
  type EventsShape,
} from './events/events';
// Launch
export {
  GameAlreadyRunning,
  GameRunner,
  type GameRunnerShape,
  LaunchCancelled,
  Launcher,
  type LauncherShape,
  LaunchHandlers,
  LaunchHooks,
  type LaunchHooksShape,
  LaunchLive,
  type LaunchOptions,
} from './launch/launch';
export * from './library/delete-guards';
export { Games, GamesHandlers, type GamesShape } from './library/games';
export { LibraryHandlers } from './library/handlers';
// Library
export {
  Library,
  LibraryLive,
  type LibraryShape,
  LibraryStore,
  type LibraryStoreShape,
  type StagedRemoval,
} from './library/library';
export * from './library/manifest';
// Pipeline
export * from './pipeline/adapters';
export * as paths from './pipeline/paths';
export {
  Pipeline,
  PipelineHandlers,
  PipelineLive,
  type PipelineServices,
  type PipelineShape,
} from './pipeline/pipeline';
// Prompts
export {
  type PromptRequest,
  Prompts,
  PromptsHandlers,
  PromptsLive,
  type PromptsShape,
} from './prompts/prompts';
export {
  type CallHandler,
  delegate,
  type Handlers,
  type HostShape,
  type Implementation,
  implement,
  NotImplemented,
  notImplemented,
  type StreamHandler,
} from './server/router';
export {
  type ImplementationsContext,
  OGIServer,
  type OGIServerOptions,
} from './server/server';
export { fromWs, type ServerSocket } from './server/socket';
export {
  AppSettings,
  type AppSettingsShape,
  SettingsHandlers,
} from './settings/settings';
export { Tools, ToolsHandlers, type ToolsShape } from './tools/tools';
