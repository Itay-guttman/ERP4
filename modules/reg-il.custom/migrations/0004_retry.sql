-- 0004: the background sender retries what did not get an answer (T41 finding 4).
-- New invoices as before, plus rows that ended in a transport error (network, 5xx, 401) and rows
-- stuck in 'sending' (a crash between the call and recording the answer). Gaps between tries grow
-- with the attempt count (10 minutes x attempts, at most 6 hours), up to 30 attempts; the legal
-- window is 14 days, after which the user decides.
create or replace function regil.pending_invoices()
returns table (company_id uuid, invoice_id uuid, created_by uuid)
language sql security definer set search_path = regil, ar, pg_temp as $$
  select i.company_id, i.id, i.created_by
    from ar.invoice i join regil.settings s on s.company_id = i.company_id
    left join regil.allocation a on a.invoice_id = i.id
   where s.enabled and i.issue_date >= s.enabled_on and i.doc_type = 'tax_invoice'
     and i.allocation_status in ('not_required', 'pending')
     and i.issue_date > current_date - 14
     and (a.invoice_id is null
          or (a.status in ('error', 'sending') and a.attempts < 30
              and a.updated_at < now() - least(interval '10 minutes' * greatest(a.attempts, 1), interval '6 hours')))
   order by i.created_at
   limit 50;
$$;
revoke all on function regil.pending_invoices() from public;
grant execute on function regil.pending_invoices() to erp4_app;
