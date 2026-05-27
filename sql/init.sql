-- POC table: books, demonstrating two filtering patterns from one token.
--   type              scalar  -> filtered with `_in`           (value in list)
--   selling_locations array   -> filtered with `_has_keys_any` (lists overlap)
create table if not exists books (
  id                serial primary key,
  title             text  not null,
  type              text  not null,
  selling_locations jsonb not null   -- JSON array of region codes, e.g. ["US","EU"]
);

insert into books (title, type, selling_locations) values
  ('Dune',                     'fiction', '["US","EU"]'),
  ('Neuromancer',              'fiction', '["US"]'),
  ('Sapiens',                  'history', '["EU","ASIA"]'),
  ('Guns, Germs, and Steel',   'history', '["US","ASIA"]'),
  ('A Brief History of Time',  'science', '["EU"]'),
  ('The Selfish Gene',         'science', '["US","EU","ASIA"]');

-- GIN index so the jsonb overlap (`?|`) filter can use an index as data grows.
create index if not exists books_selling_locations_gin
  on books using gin (selling_locations);
