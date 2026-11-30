-- 0080: a company outside Israel got the chart of accounts with Hebrew main names (name_he, which
-- lists, reports and documents show), so its accounts showed in Hebrew in English. The setup now
-- writes the English name there outside Israel; this fixes the companies set up before. Only
-- companies whose country is not Israel, only names with Hebrew letters, only where an English
-- name exists.
update ledger.account a set name_he = a.name_en
  from core.company c
 where c.id = a.company_id and c.country <> 'IL' and a.name_he ~ '[א-ת]' and coalesce(a.name_en, '') <> '';
