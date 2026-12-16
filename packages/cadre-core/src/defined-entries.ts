/**
 * `obj` without its `undefined`-valued keys, so spreading it over defaults never erases one.
 *
 * Its own module because two resolutions spread a caller's partial settings over values that must
 * survive an unset key, over different shapes: the relay server's reservation settings
 * (`relay-server.ts`) and a host's connection counts (`connection-limits.ts`).
 */
export function definedEntries<T extends object>(obj: T | undefined): Partial<T> {
  return Object.fromEntries(Object.entries(obj ?? {}).filter(([, value]) => value !== undefined)) as Partial<T>;
}
