import { createHash } from 'node:crypto';
import { TURN_TYPES, TASK_STATUSES, normalizeCertainty } from './types.js';

/**
 * Append-only, in-memory task thread.
 *
 * V0 deliberately has no persistence layer. What it does have is an append-only
 * discipline: there is no update or delete method, every appended turn is deeply
 * frozen, and every turn carries a content hash so a later stage (synthesis) can
 * be shown not to have rewritten an earlier one.
 */
export class TaskThread {
  /**
   * @param {{taskId: string, text: string}} task
   */
  constructor(task) {
    if (!task?.taskId) throw new Error('TaskThread requires a taskId');
    /** @type {string} */
    this.taskId = task.taskId;
    /** @type {string} */
    this.taskText = task.text ?? '';
    /** @type {'working'|'waiting'} */
    this._status = 'working';
    /** @type {import('./types.js').Turn[]} */
    this._turns = [];
  }

  get status() {
    return this._status;
  }

  /** @param {'working'|'waiting'} status */
  setStatus(status) {
    if (!TASK_STATUSES.includes(status)) {
      throw new Error(`Unknown task status: ${status}. V0 supports ${TASK_STATUSES.join(', ')}.`);
    }
    this._status = status;
  }

  /** Frozen view. Callers cannot splice, replace, or reorder the real thread. */
  get turns() {
    return Object.freeze(this._turns.slice());
  }

  /** @param {string} id */
  getTurn(id) {
    return this._turns.find((t) => t.id === id) ?? null;
  }

  /** @param {import('./types.js').TurnType} type */
  turnsOfType(type) {
    return this._turns.filter((t) => t.type === type);
  }

  /** @param {string} roleId */
  turnsByRole(roleId) {
    return this._turns.filter((t) => t.speaker.roleId === roleId);
  }

  /** Every claim contributed by every specialist answer, in thread order. */
  claims() {
    return this._turns.flatMap((t) => t.claims);
  }

  /** @param {string} claimId */
  getClaim(claimId) {
    return this.claims().find((c) => c.id === claimId) ?? null;
  }

  /**
   * Append a turn. The only mutation this class allows.
   *
   * @param {Object} input
   * @param {import('./types.js').TurnType} input.type
   * @param {import('./types.js').Speaker} input.speaker
   * @param {string} input.text
   * @param {string|null} [input.targetRoleId]
   * @param {import('./types.js').ModelBinding|null} [input.model]
   * @param {{text: string, certainty: string}[]} [input.claims]
   * @param {{turnIds?: string[], claimIds?: string[]}} [input.cites]
   * @param {Object} [input.meta]
   * @returns {import('./types.js').Turn}
   */
  appendTurn(input) {
    if (!TURN_TYPES.includes(input.type)) {
      throw new Error(`Unknown turn type: ${input.type}. V0 supports ${TURN_TYPES.join(', ')}.`);
    }
    if (!input.speaker?.roleId || !input.speaker?.roleLabel) {
      throw new Error('Every turn must be spoken by a role (speaker.roleId + speaker.roleLabel).');
    }

    const seq = this._turns.length + 1;
    const id = `t${seq}`;

    const claims = Object.freeze(
      (input.claims ?? []).map((c, i) =>
        Object.freeze({
          id: `${id}.c${i + 1}`,
          turnId: id,
          roleId: input.speaker.roleId,
          text: String(c.text ?? '').trim(),
          certainty: normalizeCertainty(c.certainty),
        }),
      ),
    );

    /** @type {import('./types.js').Turn} */
    const turn = {
      id,
      taskId: this.taskId,
      seq,
      type: input.type,
      speaker: Object.freeze({ ...input.speaker }),
      targetRoleId: input.targetRoleId ?? null,
      // Model rides along as metadata. It is never the speaker.
      model: input.model ? Object.freeze({ ...input.model }) : null,
      text: String(input.text ?? ''),
      claims,
      cites: Object.freeze({
        turnIds: Object.freeze([...(input.cites?.turnIds ?? [])]),
        claimIds: Object.freeze([...(input.cites?.claimIds ?? [])]),
      }),
      meta: deepFreeze(structuredClone(input.meta ?? {})),
      contentHash: '',
    };

    turn.contentHash = hashTurn(turn);
    const frozen = Object.freeze(turn);
    this._turns.push(frozen);
    return frozen;
  }

  /**
   * Recompute every turn hash. Used to show that specialist turns are byte-for-byte
   * unchanged after synthesis has run over them.
   *
   * @returns {{ok: boolean, mismatches: string[]}}
   */
  verifyIntegrity() {
    const mismatches = this._turns
      .filter((t) => hashTurn(t) !== t.contentHash)
      .map((t) => t.id);
    return { ok: mismatches.length === 0, mismatches };
  }

  /** Plain JSON view for transcripts and assertions. */
  snapshot() {
    return {
      taskId: this.taskId,
      taskText: this.taskText,
      status: this._status,
      turns: this._turns.map((t) => ({
        id: t.id,
        seq: t.seq,
        type: t.type,
        speaker: { ...t.speaker },
        targetRoleId: t.targetRoleId,
        model: t.model ? { ...t.model } : null,
        text: t.text,
        claims: t.claims.map((c) => ({ ...c })),
        cites: { turnIds: [...t.cites.turnIds], claimIds: [...t.cites.claimIds] },
        meta: { ...t.meta },
        contentHash: t.contentHash,
      })),
    };
  }
}

/** @param {any} value */
function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

/**
 * Stable content hash over everything that makes a turn what it is.
 * @param {import('./types.js').Turn} turn
 */
export function hashTurn(turn) {
  const canonical = JSON.stringify([
    turn.taskId,
    turn.seq,
    turn.type,
    turn.speaker.roleId,
    turn.speaker.roleLabel,
    turn.targetRoleId,
    turn.model ? [turn.model.providerId, turn.model.model] : null,
    turn.text,
    turn.claims.map((c) => [c.id, c.text, c.certainty]),
    [[...turn.cites.turnIds], [...turn.cites.claimIds]],
    turn.meta,
  ]);
  return createHash('sha256').update(canonical).digest('hex');
}

/**
 * @param {string} text
 * @param {string} [taskId]
 */
export function createTask(text, taskId) {
  const id = taskId ?? `task-${createHash('sha256').update(String(text)).digest('hex').slice(0, 8)}`;
  return { taskId: id, text: String(text) };
}
