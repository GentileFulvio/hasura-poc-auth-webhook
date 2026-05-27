-- Minimal table for the POC: books, each with a `type` we filter on.
create table if not exists books (
  id    serial primary key,
  title text not null,
  type  text not null
);

insert into books (title, type) values
  ('Dune',                      'fiction'),
  ('Neuromancer',               'fiction'),
  ('Sapiens',                   'history'),
  ('Guns, Germs, and Steel',    'history'),
  ('A Brief History of Time',   'science'),
  ('The Selfish Gene',          'science');
