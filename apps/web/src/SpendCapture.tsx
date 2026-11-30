import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Plug, UploadCloud } from 'lucide-react';
import { loadIdentity } from './api.ts';
import { command, read } from './finance.ts';

/**
 * The top of the Spend apps: what waits in each stage, and (AP, Expense) a drop zone. Each file is
 * archived as it is (POST /v1/spend/files) and then read by the company's AI (apinv.capture or
 * exp.scan), the same commands an Engini inbox or card-feed flow calls.
 */

const TYPES = ['application/pdf', 'image/png', 'image/jpeg', 'image/webp', 'image/gif'];
const MAX = 10 * 1024 * 1024;

interface Inbox {
  invoices_to_review: number;
  invoices_to_approve: number;
  invoices_to_post: number;
  invoices_to_pay: number;
  requests_to_approve: number;
  reports_to_approve: number;
  reports_to_reimburse: number;
}

async function upload(file: File, kind: 'invoice' | 'receipt'): Promise<string> {
  const id = await loadIdentity();
  const qs = new URLSearchParams({ companyId: id.companyId, name: file.name.slice(0, 200), kind });
  const r = await fetch(`/v1/spend/files?${qs.toString()}`, {
    method: 'POST',
    headers: {
      'content-type': file.type,
      'x-erp4-user': id.userId,
      'x-erp4-companies': id.companyIds.join(','),
      'idempotency-key': crypto.randomUUID(),
    },
    body: file,
  });
  const body = (await r.json().catch(() => ({}))) as {
    result?: { id: string };
    message?: string;
    error?: string;
  };
  if (!r.ok || !body.result) throw new Error(body.message ?? body.error ?? r.statusText);
  return body.result.id;
}

export function SpendTop({ moduleKey }: { moduleKey: string }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const inbox = useQuery({
    queryKey: ['spend-inbox'],
    queryFn: () => read<Inbox>('/v1/spend/inbox'),
  });
  const [busy, setBusy] = useState(0);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [over, setOver] = useState(false);
  const pick = useRef<HTMLInputElement>(null);
  const kind = moduleKey === 'apinv' ? 'invoice' : moduleKey === 'exp' ? 'receipt' : null;
  const i = inbox.data;
  const chips: [string, number | undefined][] =
    moduleKey === 'apinv'
      ? [
          [t('spend.inbox.review'), i?.invoices_to_review],
          [t('spend.inbox.approve'), i?.invoices_to_approve],
          [t('spend.inbox.post'), i?.invoices_to_post],
          [t('spend.inbox.pay'), i?.invoices_to_pay],
        ]
      : moduleKey === 'exp'
        ? [
            [t('spend.inbox.reports'), i?.reports_to_approve],
            [t('spend.inbox.reimburse'), i?.reports_to_reimburse],
          ]
        : moduleKey === 'proc'
          ? [[t('spend.inbox.requests'), i?.requests_to_approve]]
          : [
              [t('spend.inbox.requests'), i?.requests_to_approve],
              [`${t('nav.apinv')}: ${t('spend.inbox.approve')}`, i?.invoices_to_approve],
              [t('spend.inbox.reports'), i?.reports_to_approve],
            ];

  const take = async (files: File[]) => {
    if (!kind || !files.length) return;
    const errors: string[] = [];
    const ok = files.filter((f) => {
      if (!TYPES.includes(f.type)) errors.push(t('spend.drop.type', { name: f.name }));
      else if (f.size > MAX) errors.push(t('spend.drop.tooBig', { name: f.name }));
      else return true;
      return false;
    });
    setMsg(null);
    setBusy(ok.length);
    let done = 0;
    // A few at a time: each one is an AI read.
    const queue = [...ok];
    const worker = async () => {
      for (let f = queue.shift(); f; f = queue.shift()) {
        try {
          const fileId = await upload(f, kind);
          await command(kind === 'invoice' ? 'apinv.capture' : 'exp.scan', {
            fileId,
            ...(kind === 'invoice' ? { source: 'upload' } : {}),
          });
          done++;
        } catch (err) {
          errors.push(`${f.name}: ${(err as Error).message}`);
        }
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    setBusy(0);
    setMsg({
      ok: errors.length === 0,
      text: [t('spend.drop.done', { ok: done, n: files.length }), ...errors].join(' · '),
    });
    await qc.invalidateQueries();
  };

  return (
    <div className="mb-4 flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2 text-[13px]">
        {chips.map(([label, count]) => (
          <span
            key={label}
            className="flex items-center gap-1.5 rounded-full border border-line bg-panel px-3 py-1"
          >
            <bdi className="font-semibold tabular-nums">{count ?? '·'}</bdi>
            <span className="text-muted">{label}</span>
          </span>
        ))}
        <span className="ms-auto flex items-center gap-1.5 text-[12px] text-muted">
          <Plug size={12} /> {t('spend.engini')}
        </span>
      </div>
      {kind && (
        <div
          role="button"
          tabIndex={0}
          onClick={() => pick.current?.click()}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') pick.current?.click();
          }}
          onDragOver={(e) => {
            e.preventDefault();
            setOver(true);
          }}
          onDragLeave={() => setOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            setOver(false);
            void take([...e.dataTransfer.files]);
          }}
          className={`flex cursor-pointer items-center gap-3 rounded-lg border border-dashed px-4 py-4 text-[13px] transition-colors ${
            over ? 'border-accent bg-accent/10' : 'border-line bg-panel hover:bg-hover'
          }`}
        >
          <UploadCloud size={20} className="text-accent" />
          <span className="flex-1">
            {busy
              ? t('spend.drop.reading', { n: busy })
              : t(kind === 'invoice' ? 'spend.drop.invoices' : 'spend.drop.receipts')}
          </span>
          <span className="rounded-md border border-line px-2.5 py-1">{t('spend.drop.pick')}</span>
          <input
            ref={pick}
            type="file"
            multiple
            accept={TYPES.join(',')}
            className="hidden"
            onChange={(e) => {
              void take([...(e.target.files ?? [])]);
              e.target.value = '';
            }}
          />
        </div>
      )}
      {msg && (
        <div
          className={`rounded-md border border-line px-3 py-2 text-[13px] ${msg.ok ? 'text-success' : 'text-danger'}`}
        >
          {msg.text}
        </div>
      )}
    </div>
  );
}
