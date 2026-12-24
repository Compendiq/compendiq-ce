import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

/**
 * BullMQ 6 declares `ioredis` as an optional peer and loads it with a lazy
 * `require('ioredis')` when the first Queue or Worker connects, so npm reports
 * nothing if it is missing or unreachable. Resolve it from BullMQ's own install
 * location: a copy nested where only the backend finds it would not help.
 */
describe('BullMQ optional ioredis peer', () => {
  it('resolves from the bullmq install, in the range bullmq accepts', () => {
    const fromBackend = createRequire(import.meta.url);
    const fromBullmq = createRequire(fromBackend.resolve('bullmq'));

    const range: string = fromBackend('bullmq/package.json').peerDependencies.ioredis;
    const version: string = fromBullmq('ioredis/package.json').version;
    // semver is a dependency of bullmq itself, so it resolves from there too.
    const { satisfies } = fromBullmq('semver') as {
      satisfies(version: string, range: string): boolean;
    };

    expect(satisfies(version, range), `ioredis ${version} is outside bullmq's peer range ${range}`).toBe(true);
    expect(fromBullmq('ioredis')).toBeTypeOf('function');
  });
});
