-- POC table: books, demonstrating three filtering patterns from one token.
--   tenant_id         scalar  -> filtered with `_eq`           (always enforced)
--   type              scalar  -> filtered with `_in`           (value in list)
--   selling_locations array   -> filtered with `_has_keys_any` (lists overlap)
--   billing_entity_id scalar  -> OPTIONAL filter (`_in`) that defaults to "all"
--
-- The billing filter is the realistic one: a user is either scoped to a set of
-- billing entities, or unscoped and sees every billing entity in their tenant.
-- See the `_or` escape hatch in hasura/metadata.json for how "unscoped = all"
-- is expressed. It relies on billing-entity ids and tenant ids never colliding
-- (`be_*` vs `tenant_*`), which we guarantee by convention below.
create table if not exists books (
  id                serial primary key,
  tenant_id         text  not null,            -- multi-tenant support, always enforced
  title             text  not null,
  type              text  not null,
  billing_entity_id text  not null,            -- the object's single owning billing entity
  deleted           text  default null,            -- soft delete, e.g. "2024-01-01T12:00:00Z"
  selling_locations jsonb not null   -- JSON array of region codes, e.g. ["US","EU"]
);

insert into books (tenant_id, title, type, billing_entity_id, selling_locations) values
  ('tenant_1', 'Dune',                     'fiction', 'be_1', '["US","EU"]'),
  ('tenant_1', 'Neuromancer',              'fiction', 'be_2', '["US"]'),
  ('tenant_2', 'Sapiens',                  'history', 'be_3', '["EU","ASIA"]'),
  ('tenant_2', 'Guns, Germs, and Steel',   'history', 'be_4', '["US","ASIA"]'),
  ('tenant_3', 'A Brief History of Time',  'science', 'be_5', '["EU"]'),
  ('tenant_3', 'The Selfish Gene',         'science', 'be_6', '["US","EU","ASIA"]');

-- GIN index so the jsonb overlap (`?|`) filter can use an index as data grows.
create index if not exists books_selling_locations_gin
  on books using gin (selling_locations);
