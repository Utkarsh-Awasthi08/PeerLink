import test from 'node:test';
import assert from 'node:assert/strict';
import {createLoader} from './helpers/load-ts.mjs';

const {TransferRate, formatTransferSpeed, formatTransferAmount} = createLoader().load('@/lib/peer/transferRate');

test('3-second rolling throughput uses byte deltas and real elapsed time; ETA smooths separately', () => {
 const rate = new TransferRate();
 const total = 100_000_000;
 assert.equal(rate.sample(0, 0, total).eta, null);
 assert.equal(rate.sample(1000, 1_000_000, total).speed, 1_000_000);
 let sample = rate.sample(2000, 5_000_000, total);
 assert.equal(sample.speed, 2_500_000);
 assert.ok(sample.eta > 95_000_000 / 4_000_000);
 assert.equal(rate.sample(3500, 11_000_000, total).speed, 3_500_000);
 assert.equal(rate.sample(4500, 15_000_000, total).speed, 4_000_000);
 // No new bytes: the displayed speed declines instead of freezing at 4 MB/s.
 assert.ok(rate.sample(5500, 15_000_000, total).speed < 4_000_000);
 sample = rate.sample(7500, 15_000_000, total);
 assert.equal(sample.speed, 0);
 assert.equal(sample.eta, null);
});

test('resume offsets, pause, long gaps and rewind do not invent throughput', () => {
 const rate = new TransferRate();
 assert.equal(rate.sample(0, 40_000_000, 100_000_000).speed, 0);
 assert.equal(rate.sample(1000, 42_000_000, 100_000_000).speed, 2_000_000);
 rate.reset();
 assert.equal(rate.sample(2000, 42_000_000, 100_000_000).eta, null);
 assert.equal(rate.sample(3000, 44_000_000, 100_000_000).speed, 2_000_000);
 assert.equal(rate.sample(9000, 45_000_000, 100_000_000).eta, null);
 assert.equal(rate.sample(10000, 100, 100_000_000).eta, null);
 assert.equal(rate.sample(10200, 200, 100_000_000), null);
 assert.equal(formatTransferSpeed(9_000_000), '9.0 MB/s');
 assert.equal(formatTransferSpeed(500_000), '500 KB/s');
});

test('actual transferred bytes use the same unit as the total', () => {
 assert.equal(formatTransferAmount(9_500_000, 117_000_000), '9.5 MB / 117.0 MB');
 assert.equal(formatTransferAmount(0, 117_000_000), '0.0 MB / 117.0 MB');
 assert.equal(formatTransferAmount(300, 200), '200 B / 200 B');
 assert.equal(formatTransferAmount(0, 0), '0 B / 0 B');
});
