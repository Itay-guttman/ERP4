-- 0078: English demo companies loaded before this release wrote the Hebrew name into the main name
-- (name_he, which lists and documents show), so customers, vendors, items and the warehouse showed
-- in Hebrew in an English demo. The loader now writes the demo's language there; this fixes the
-- demo companies already loaded. Only demo companies whose language is English, only names that
-- contain Hebrew letters, and only where an English name exists.

update ar.customer t set name_he = t.name_en
  from core.company c
 where c.id = t.company_id and c.demo = 'en' and t.name_he ~ '[א-ת]' and coalesce(t.name_en, '') <> '';

update ap.vendor t set name_he = t.name_en
  from core.company c
 where c.id = t.company_id and c.demo = 'en' and t.name_he ~ '[א-ת]' and coalesce(t.name_en, '') <> '';

update inv.item t set name_he = t.name_en
  from core.company c
 where c.id = t.company_id and c.demo = 'en' and t.name_he ~ '[א-ת]' and coalesce(t.name_en, '') <> '';

update inv.warehouse t set name_he = t.name_en
  from core.company c
 where c.id = t.company_id and c.demo = 'en' and t.name_he ~ '[א-ת]' and coalesce(t.name_en, '') <> '';
