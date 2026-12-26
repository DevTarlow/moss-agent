import {invoke} from '@tauri-apps/api/core';

import type {
  AgentCallMap,
  AgentCallMethod,
  AgentCallParams,
  AgentCallResult,
} from '@moss/core';

const COMMAND_MAP: Record<AgentCallMethod, string> = {
  'app.info': 'app_info',
  'app.openExternal': 'app_open_external',
  'sessions.list': 'sessions_list',
  'sessions.get': 'sessions_get',
  'sessions.rename': 'sessions_rename',
  'sessions.archive': 'sessions_archive',
  'sessions.remove': 'sessions_remove',
  'sessions.search': 'sessions_search',
  'turn.start': 'turn_start',
  'turn.answerQuestion': 'turn_answer_question',
  'turn.steer': 'turn_steer',
  'turn.dismissInterrupted': 'turn_dismiss_interrupted',
  'turn.approve': 'turn_approve',
  'turn.abort': 'turn_abort',
  'checkpoints.undo': 'checkpoints_undo',
  'model.status': 'model_status',
  'model.set': 'model_set',
  'model.setup': 'model_setup',
  'spaces.list': 'spaces_list',
  'spaces.add': 'spaces_add',
  'spaces.remove': 'spaces_remove',
  'spaces.select': 'spaces_select',
  'spaces.rename': 'spaces_rename',
  'spaces.move': 'spaces_move',
  'spaces.reveal': 'spaces_reveal',
  'spaces.tree': 'spaces_tree',
  'spaces.readPreview': 'spaces_read_preview',
  'settings.get': 'settings_get',
  'settings.save': 'settings_save',
  'memory.get': 'memory_get',
  'memory.set': 'memory_set',
  'plugins.list': 'plugins_list',
  'plugins.setEnabled': 'plugins_set_enabled',
  'plugins.reload': 'plugins_reload',
  'channels.list': 'channels_list',
  'channels.save': 'channels_save',
  'endpoints.upsert': 'endpoints_upsert',
  'endpoints.remove': 'endpoints_remove',
  'endpoints.setDefault': 'endpoints_set_default',
  'endpoints.test': 'endpoints_test',
  'bots.list': 'bots_list',
  'bots.create': 'bots_create',
  'bots.update': 'bots_update',
  'bots.remove': 'bots_remove',
  'bots.memoryGet': 'bots_memory_get',
  'bots.memorySet': 'bots_memory_set',
  'rooms.create': 'rooms_create',
  'rooms.memoryGet': 'rooms_memory_get',
  'rooms.memorySet': 'rooms_memory_set',
};

export function callTauri<M extends keyof AgentCallMap>(
  method: M,
  params: AgentCallParams<M>,
): Promise<AgentCallResult<M>> {
  const command = COMMAND_MAP[method];
  const args =
    params === undefined ? undefined : (params as Record<string, unknown>);
  return invoke<AgentCallResult<M>>(command, args);
}
