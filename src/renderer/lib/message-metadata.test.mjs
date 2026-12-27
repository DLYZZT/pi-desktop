import assert from "node:assert/strict";
import test from "node:test";
import { createStreamRateEstimator } from "./message-metadata.ts";

test("the initial stream snapshot does not count as output generated since returning to the session", () => {
  for (const initialChars of [4, 18000]) {
    const sample = createStreamRateEstimator();
    assert.equal(sample(0, 0), null);
    assert.equal(sample(initialChars, 1000), null);
    assert.equal(sample(initialChars + 240, 1300), null);
    assert.equal(sample(initialChars + 480, 1600), 200);
    assert.equal(sample(initialChars + 800, 2000), 200);
  }
});

test("a static snapshot has no rate and a restarted stream uses a new baseline", () => {
  const sample = createStreamRateEstimator();
  assert.equal(sample(18000, 0), null);
  assert.equal(sample(18000, 1000), null);
  assert.equal(sample(19200, 2000), 150);
  assert.equal(sample(19000, 2200), null);
  assert.equal(sample(19400, 3200), 100);
  assert.equal(sample(0, 3400), null);
  assert.equal(sample(120, 4600), null);
  assert.equal(sample(180, 5600), 15);
});
