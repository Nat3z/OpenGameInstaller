import { ToolsGroup } from '@ogi-sdk/protocol';
import { Context } from 'effect';
import { delegate, type HostShape } from '../server/router';

/** Adapter: installs and finds host tooling. Entirely platform work. */
export type ToolsShape = HostShape<typeof ToolsGroup>;

export class Tools extends Context.Tag('@ogi-sdk/core/Tools')<
  Tools,
  ToolsShape
>() {}

export const ToolsHandlers = delegate(ToolsGroup, Tools, [
  'install',
  'setSteamGridDBKey',
  'compatibilityTools',
]);
