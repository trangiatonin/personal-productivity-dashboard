# Supabase schema

`migrations/20261208000000_create_productivity_collections.sql` is the first schema migration. Apply it to a new Supabase project after the standard `auth` schema exists. It does not create or connect a client and has not been applied remotely.

## Record field mapping

The application validator (`js/core/validation.js`) is the field and nullability source because the Task 4.2 specification was not present in this repository. `id`, `createdAt`, and `updatedAt` map to the common `id`, `created_at`, and `updated_at` columns plus `id_is_number`. The migration maps each validator field using snake case. Nullable validator values use nullable columns; required values use `NOT NULL`. `habits.schedule` and `habits.target` are `jsonb` objects because their nested schemas are explicitly unspecified. Finance `categoryId` is retained as a typed nullable identifier, without a target collection or fabricated FK.

## IDs and timestamps

For finite JavaScript numeric IDs, the canonical text representation is JavaScript `Number.prototype.toString()` after normalizing `-0` to `0` (the validator's JSON-safe number normalization also maps `-0` to `0`). String IDs are preserved exactly after the validator's nonblank check. The composite key includes `id_is_number`, so numeric `1` and string `"1"` remain different. Numeric IDs are JavaScript IEEE-754 values: precision already lost before persistence cannot be recovered. The SQL checks numeric-looking IDs but cannot prove that text is the canonical ECMAScript rendering; callers must use the rule above.

`timestamptz` stores PostgreSQL microsecond precision. The validator accepts up to nine fractional timestamp digits, so sub-microsecond digits are not preserved by PostgreSQL. Calendar-only strings are stored as `date`.

## Integrity and security

The four declared collection relationships are same-user composite FKs with `ON DELETE RESTRICT`. Notes use a polymorphic trigger to validate same-user typed targets and prevent deleting a referenced target. The trigger functions are `SECURITY DEFINER`, use an empty search path, are owned by the migration role, and have execution revoked from client roles. Task parent FKs prevent missing parents and direct self-reference; multi-row cycles are not prevented. Detecting cycles safely under concurrent writes requires a serialized RPC/trigger design and was not justified for this initial schema.

Each table has RLS enabled and separate authenticated SELECT, INSERT, UPDATE, and DELETE policies scoped to `auth.uid()`. The migration grants authenticated table DML, with RLS controlling row access. No service role credential belongs in a frontend.

## Validation

Run the dependency-free structural checks with:

```powershell
node supabase/tests/schema-static-test.mjs
```

These checks inspect SQL structure only. PostgreSQL/Supabase local binaries were not available when this migration was authored, so the SQL has not been executed against a database. Task 4.2 should be supplied for a final schema cross-check before integrating a client.
