/**
 * The wait before retry number `attempt` (from 0): `min` doubled on each attempt up to `max`,
 * then a random 50 to 100 % of that, so that clients that failed together do not retry together.
 */
export function backoff(attempt: number, min: number, max: number): number {
  return Math.round(Math.min(max, min * 2 ** attempt) * (0.5 + Math.random() / 2));
}
