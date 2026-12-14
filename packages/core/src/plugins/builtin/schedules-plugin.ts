/**
 * First-party `plugin-schedules`: local interval & 5-field cron task runner.
 *
 * Opt-in only (`defaultEnabled: false`). Runs strictly while Moss Agent is open — no
 * OS cron daemons or hidden background processes. Each scheduled task targets a chosen
 * `(botId, spaceId, prompt)` and runs in its own session without overlapping an already
 * running invocation of the same task.
 */
import type {MossPlugin} from '../kernel.js';

export const SCHEDULES_PLUGIN_NAME = 'plugin-schedules';

export interface ScheduledTaskConfig {
  id: string;
  label: string;
  botId: string;
  spaceId?: string;
  prompt: string;
  /** Fixed repeat interval in minutes (minimum 1). Mutually exclusive with `cron`. */
  intervalMinutes?: number;
  /** Standard 5-field cron expression: `min hour dom month dow`. */
  cron?: string;
  enabled?: boolean;
}

export interface SchedulesPluginConfig {
  tasks?: ScheduledTaskConfig[];
  /** Optional tick override in ms (defaults to 60_000 for cron evaluation). */
  tickMs?: number;
}

export interface ScheduleRunInput {
  taskId: string;
  label: string;
  botId: string;
  spaceId?: string;
  prompt: string;
}

export type ScheduleRunner = (input: ScheduleRunInput) => Promise<void>;

export interface SchedulesService {
  list(): Array<ScheduledTaskConfig & {lastRunAt?: string; running: boolean}>;
  runNow(taskId: string): Promise<boolean>;
}

function matchCronField(field: string, value: number): boolean {
  const parts = field.trim().split(',');
  for (const raw of parts) {
    const part = raw.trim();
    if (part === '*') {
      return true;
    }
    if (part.startsWith('*/')) {
      const step = Number.parseInt(part.slice(2), 10);
      if (Number.isInteger(step) && step > 0 && value % step === 0) {
        return true;
      }
      continue;
    }
    if (part.includes('-')) {
      const [startStr, endStr] = part.split('-');
      const start = Number.parseInt(startStr ?? '', 10);
      const end = Number.parseInt(endStr ?? '', 10);
      if (Number.isInteger(start) && Number.isInteger(end) && value >= start && value <= end) {
        return true;
      }
      continue;
    }
    const exact = Number.parseInt(part, 10);
    if (Number.isInteger(exact) && exact === value) {
      return true;
    }
  }
  return false;
}

/** Matches a standard 5-field cron expression (`minute hour dayOfMonth month dayOfWeek`). */
export function matchesCron(expression: string, date: Date): boolean {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) {
    return false;
  }
  const [min, hour, dom, month, dow] = fields;
  return (
    matchCronField(min ?? '', date.getMinutes()) &&
    matchCronField(hour ?? '', date.getHours()) &&
    matchCronField(dom ?? '', date.getDate()) &&
    matchCronField(month ?? '', date.getMonth() + 1) &&
    matchCronField(dow ?? '', date.getDay())
  );
}

export const schedulesPlugin: MossPlugin<SchedulesPluginConfig> = {
  name: SCHEDULES_PLUGIN_NAME,
  version: '1.0.0',
  description:
    'Runs local interval or cron tasks while Moss Agent is open, posting results into dedicated Bot conversations.',
  inject: ['scheduleRunner'],

  apply(ctx, config) {
    const runner = ctx.get<ScheduleRunner>('scheduleRunner');
    const tasks = (config?.tasks ?? []).filter(
      (t) =>
        typeof t.id === 'string' &&
        t.id.length > 0 &&
        typeof t.prompt === 'string' &&
        t.prompt.trim().length > 0 &&
        t.enabled !== false,
    );

    const running = new Set<string>();
    const lastRunAt = new Map<string, string>();
    const lastMinuteKey = new Map<string, string>();

    const trigger = async (task: ScheduledTaskConfig): Promise<boolean> => {
      if (running.has(task.id)) {
        return false;
      }
      running.add(task.id);
      lastRunAt.set(task.id, new Date().toISOString());
      try {
        await runner({
          taskId: task.id,
          label: task.label || task.id,
          botId: task.botId,
          ...(task.spaceId === undefined ? {} : {spaceId: task.spaceId}),
          prompt: task.prompt,
        });
        return true;
      } finally {
        running.delete(task.id);
      }
    };

    const timers: Array<ReturnType<typeof setInterval>> = [];

    for (const task of tasks) {
      if (
        typeof task.intervalMinutes === 'number' &&
        Number.isFinite(task.intervalMinutes) &&
        task.intervalMinutes >= 1
      ) {
        const ms = Math.round(task.intervalMinutes * 60_000);
        const timer = setInterval(() => {
          void trigger(task);
        }, ms);
        timer.unref?.();
        timers.push(timer);
      }
    }

    const cronTasks = tasks.filter(
      (t) => typeof t.cron === 'string' && t.cron.trim().length > 0,
    );
    if (cronTasks.length > 0) {
      const tickMs = Math.max(1000, config?.tickMs ?? 60_000);
      const cronTimer = setInterval(() => {
        const now = new Date();
        const key = `${String(now.getFullYear())}-${String(now.getMonth())}-${String(now.getDate())}-${String(now.getHours())}-${String(now.getMinutes())}`;
        for (const task of cronTasks) {
          if (lastMinuteKey.get(task.id) === key) {
            continue;
          }
          if (task.cron !== undefined && matchesCron(task.cron, now)) {
            lastMinuteKey.set(task.id, key);
            void trigger(task);
          }
        }
      }, tickMs);
      cronTimer.unref?.();
      timers.push(cronTimer);
    }

    ctx.effect(() => {
      for (const timer of timers) {
        clearInterval(timer);
      }
    });

    const service: SchedulesService = {
      list: () =>
        tasks.map((t) => ({
          ...t,
          running: running.has(t.id),
          ...(lastRunAt.get(t.id) === undefined
            ? {}
            : {lastRunAt: lastRunAt.get(t.id)}),
        })),
      runNow: async (taskId) => {
        const found = tasks.find((t) => t.id === taskId);
        if (found === undefined) {
          return false;
        }
        return trigger(found);
      },
    };
    ctx.provide('schedules', service);
  },
};
