#!/usr/bin/env node
'use strict';

// Checks the inputs of repeat-e2e.yml and turns them into the slot matrix and the Vitest
// arguments. The workflow passes every input through `env:`, so no input reaches a shell as code.

const fs = require('node:fs');
const path = require('node:path');

const LIMITS = Object.freeze({ count: { min: 1, max: 30 }, slots: { min: 1, max: 20 }, preceding: 8 });
const SPEC_NAME = /^[a-z0-9][a-z0-9-]*\.e2e\.ts$/;

function boundedInteger(name, raw) {
  const { min, max } = LIMITS[name];
  const text = String(raw ?? '').trim();
  if (!/^\d+$/.test(text) || Number(text) < min || Number(text) > max) {
    throw new Error(`${name} must be a whole number from ${min} to ${max}; got "${text}"`);
  }
  return Number(text);
}

function specName(name, e2eDir) {
  if (!SPEC_NAME.test(name)) throw new Error(`"${name}" is not a spec file name such as home-recovery.e2e.ts`);
  if (!fs.existsSync(path.join(e2eDir, name))) throw new Error(`packages/web/e2e/${name} does not exist on this ref`);
  return name;
}

/** The checked plan for one dispatch, or a thrown Error that names the bad input. */
function plan(env, e2eDir) {
  const spec = specName(String(env.SPEC ?? '').trim(), e2eDir);
  const count = boundedInteger('count', env.COUNT);
  const slots = boundedInteger('slots', env.SLOTS);
  const preceding = String(env.PRECEDING ?? '').split(/[\s,]+/).filter(Boolean);
  if (preceding.length > LIMITS.preceding) {
    throw new Error(`preceding names at most ${LIMITS.preceding} specs; got ${preceding.length}`);
  }
  const order = [...preceding.map(name => specName(name, e2eDir)), spec];
  if (new Set(order).size !== order.length) throw new Error('preceding must not repeat a spec or name the repeated spec');
  return {
    count,
    slots: Array.from({ length: slots }, (_, index) => index + 1),
    files: vitestArgs(order, e2eDir).join(' '),
    order: order.join(','),
  };
}

/** The Vitest arguments that select exactly the named specs. Vitest's root is packages/web/e2e,
 *  and a filter selects every spec whose path from that root contains it, so `activity.e2e.ts`
 *  also selects `supervised-task-activity.e2e.ts`. Each other spec a filter selects is excluded. */
function vitestArgs(order, e2eDir) {
  const others = fs.readdirSync(e2eDir, { recursive: true })
    .map(file => String(file).replaceAll('\\', '/'))
    .filter(file => file.endsWith('.e2e.ts') && !file.split('/').includes('node_modules') && !order.includes(file))
    .filter(file => order.some(name => file.includes(name)))
    .sort();
  return [...order, ...others.flatMap(file => ['--exclude', file])];
}

function main(env, out = process.stdout, err = process.stderr) {
  const e2eDir = path.resolve(__dirname, '../../packages/web/e2e');
  let result;
  try {
    result = plan(env, e2eDir);
  } catch (error) {
    err.write(`::error::repeat-e2e: ${error.message}\n`);
    return 1;
  }
  const lines = [
    `count=${result.count}`,
    `slots=${JSON.stringify(result.slots)}`,
    `files=${result.files}`,
    `order=${result.order}`,
  ];
  if (env.GITHUB_OUTPUT) fs.appendFileSync(env.GITHUB_OUTPUT, `${lines.join('\n')}\n`);
  out.write(`${lines.join('\n')}\n`);
  return 0;
}

if (require.main === module) process.exit(main(process.env));

module.exports = { LIMITS, plan, main };
