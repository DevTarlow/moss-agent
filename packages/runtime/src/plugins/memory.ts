/**
 * A plugin's memory store, behind the same narrow surface as the files.
 *
 * One command, one JSON request, one JSON answer. The app does not parse the
 * document the provider keeps: `read` and `readForPrompt` are the provider's
 * text, and `update`, `prune` and `forget` return the document after the
 * operation. That is what lets an Obsidian vault, a database or somebody's own
 * service be a memory store without teaching this app its format.
 *
 * A failure is a sentence the tool or the card can show; the built-in files are
 * untouched while a provider is selected, so switching back is not a restore.
 */
import type {
  ForgetReport,
  MemoryForgetRequest,
  MemoryLike,
  MemoryPruneRequest,
  MemorySource,
  MemoryUpdate,
  PruneReport,
  UpdateReport,
} from '@marimo/agent';
import type {MemoryProvenanceEntry} from '@marimo/protocol';

import {runPluginCommand} from './command.js';
import type {PluginMemoryCommand} from './host.js';

const PROMPT_CHARS = 64 * 1024;

export class MemoryProviderError extends Error {
  constructor(
    readonly plugin: string,
    detail: string,
  ) {
    super(`The memory provider "${plugin}" did not answer: ${detail}`);
    this.name = 'MemoryProviderError';
  }
}

export class PluginMemoryStore implements MemoryLike {
  constructor(
    private readonly options: PluginMemoryCommand & {
      profileId: string;
      workspaceRoot: string;
      softLimitBytes: number;
    },
  ) {}

  get softLimitBytes(): number {
    return this.options.softLimitBytes;
  }

  async read(): Promise<string> {
    const answer = await this.call('read', {});
    return contentOf(answer, this.options.plugin);
  }

  async readForPrompt(): Promise<string> {
    try {
      const text = await this.read();
      return text.length <= PROMPT_CHARS
        ? text
        : `${text.slice(0, PROMPT_CHARS)}\n\n[memory truncated at ${String(PROMPT_CHARS)} characters]`;
    } catch (error) {
      return error instanceof Error
        ? `Memory could not be read: ${error.message}`
        : 'Memory could not be read.';
    }
  }

  async bytes(): Promise<number> {
    return Buffer.byteLength(await this.read(), 'utf8');
  }

  async update(
    update: MemoryUpdate,
    _source?: MemorySource,
  ): Promise<UpdateReport> {
    const answer = await this.call('update', update);
    return {
      content: contentOf(answer, this.options.plugin),
      supersede:
        typeof answer['supersede'] === 'object' && answer['supersede'] !== null
          ? (answer['supersede'] as UpdateReport['supersede'])
          : {outcome: 'none'},
    };
  }

  async prune(request: MemoryPruneRequest): Promise<PruneReport> {
    const answer = await this.call('prune', request);
    return {
      content: contentOf(answer, this.options.plugin),
      personUntouched: answer['personUntouched'] === true,
    };
  }

  async forget(request: MemoryForgetRequest): Promise<ForgetReport> {
    const answer = await this.call('forget', request);
    return {
      content: contentOf(answer, this.options.plugin),
      removed: answer['removed'] === true,
    };
  }

  async provenance(): Promise<MemoryProvenanceEntry[]> {
    try {
      const answer = await this.call('provenance', {});
      return Array.isArray(answer['entries'])
        ? (answer['entries'] as MemoryProvenanceEntry[])
        : [];
    } catch {
      // Provenance is a nicety; a provider that does not report dates still
      // reads and writes memory.
      return [];
    }
  }

  private async call(
    op: 'read' | 'update' | 'prune' | 'forget' | 'provenance',
    request: unknown,
  ): Promise<Record<string, unknown>> {
    const result = await runPluginCommand({
      cwd: this.options.path,
      command: this.options.command,
      input: JSON.stringify({
        protocol: 1,
        op,
        profileId: this.options.profileId,
        workspaceRoot: this.options.workspaceRoot,
        request,
      }),
    });
    if (!result.ok) {
      throw new MemoryProviderError(this.options.plugin, result.problem);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(result.stdout);
    } catch {
      throw new MemoryProviderError(
        this.options.plugin,
        'the answer was not JSON',
      );
    }
    if (typeof parsed !== 'object' || parsed === null) {
      throw new MemoryProviderError(
        this.options.plugin,
        'the answer was not an object',
      );
    }
    const answer = parsed as Record<string, unknown>;
    if (typeof answer['error'] === 'string') {
      throw new MemoryProviderError(this.options.plugin, answer['error']);
    }
    return answer;
  }
}

function contentOf(answer: Record<string, unknown>, plugin: string): string {
  if (typeof answer['content'] !== 'string') {
    throw new MemoryProviderError(plugin, 'the answer had no content');
  }
  return answer['content'];
}
