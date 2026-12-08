import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// NOTE: captures hold real dates, so live campaigns end by the real clock; e2e failed that way, seen 2026-11-08.
const CAPTURED_AT = Date.parse('2026-11-06T19:00:00Z');
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

/** Loads a captured answer from tests/fixtures with every ISO timestamp shifted forward by the time since capture. */
export function loadFixture(root, name, now = Date.now()) {
  const shift = now - CAPTURED_AT;
  const text = readFileSync(join(root, 'tests', 'fixtures', name), 'utf8');
  return JSON.parse(text, (key, value) => (
    typeof value === 'string' && ISO_INSTANT.test(value)
      ? new Date(Date.parse(value) + shift).toISOString()
      : value
  ));
}
