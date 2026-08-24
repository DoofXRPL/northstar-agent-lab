#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
import { loadRoster, assertDistinctBindings } from './config/roster.js';
import { runTask } from './orchestrator.js';
import { createTask } from './domain/thread.js';

const HELP = `Northstar Labs V0 - role-first multi-agent task thread

Usage:
  node src/cli.js --task "<task text>" [options]

Options:
  --task <text>          The task to run. Required.
  --offline              Use the offline stub providers (no keys, no network, no spend).
  --config <path>        Roster config file (default: agents.config.json).
  --synthesis <mode>     deterministic (default) or selector.
  --rebind <role=p:m>    Override one role's binding, e.g. --rebind risk-reviewer=stub-alpha:stub-x.
                         Repeatable. Role identity is unaffected by design.
  --save-transcript <p>  Write the in-memory thread to a JSON file for inspection.
  --json                 Print the thread snapshot as JSON instead of prose.
  --help                 Show this message.

V0 keeps everything in memory. There is no database and no server.
`;

function parseArgs(argv) {
  const args = { rebind: {}, offline: false, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => argv[++i];
    switch (arg) {
      case '--task': args.task = next(); break;
      case '--offline': args.offline = true; break;
      case '--config': args.configPath = next(); break;
      case '--synthesis': args.synthesisMode = next(); break;
      case '--save-transcript': args.transcriptPath = next(); break;
      case '--json': args.json = true; break;
      case '--help': case '-h': args.help = true; break;
      case '--rebind': {
        const value = next() ?? '';
        const [roleId, binding] = value.split('=');
        const [providerId, model] = (binding ?? '').split(':');
        if (!roleId || !providerId || !model) {
          throw new Error(`--rebind expects roleId=providerId:model, got "${value}"`);
        }
        args.rebind[roleId] = { providerId, model };
        break;
      }
      default:
        if (arg.startsWith('--')) throw new Error(`Unknown option: ${arg}`);
    }
  }
  return args;
}

const TURN_LABELS = {
  coordinator_ask: 'coordinator ask',
  specialist_answer: 'specialist answer',
  decline: 'decline',
  coordinator_synthesis: 'coordinator synthesis',
};

function indent(text, pad = '      ') {
  return String(text)
    .split('\n')
    .map((line) => (line ? pad + line : ''))
    .join('\n');
}

/**
 * Role-first rendering. The role is the speaker on every line; the model appears
 * only as a trailing metadata annotation, never as the name of who is talking.
 */
function renderTurn(turn) {
  const modelMeta = turn.model ? `  (model metadata: ${turn.model.providerId}/${turn.model.model})` : '';
  const target = turn.targetRoleId ? ` -> ${turn.targetRoleId}` : '';
  const header = `[${turn.id}] ${turn.speaker.roleLabel}${target}  |  ${TURN_LABELS[turn.type]}${modelMeta}`;
  return `${header}\n${indent(turn.text)}\n`;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || !args.task) {
    process.stdout.write(HELP);
    process.exit(args.help ? 0 : 1);
  }

  const { coordinator, specialists } = loadRoster({
    configPath: args.configPath,
    offline: args.offline,
    rebind: args.rebind,
  });
  assertDistinctBindings(specialists);
  if (args.synthesisMode) coordinator.synthesisMode = args.synthesisMode;

  const task = createTask(args.task);

  const lines = [];
  const say = (text) => {
    lines.push(text);
    if (!args.json) process.stdout.write(`${text}\n`);
  };

  say('Northstar Labs V0 - role-first task thread (in-memory, nothing persisted)');
  say(`task ${task.taskId}: ${task.text}`);
  say('');
  say('Roster (identity first, model as metadata):');
  for (const agent of specialists) {
    say(`  role ${agent.roleId} "${agent.roleLabel}"  |  model metadata: ${agent.binding.providerId}/${agent.binding.model}`);
  }
  say(`  role ${coordinator.roleId} "${coordinator.roleLabel}"  |  synthesis mode: ${coordinator.synthesisMode}`);
  say('');

  const { thread, synthesisTurn } = await runTask({
    task,
    specialists,
    coordinator,
    onEvent: (event) => {
      if (event.type === 'status') say(`status: ${event.status} - ${event.detail}`);
      if (event.type === 'turn') say(renderTurn(event.turn));
    },
  });

  const integrity = thread.verifyIntegrity();
  const validation = synthesisTurn.meta.validation ?? {};
  say('---');
  say(`turns in thread: ${thread.turns.length} (append-only; earlier turns are not rewritten)`);
  say(`turn hash check after synthesis: ${integrity.ok ? 'all turns unchanged' : `MISMATCH: ${integrity.mismatches.join(', ')}`}`);
  say(`synthesis grounding validator: ${validation.ok ? 'passed' : 'FAILED'} over ${validation.checkedLines ?? 0} lines`);
  say(`synthesis certainty ceiling: ${synthesisTurn.meta.certaintyCeiling}`);
  if (validation.repairs?.length) {
    say(`synthesis repairs applied: ${JSON.stringify(validation.repairs)}`);
  }
  say('');
  say('This run demonstrates mechanism only. It is not a claim that the experiment succeeded.');

  if (args.json) process.stdout.write(`${JSON.stringify(thread.snapshot(), null, 2)}\n`);
  if (args.transcriptPath) {
    writeFileSync(args.transcriptPath, JSON.stringify(thread.snapshot(), null, 2));
    process.stderr.write(`transcript written to ${args.transcriptPath}\n`);
  }

  if (!integrity.ok || validation.ok === false) process.exit(2);
}

main().catch((error) => {
  process.stderr.write(`${error?.stack ?? error}\n`);
  process.exit(1);
});
