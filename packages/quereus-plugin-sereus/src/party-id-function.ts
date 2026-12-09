import { FunctionFlags, TEXT_RETURN, createScalarFunction, type Database } from '@quereus/quereus';

/**
 * Register the zero-argument scalar `party_id()` on `db`: the party id this machine is
 * configured for, which every party-bound `digest(...)` in the control schema puts third.
 * Node-local by design — a `context` value would be the writer's choice (a cohort member
 * that re-ran the statement would replay it as a literal), and a stored `Party` table would
 * be replicated data the schema already treats as untrusted. A cohort member that re-runs a
 * statement therefore evaluates its OWN party id, and the schema text stays identical for
 * every party. Each `Database` carries its own registration, so a process serving two
 * parties holds two.
 *
 * NOTE: flagged deterministic, so the planner may fold the call into a plan; plans are
 * per `Database` today. If Quereus ever shares plans across `Database` instances, drop
 * the DETERMINISTIC flag or one party's id would be folded into another's checks.
 *
 * Two compositions call it, each before hydrating persisted schemas, because a warm restart
 * parses the persisted CHECK text, which calls it: cadre-core's `ControlDatabase.initialize`,
 * and `connectToExtension` — an extension's schema is the application's, and its checks bind the
 * party the way the control schema's do. It lives here, in the package both reach, so the two
 * cannot drift into separate definitions of one SQL function. Also exported for specs that build
 * their own `Database` around a copy of a bound constraint.
 */
export function registerPartyIdFunction(db: Database, partyId: string): void {
	db.registerFunction(createScalarFunction(
		{ name: 'party_id', numArgs: 0, flags: FunctionFlags.UTF8 | FunctionFlags.DETERMINISTIC, returnType: TEXT_RETURN },
		() => partyId,
	));
}
