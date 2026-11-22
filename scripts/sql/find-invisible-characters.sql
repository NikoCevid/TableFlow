-- A-201 (3): finds stored text that holds a bidi control or an invisible
-- formatting character, the same set the validation now refuses
-- (INVISIBLE_FORMATTING_CHARACTER in packages/validation/src/primitives.ts):
--
--   U+061C, U+200B, U+200E-200F, U+202A-202E, U+2060-2064, U+2066-206F,
--   U+FEFF, U+FFF9-FFFB
--
-- READ ONLY: it changes nothing. Every text, varchar and jsonb column of the
-- public schema is searched (jsonb as its text form, so translated names are
-- included). Prints one row per column with a match: the table, the column,
-- how many rows match, and up to five ids of such rows (no text is printed).
-- An empty result means none were found.
--
-- Run it as a role that bypasses row-level security (the database owner of a
-- local or staging database, or a read-only auditor role with BYPASSRLS),
-- otherwise rows of other venues are not seen:
--
--   psql "$DATABASE_MIGRATION_URL" -f scripts/sql/find-invisible-characters.sql
--
-- The pattern is built with chr() so that this file itself carries none of
-- the characters.

\set ON_ERROR_STOP on

WITH pattern AS (
  SELECT '[' || chr(1564) || chr(8203) || chr(8206) || chr(8207)
             || chr(8234) || '-' || chr(8238)
             || chr(8288) || '-' || chr(8292)
             || chr(8294) || '-' || chr(8303)
             || chr(65279)
             || chr(65529) || '-' || chr(65531) || ']' AS re
),
text_columns AS (
  SELECT c.table_name, c.column_name,
         EXISTS (
           SELECT 1 FROM information_schema.columns AS k
            WHERE k.table_schema = 'public' AND k.table_name = c.table_name AND k.column_name = 'id'
         ) AS has_id
    FROM information_schema.columns AS c
    JOIN information_schema.tables AS t
      ON t.table_schema = c.table_schema AND t.table_name = c.table_name AND t.table_type = 'BASE TABLE'
   WHERE c.table_schema = 'public'
     AND c.data_type IN ('text', 'character varying', 'jsonb')
     AND c.table_name NOT LIKE '\_prisma%'
),
hits AS (
  SELECT tc.table_name, tc.column_name,
         (xpath('/row/n/text()', query_to_xml(format(
           'SELECT count(*) AS n FROM public.%I WHERE %I::text ~ %L',
           tc.table_name, tc.column_name, p.re), false, true, '')))[1]::text::bigint AS matching_rows,
         CASE WHEN tc.has_id THEN (xpath('/row/ids/text()', query_to_xml(format(
           'SELECT string_agg(id::text, '', '') AS ids FROM (SELECT id FROM public.%I WHERE %I::text ~ %L ORDER BY id LIMIT 5) AS s',
           tc.table_name, tc.column_name, p.re), false, true, '')))[1]::text END AS sample_ids
    FROM text_columns AS tc CROSS JOIN pattern AS p
)
SELECT table_name, column_name, matching_rows, sample_ids
  FROM hits
 WHERE matching_rows > 0
 ORDER BY table_name, column_name;
