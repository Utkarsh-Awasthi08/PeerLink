import test from 'node:test';
import assert from 'node:assert/strict';
import {createLoader} from './helpers/load-ts.mjs';

const {TransferRate} = createLoader().load('@/lib/peer/transferRate');

test('ETA smooths short speed spikes while speed remains current and adapts to sustained change', () => {
 const rate = new TransferRate();
 assert.equal(rate.sample(0, 0, 100000).eta, null);
 let sample = rate.sample(1000, 1000, 100000);
 assert.equal(sample.speed, 1000);
 const baseline = sample.eta;
 sample = rate.sample(2000, 5000, 100000);
 assert.equal(sample.speed, 4000);
 assert.ok(sample.eta < baseline && sample.eta > 95000 / 4000);
 for (let i = 3; i <= 20; i++) sample = rate.sample(i * 1000, 5000 + (i - 2) * 4000, 100000);
 assert.ok(sample.eta < 10);
});

test('new transfer, pause, long gaps and rewound progress discard the previous estimate', () => {
 const rate = new TransferRate();
 rate.sample(0, 0, 10000);
 assert.ok(rate.sample(1000, 1000, 10000).eta > 0);
 rate.reset();
 assert.equal(rate.sample(2000, 1000, 10000).eta, null);
 assert.ok(rate.sample(3000, 2000, 10000).eta > 0);
 assert.equal(rate.sample(9000, 3000, 10000).eta, null);
 assert.equal(rate.sample(10000, 100, 10000).eta, null);
 assert.equal(rate.sample(10200, 200, 10000), null);
});
