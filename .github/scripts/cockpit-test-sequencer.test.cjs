const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

test('cockpit config balances durations and covers every discovered spec deterministically', async () => {
  const { createVitest, BaseSequencer } = await import('vitest/node');
  const ctx = await createVitest('test', {
    config: path.resolve(__dirname, '../../packages/web/e2e/vitest.config.ts'),
  });
  try {
    const specs = await ctx.globTestSpecifications();
    const Sequencer = ctx.config.sequence.sequencer;
    const partition = async (input, durations) => Promise.all([1, 2, 3, 4].map((index) => {
      const sequencer = new Sequencer({ config: { ...ctx.config, shard: { index, count: 4 } } });
      if (durations) sequencer.durations = durations;
      return sequencer.shard(input);
    }));
    const checkPartition = async (input, durations) => {
      const shards = await partition(input, durations);
      assert.equal(shards.flat().length, input.length);
      assert.deepEqual(new Set(shards.flat()), new Set(input));
      assert.deepEqual(await partition([...input].reverse(), durations), shards);
      return shards;
    };
    const shards = await checkPartition(specs);
    const byName = new Map(specs.map(spec => [path.basename(spec.moduleId), spec]));
    const weights = new Sequencer(ctx).durations;
    // Three heavy specs each fill a shard. The four smaller ones fit together on the fourth.
    const controlled = {
      'github-core.e2e.ts': 1,
      'github-layout.e2e.ts': 4,
      'github-states.e2e.ts': 2,
      'github-pr-review.e2e.ts': 3,
      'task-thread-transcript.e2e.ts': 10,
      'task-thread-session.e2e.ts': 10,
      'task-thread-layout.e2e.ts': 10,
    };
    const sample = Object.keys(controlled).map(file => {
      assert.ok(byName.has(file), `${file} is discovered`);
      assert.ok(weights[file] > 0, `${file} has a measured weight`);
      return byName.get(file);
    });
    const balanced = await checkPartition(sample, controlled);
    assert.deepEqual(balanced.map(shard => shard.reduce((total, spec) =>
      total + controlled[path.basename(spec.moduleId)], 0)), [10, 10, 10, 10]);

    assert.ok(byName.has('touch-targets.e2e.ts'));
    // Default execution keeps Vitest's order; shuffle retains the same shard members.
    assert.deepEqual(await new Sequencer(ctx).sort(specs), await new BaseSequencer(ctx).sort(specs));
    const shuffled = (input, seed) => {
      const sequencer = new Sequencer(Object.create(ctx, {
        config: { value: { ...ctx.config, sequence: { ...ctx.config.sequence, shuffle: true, seed } } },
      }));
      sequencer.shuffleFiles = true;
      return sequencer.sort(input);
    };
    const first = await shuffled(specs, 2511001);
    assert.deepEqual((await shuffled([...specs].reverse(), 2511001)).map(s => s.moduleId), first.map(s => s.moduleId));
    assert.notDeepEqual((await shuffled(specs, 2511002)).map(s => s.moduleId), first.map(s => s.moduleId));
    assert.deepEqual(new Set(first), new Set(specs));
    for (const shard of shards) {
      assert.deepEqual(new Set(await shuffled(shard, 2511001)), new Set(shard));
    }
    assert.equal(ctx.config.fileParallelism, false);
    assert.ok(ctx.config.setupFiles.some((file) => path.basename(file) === 'fetch-setup.mjs'));

    const added = { ...specs[0], moduleId: path.join(ctx.config.root, 'brand-new.e2e.ts') };
    const reduced = [specs[0], added];
    const sequencer = new Sequencer({ config: { ...ctx.config, shard: { index: 1, count: 1 } } });
    const selected = await sequencer.shard(reduced);
    assert.equal(selected.length, 2);
    assert.deepEqual(new Set(selected), new Set(reduced));
  } finally {
    await ctx.close();
  }
});

for (const [flag, files] of [
  ['--sequence.shuffle', true],
  ['--sequence.shuffle.files', true],
  ['--sequence.shuffle.tests', false],
]) {
  test(`cockpit config preserves file shuffle intent for ${flag}`, async () => {
    const { createVitest, BaseSequencer, parseCLI } = await import('vitest/node');
    const previous = process.argv;
    process.argv = [previous[0], 'vitest', flag, '--sequence.seed=123'];
    let ctx;
    try {
      const { options } = parseCLI(['vitest', flag, '--sequence.seed=123']);
      ctx = await createVitest('test', {
        ...options,
        config: path.resolve(__dirname, '../../packages/web/e2e/vitest.config.ts'),
      });
      const specs = await ctx.globTestSpecifications();
      const sequencer = new ctx.config.sequence.sequencer(ctx);
      assert.equal(sequencer.shuffleFiles, files);
      const result = await sequencer.sort(specs);
      if (files) {
        assert.deepEqual((await sequencer.sort([...specs].reverse())).map(s => s.moduleId), result.map(s => s.moduleId));
      } else {
        assert.deepEqual(result.map(s => s.moduleId), (await new BaseSequencer(ctx).sort(specs)).map(s => s.moduleId));
      }
    } finally {
      process.argv = previous;
      await ctx?.close();
    }
  });
}

test('COCKPIT_E2E_ORDER runs the listed files first, in the listed order', async () => {
  const { createVitest, BaseSequencer } = await import('vitest/node');
  const { listedOrder } = await import('./cockpit-test-sequencer.mjs');
  assert.deepEqual(listedOrder(undefined), []);
  assert.deepEqual(listedOrder(' a.e2e.ts, ,b.e2e.ts '), ['a.e2e.ts', 'b.e2e.ts']);
  const ctx = await createVitest('test', {
    config: path.resolve(__dirname, '../../packages/web/e2e/vitest.config.ts'),
  });
  try {
    const specs = await ctx.globTestSpecifications();
    const names = specs.map(s => path.basename(s.moduleId));
    const order = [names.at(-1), names[0], names[1]];
    const previous = process.env.COCKPIT_E2E_ORDER;
    process.env.COCKPIT_E2E_ORDER = order.join(',');
    let sorted;
    try {
      sorted = await new ctx.config.sequence.sequencer(ctx).sort([...specs].reverse());
    } finally {
      if (previous === undefined) delete process.env.COCKPIT_E2E_ORDER;
      else process.env.COCKPIT_E2E_ORDER = previous;
    }
    assert.deepEqual(sorted.slice(0, 3).map(s => path.basename(s.moduleId)), order);
    assert.deepEqual(new Set(sorted), new Set(specs));
    const rest = (await new BaseSequencer(ctx).sort([...specs].reverse())).filter(s => !order.includes(path.basename(s.moduleId)));
    assert.deepEqual(sorted.slice(3).map(s => s.moduleId), rest.map(s => s.moduleId));
  } finally {
    await ctx.close();
  }
});
