/**
 * Phone numbers for tests.
 *
 * Sample Indian numbers in this repository start with 0 after `+91`, for example
 * `+91 00000 10001`. No Indian phone number does, so they can't be anyone's.
 *
 * The app rejects those numbers wherever it requires an Indian mobile (ten digits
 * starting 6-9). A test of that rule needs a number that passes it, and any such
 * number could belong to someone, so it is made up on each run instead of being
 * written down. Use it only where nothing is sent.
 */
import { randomInt } from 'node:crypto';

/** Ten random digits that pass the Indian mobile rule, without a country code. */
export function randomMobile() {
  return `${randomInt(6, 10)}${String(randomInt(1_000_000_000)).padStart(9, '0')}`;
}

/** `9xxxxxxxxx` → `9xxxx xxxxx`, the way people usually write it. */
export function spaced(tenDigits) {
  return `${tenDigits.slice(0, 5)} ${tenDigits.slice(5)}`;
}
