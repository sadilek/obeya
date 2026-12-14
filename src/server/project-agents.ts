// Project agents: one long-lived session per project that answers the owner's questions about it
// from the plan doc, the decision log and the repository, with a worker's tools to check what it says.

import type { PermissionMode } from '@anthropic-ai/claude-agent-sdk';
import type { Item } from '../core/types';
import { cardAgentOf } from '../core/agents';
import { oneAtATime } from '../core/one-at-a-time';
import { type Briefing, decisionLog, INFORM_RULES, inform, type OwnerAnswer } from './advisor';
import type { Board } from './board';
import { pathOfRef } from './plan-ref';
import { outsidePlanDir } from './repo';
import type { AgentRuntime, AgentTool, OnLimit } from './runtime';
import { TO_OBEYA } from './to-obeya';

export class ProjectAgents {
  /** Questions about one project are answered one after the other, in one session. */
  private queues = new Map<string, Promise<unknown>>();

  constructor(
    private board: Board,
    private runtime: AgentRuntime,
    /** The repository's read tree, which the plan docs are read from (read-tree.ts). */
    private repoPath: () => string,
    private preferences: () => string = () => '',
    /** The workers' permission mode, which the project agent runs in too. */
    private permissionMode?: PermissionMode,
    /** The commands the repository's settings ask before (`AgentSpec.askBefore`). */
    private askBefore?: () => string[],
  ) {}

  /**
   * Answers a question the owner asked about the project or one of its workstreams, in the project's
   * session. `dir`: the output directory of the looked-up thread, which the answer's files are in;
   * `signal` ends the turn at once; `onLimit` shows where it waits for the usage limit; `onWaiting`
   * passes the owner's words in while it waits for its background work (`Briefing.onWaiting`);
   * `onHearing` takes them while it reads (`Briefing.onHearing`).
   * Written in the project's sheet, straight to it: its screenshots (`images`), and `toObeya` for
   * what the words ask of Obeya rather than of it. `tools` and `rules`: what the look-up adds (a
   * walkthrough's).
   */
  inform(
    project: Item,
    message: string,
    onLimit: OnLimit,
    more: {
      onTool?: (name: string, input: Record<string, unknown>) => void;
      dir?: string;
      signal?: AbortSignal;
      onWaiting?: Briefing['onWaiting'];
      onHearing?: Briefing['onHearing'];
      images?: string[];
      toObeya?: AgentTool;
      tools?: AgentTool[];
      rules?: string;
    } = {},
  ): Promise<OwnerAnswer> {
    const { toObeya, rules = '', ...passed } = more;
    const tools = [...(more.tools ?? []), ...(toObeya ? [toObeya] : [])];
    return oneAtATime(this.queues, project.id, () => {
      const row = this.board.row(project.id);
      return inform({
        ...passed,
        tools,
        onLimit,
        runtime: this.runtime,
        cwd: this.repoPath(),
        resume: row.session_id ?? undefined,
        agent: row.agent ? cardAgentOf(row.agent) : undefined,
        spendOn: project.id,
        onSession: (id, model) => this.board.work(project.id, { session_id: id, model: model ?? null }),
        permissionMode: this.permissionMode,
        askBefore: this.askBefore,
        system: `You are the project agent of the project "${project.title}", directed through Obeya. Its plan doc is ${project.plan?.file ?? '(none)'}${project.plan && outsidePlanDir(pathOfRef(project.plan.file)) ? '' : ' in this repository'}; you know it and the history of its workstreams.\n\n${INFORM_RULES}${rules}${toObeya ? `\n\n${TO_OBEYA}` : ''}`,
        message: [message, `Decisions taken in this project so far:\n${decisionLog(this.board.decisions(project.id))}`, this.preferences()].filter(Boolean).join('\n\n'),
        language: this.board.conversation(),
      });
    });
  }
}
