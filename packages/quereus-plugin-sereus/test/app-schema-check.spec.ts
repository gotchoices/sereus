import { describe, it, expect } from 'vitest';
import { checkAppSchema } from '../src/app-schema.js';

/**
 * `checkAppSchema` is the pre-flight an sApp claim of an already-tracked strand runs before
 * anything changes (cadre-core's `StrandInstanceManager.attachSApp`), and it declares the schema on
 * a throwaway database that registers no plugin. So every column type an app schema may legally
 * name has to be registered there by hand, or a schema the strand would have accepted is refused
 * with a permanent-looking `AppSchemaRefusedError` — and `blobref` was, until
 * `registerAppSchemaTypes`.
 *
 * Quereus's type registry is process-global, so this case only has teeth in a process that has
 * composed no strand. That is the condition it covers (a claim made before any strand's database is
 * built — one waiting for a seed peer), and vitest's per-file isolation is what keeps it.
 */
describe('checkAppSchema', () => {
	it('accepts a blobref column', async () => {
		await expect(checkAppSchema({
			schema: 'table Attachment (Id text primary key, Content blobref null);',
			schemaVersion: 1,
		})).resolves.toBeUndefined();
	});
});
