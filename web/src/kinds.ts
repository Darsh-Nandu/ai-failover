import {
  concurrency, fixedWindow, gcra, leakyBucket, quota, slidingLog, slidingWindow, tokenBucket, type Rule,
} from '#kit/limits/rules';
import type { RateType } from './api.ts';

/** The kinds that a team can choose for its limits per minute. */
export const RATE_TYPES: [RateType, string, string][] = [
  ['sliding-window', 'Sliding window', 'Counts the last 60 seconds at any moment. Right for most teams.'],
  ['fixed-window', 'Fixed window', 'Starts again at zero every full minute. Around that moment, twice the limit can pass.'],
  ['sliding-log', 'Sliding log', 'Remembers every request, so it is exact. Best for small limits.'],
  ['token-bucket', 'Token bucket', 'Allows a burst up to the limit, then fills up again bit by bit.'],
  ['gcra', 'Evenly spaced (GCRA)', 'Spreads requests over the minute. Only a tenth of the limit can come at once.'],
];
/** The name within a sentence. */
export const rateName = (type: RateType) => RATE_TYPES.find(([t]) => t === type)![1].replace(/^./, (c) => c.toLowerCase());

/** How long a request runs in the lane that limits how many run at once. */
export const JOB_MS = 2000;

export interface Kind {
  title: string;
  /** What the lane allows, in a few words. */
  says: string;
  rule: Rule;
  how: string;
  use: string;
  /** The same kind with numbers that make sense in an app. */
  code: [name: string, rule: string];
}

/** All kinds of the module, with short periods so that a visitor sees them work. */
export const KINDS: Kind[] = [
  {
    title: 'Fixed window', says: '5 in every 5 seconds', rule: fixedWindow({ limit: 5, per: '5s' }),
    how: 'Counts in blocks of time and starts again at zero with each one. The lines show where a block ends. Send a burst on both sides of a line, and twice the limit passes.',
    use: 'Limits that have to be cheap and simple.',
    code: ['fixedWindow', "fixedWindow({ limit: 100, per: '1m' })"],
  },
  {
    title: 'Sliding window', says: '5 in any 5 seconds', rule: slidingWindow({ limit: 5, per: '5s' }),
    how: 'Counts this block, plus the part of the last one that is still recent. That needs only two numbers, and the edge of a block makes no difference.',
    use: 'Most APIs. Start with this one.',
    code: ['slidingWindow', "slidingWindow({ limit: 100, per: '1m' })"],
  },
  {
    title: 'Sliding log', says: '5 in any 5 seconds, exactly', rule: slidingLog({ limit: 5, per: '5s' }),
    how: 'Remembers when every request came, so it is exact. The price is memory, which grows with the limit.',
    use: 'Small limits, such as sign-in attempts.',
    code: ['slidingLog', "slidingLog({ limit: 5, per: '15m' })"],
  },
  {
    title: 'Token bucket', says: '5 at once, then 1 a second', rule: tokenBucket({ capacity: 5, refill: 1, per: '1s' }),
    how: 'Every request takes a token out of a bucket, and the bucket fills up again at a steady rate. After a quiet time, a burst can pass.',
    use: 'Apps that are quiet for a while and then need a lot.',
    code: ['tokenBucket', "tokenBucket({ capacity: 20, refill: 60, per: '1m' })"],
  },
  {
    title: 'GCRA', says: '1 a second, 2 at once', rule: gcra({ limit: 1, per: '1s', burst: 2 }),
    how: 'Expects requests at an even distance and allows only a small burst that you choose. It stores a single number for each user.',
    use: 'Steady traffic, with very many users.',
    code: ['gcra', "gcra({ limit: 60, per: '1m', burst: 5 })"],
  },
  {
    title: 'Leaky bucket', says: '1 a second, 3 may wait', rule: leakyBucket({ limit: 1, per: '1s', queue: 3 }),
    how: 'A queue that lets one through at a time. Early requests wait for their turn, shown to the right of the line for now, and only a full queue refuses.',
    use: 'Protecting something that cannot take bursts.',
    code: ['leakyBucket', "leakyBucket({ limit: 10, per: '1s', queue: 50 })"],
  },
  {
    title: 'Quota', says: '20 a day', rule: quota({ limit: 20, per: 'day' }),
    how: 'Counts within a calendar hour, day, week or month. It does not care how fast the requests come, only how many there are.',
    use: 'Plans, such as 10,000 requests a month.',
    code: ['quota', "quota({ limit: 10_000, per: 'month' })"],
  },
  {
    title: 'Concurrency', says: '2 running at once', rule: concurrency({ limit: 2, lease: '10s' }),
    how: 'Counts what is running, not what has come. Each request here takes two seconds, and its place is free as soon as it is done.',
    use: 'Slow work, such as AI calls or exports.',
    code: ['concurrency', 'concurrency({ limit: 5 })'],
  },
];
