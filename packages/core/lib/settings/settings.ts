import { SettingsGroup } from '@ogi-sdk/protocol';
import { Context } from 'effect';
import { delegate, type HostShape } from '../server/router';

/** Adapter: where settings and app state live (the host's database). */
export type AppSettingsShape = HostShape<typeof SettingsGroup>;

export class AppSettings extends Context.Tag('@ogi-sdk/core/AppSettings')<
  AppSettings,
  AppSettingsShape
>() {}

export const SettingsHandlers = delegate(SettingsGroup, AppSettings, [
  'get',
  'set',
  'watch',
  'appState',
  'setAppState',
  'updateState',
  'setUpdateState',
]);
