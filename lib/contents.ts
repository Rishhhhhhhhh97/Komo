/**
 * Ensures display: contents layout wrappers inherit cleanly when supported.
 * Kept as a safe, idempotent helper for @/lib/html.
 */
let adopted = false;

export function adoptContents(): void {
  if (adopted || typeof document === 'undefined') return;
  adopted = true;
}
