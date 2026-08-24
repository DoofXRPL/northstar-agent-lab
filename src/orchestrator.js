import { TaskThread, createTask } from './domain/thread.js';
import { issueAsks, synthesize } from './agents/coordinator.js';
import { prepareSpecialistTurn } from './agents/specialist.js';
import { createProvider as defaultCreateProvider } from './providers/registry.js';

/**
 * One task run.
 *
 *   Andrew submits a task
 *     -> coordinator issues one visible ask per specialist
 *     -> each specialist independently answers or declines
 *     -> those turns stay in the thread
 *     -> coordinator writes a synthesis that cites them
 *
 * Specialists run in PARALLEL. That is the whole reason for splitting "prepare"
 * from "append": preparation is handed the agent and its own ask and nothing
 * else, so neither specialist can read the other's contribution, while the
 * appends happen afterwards in roster order so the thread is reproducible.
 *
 * @param {Object} input
 * @param {string|{taskId: string, text: string}} input.task
 * @param {import('./domain/types.js').Agent[]} input.specialists
 * @param {{synthesisMode?: 'deterministic'|'selector', selectorBinding?: import('./domain/types.js').ModelBinding}} [input.coordinator]
 * @param {Object} [input.providerOptions]
 * @param {typeof defaultCreateProvider} [input.createProvider]
 * @param {(event: {type: string, [k: string]: unknown}) => void} [input.onEvent]
 */
export async function runTask({
  task,
  specialists,
  coordinator = {},
  providerOptions = {},
  createProvider = defaultCreateProvider,
  onEvent = () => {},
}) {
  if (!Array.isArray(specialists) || specialists.length < 2) {
    throw new Error('V0 runs exactly one coordinator and two specialists; provide two specialist agents.');
  }
  const resolvedTask = typeof task === 'string' ? createTask(task) : task;
  const thread = new TaskThread(resolvedTask);

  thread.setStatus('working');
  onEvent({ type: 'status', status: 'working', detail: 'coordinator is issuing asks' });

  const asks = issueAsks(thread, resolvedTask, specialists);
  for (const ask of asks) onEvent({ type: 'turn', turn: ask.turn });

  thread.setStatus('waiting');
  onEvent({ type: 'status', status: 'waiting', detail: `waiting on ${asks.length} specialists` });

  const prepared = await Promise.all(
    asks.map((ask) =>
      prepareSpecialistTurn({ agent: ask.agent, ask, providerOptions, createProvider }).then(
        (result) => ({ ok: true, ask, result }),
        (error) => ({ ok: false, ask, error }),
      ),
    ),
  );

  thread.setStatus('working');
  onEvent({ type: 'status', status: 'working', detail: 'coordinator is synthesising' });

  const failures = prepared.filter((p) => !p.ok);
  if (failures.length) {
    // A provider failure is not a decline and must not be laundered into one.
    throw new AggregateError(
      failures.map((f) => f.error),
      `Specialist run failed for: ${failures.map((f) => f.ask.agent.roleId).join(', ')}`,
    );
  }

  for (const { result } of prepared) {
    const turn = thread.appendTurn(result.draft);
    onEvent({ type: 'turn', turn });
  }

  const synthesisTurn = await synthesize({
    thread,
    task: resolvedTask,
    specialists,
    mode: coordinator.synthesisMode ?? 'deterministic',
    selectorBinding: coordinator.selectorBinding ?? null,
    providerOptions,
    createProvider,
  });
  onEvent({ type: 'turn', turn: synthesisTurn });

  return { thread, task: resolvedTask, synthesisTurn };
}
