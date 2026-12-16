/**
 * The one Node API the cadron's side uses (`./resolve.ts`), declared rather than pulling in the
 * Node type library, which would let a Node-only API slip into the platform-neutral entry point.
 */
declare module 'node:dns/promises' {
	export function lookup(hostname: string, options: { all: true; verbatim?: boolean }): Promise<Array<{ address: string; family: number }>>;
}
