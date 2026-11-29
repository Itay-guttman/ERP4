import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { command, read, today } from './finance.ts';
import { Table, Tabs, button, input, num } from './ui.tsx';

/** Inventory, purchase orders and sales orders (spec 6): the importer/distributor daily flow. */

interface Named {
  id: string;
  name_he: string;
  name_en: string;
}
type Item = Named & { sku: string; kind: string; uom: string };
type Warehouse = Named & { code: string };
type Party = Named & { code: string; currency: string };
interface OrderLine {
  line_id: string;
  doc_no: string;
  qty: string;
  unit_price: string;
  currency: string;
  item_id: string;
  warehouse_id: string;
  line_no: number;
}
type PoLine = OrderLine & {
  po_id: string;
  vendor_id: string;
  po_date: string;
  received: string;
  billed: string;
};
type SoLine = OrderLine & {
  so_id: string;
  customer_id: string;
  so_date: string;
  delivered: string;
  invoiced: string;
};

const LOOKUPS = ['items', 'warehouses', 'positions', 'valuation', 'boms', 'assemblies'];

function useLookups() {
  const { i18n } = useTranslation();
  const items = useQuery({ queryKey: ['items'], queryFn: () => read<Item[]>('/v1/inv/items') });
  const warehouses = useQuery({
    queryKey: ['warehouses'],
    queryFn: () => read<Warehouse[]>('/v1/inv/warehouses'),
  });
  const label = (n?: Named) => (n ? (i18n.language === 'he' ? n.name_he : n.name_en) : '');
  const itemName = (id: string) => {
    const it = items.data?.find((x) => x.id === id);
    return it ? `${it.sku} · ${label(it)}` : '';
  };
  const whName = (id: string) => label(warehouses.data?.find((x) => x.id === id));
  return { items: items.data ?? [], warehouses: warehouses.data ?? [], label, itemName, whName };
}

/** Runs a command once at a time and refreshes the given queries; shows the outcome. */
function useRunner(keys: string[]) {
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const run = async (fn: () => Promise<unknown>, ok: string) => {
    if (busy) return;
    setBusy(true);
    setMsg(null);
    try {
      await fn();
      setMsg(ok);
      for (const k of keys) void qc.invalidateQueries({ queryKey: [k] });
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const banner = msg ? (
    <div className="mb-4 rounded-md border border-line bg-panel px-3 py-2 text-[13px]">{msg}</div>
  ) : null;
  return { busy, run, banner };
}

const open = (a: string, b: string) => Math.max(0, Number(a) - Number(b));

function Select<T extends { id: string }>({
  value,
  onChange,
  options,
  placeholder,
  label,
}: {
  value: string;
  onChange: (v: string) => void;
  options: T[];
  placeholder: string;
  label: (o: T) => string;
}) {
  return (
    <select className={input} value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">{placeholder}</option>
      {options.map((o) => (
        <option key={o.id} value={o.id}>
          {label(o)}
        </option>
      ))}
    </select>
  );
}

export function InventoryPage() {
  const { t } = useTranslation();
  const [tab, setTab] = useState<'stock' | 'items' | 'warehouses' | 'assembly' | 'adjust'>('stock');
  const { items, warehouses, label, itemName, whName } = useLookups();
  const { busy, run, banner } = useRunner([...LOOKUPS, 'tb']);
  const positions = useQuery({
    queryKey: ['positions'],
    queryFn: () =>
      read<{ item_id: string; warehouse_id: string; qty: string; value: string }[]>(
        '/v1/inv/positions',
      ),
  });
  const val = useQuery({
    queryKey: ['valuation'],
    queryFn: () =>
      read<{ total: string; glBalance: string; difference: string }>('/v1/inv/valuation'),
  });
  const boms = useQuery({
    queryKey: ['boms'],
    queryFn: () =>
      read<{ kit_item_id: string; component_item_id: string; qty_per: string }[]>('/v1/inv/boms'),
  });
  const assemblies = useQuery({
    queryKey: ['assemblies'],
    queryFn: () =>
      read<
        {
          id: string;
          doc_no: string;
          kit_item_id: string;
          warehouse_id: string;
          qty: string;
          assembly_date: string;
          value_func: string;
        }[]
      >('/v1/inv/assemblies'),
  });
  const [item, setItem] = useState({ sku: '', nameHe: '', nameEn: '', kind: 'stock' });
  const [wh, setWh] = useState({ code: '', nameHe: '', nameEn: '' });
  const [bom, setBom] = useState<{
    kitItemId: string;
    lines: { itemId: string; qtyPer: string }[];
  }>({ kitItemId: '', lines: [] });
  const [comp, setComp] = useState({ itemId: '', qtyPer: '1' });
  const [asm, setAsm] = useState({ kitItemId: '', warehouseId: '', qty: '1', date: today() });
  const [adj, setAdj] = useState({
    itemId: '',
    warehouseId: '',
    direction: 'in',
    qty: '',
    unitCost: '',
    reason: '',
    date: today(),
  });
  const kits = items.filter((i) => i.kind === 'kit');
  const stocked = items.filter((i) => i.kind !== 'service');
  const itemLabel = (i: Item) => `${i.sku} · ${label(i)}`;

  return (
    <div className="mx-auto max-w-6xl px-8 py-7">
      <h1 className="mb-5 text-lg font-semibold tracking-tight">{t('ops.inventory')}</h1>
      <Tabs
        value={tab}
        onChange={setTab}
        items={[
          ['stock', t('ops.stock')],
          ['items', t('ops.items')],
          ['warehouses', t('ops.warehouses')],
          ['assembly', t('ops.assembly')],
          ['adjust', t('ops.adjust')],
        ]}
      />
      {banner}
      {tab === 'stock' && (
        <div className="flex flex-col gap-3">
          <Table
            cols={[t('ops.item'), t('ops.warehouse'), t('ops.qty'), t('ops.avg'), t('ops.value')]}
            rows={(positions.data ?? []).map((p) => [
              itemName(p.item_id),
              whName(p.warehouse_id),
              <bdi key="q">{Number(p.qty)}</bdi>,
              num(Number(p.value) / Number(p.qty)),
              num(p.value),
            ])}
          />
          {val.data && (
            <div className="flex gap-6 text-sm text-muted">
              <span>
                {t('ops.total')}: {num(val.data.total)}
              </span>
              <span>
                {t('ops.gl')}: {num(val.data.glBalance)}
              </span>
              <span className={Number(val.data.difference) === 0 ? '' : 'text-danger'}>
                {t('ops.diff')}: {num(val.data.difference)}
              </span>
            </div>
          )}
        </div>
      )}
      {tab === 'items' && (
        <div className="flex flex-col gap-4">
          <div className="flex flex-wrap items-end gap-2 rounded-lg border border-line bg-panel p-3">
            <input
              className={input}
              dir="ltr"
              placeholder={t('ops.sku')}
              value={item.sku}
              onChange={(e) => setItem({ ...item, sku: e.target.value })}
            />
            <input
              className={input}
              placeholder={t('ops.nameHe')}
              value={item.nameHe}
              onChange={(e) => setItem({ ...item, nameHe: e.target.value })}
            />
            <input
              className={input}
              dir="ltr"
              placeholder={t('ops.nameEn')}
              value={item.nameEn}
              onChange={(e) => setItem({ ...item, nameEn: e.target.value })}
            />
            <select
              className={input}
              value={item.kind}
              onChange={(e) => setItem({ ...item, kind: e.target.value })}
            >
              <option value="stock">{t('ops.kind.stock')}</option>
              <option value="kit">{t('ops.kind.kit')}</option>
              <option value="service">{t('ops.kind.service')}</option>
            </select>
            <button
              type="button"
              className={button}
              disabled={busy || !item.sku || !item.nameHe}
              onClick={() =>
                void run(
                  () => command('inv.createItem', { ...item, nameEn: item.nameEn || item.nameHe }),
                  t('ops.done'),
                )
              }
            >
              {t('ops.newItem')}
            </button>
          </div>
          <Table
            cols={[t('ops.sku'), t('ops.item'), t('ops.kind')]}
            rows={items.map((i) => [
              <bdi key="s">{i.sku}</bdi>,
              label(i),
              t(
                i.kind === 'kit'
                  ? 'ops.kind.kit'
                  : i.kind === 'service'
                    ? 'ops.kind.service'
                    : 'ops.kind.stock',
              ),
            ])}
          />
        </div>
      )}
      {tab === 'warehouses' && (
        <div className="flex flex-col gap-4">
          <div className="flex flex-wrap items-end gap-2 rounded-lg border border-line bg-panel p-3">
            <input
              className={input}
              dir="ltr"
              placeholder={t('ops.code')}
              value={wh.code}
              onChange={(e) => setWh({ ...wh, code: e.target.value })}
            />
            <input
              className={input}
              placeholder={t('ops.nameHe')}
              value={wh.nameHe}
              onChange={(e) => setWh({ ...wh, nameHe: e.target.value })}
            />
            <input
              className={input}
              dir="ltr"
              placeholder={t('ops.nameEn')}
              value={wh.nameEn}
              onChange={(e) => setWh({ ...wh, nameEn: e.target.value })}
            />
            <button
              type="button"
              className={button}
              disabled={busy || !wh.code || !wh.nameHe}
              onClick={() =>
                void run(
                  () => command('inv.createWarehouse', { ...wh, nameEn: wh.nameEn || wh.nameHe }),
                  t('ops.done'),
                )
              }
            >
              {t('ops.newWarehouse')}
            </button>
          </div>
          <Table
            cols={[t('ops.code'), t('ops.warehouse')]}
            rows={warehouses.map((w) => [<bdi key="c">{w.code}</bdi>, label(w)])}
          />
        </div>
      )}
      {tab === 'assembly' && (
        <div className="flex flex-col gap-4">
          <div className="flex flex-col gap-2 rounded-lg border border-line bg-panel p-3">
            <div className="text-sm font-medium">{t('ops.bom')}</div>
            <div className="flex flex-wrap items-end gap-2">
              <Select
                value={bom.kitItemId}
                onChange={(v) =>
                  setBom({
                    kitItemId: v,
                    lines: (boms.data ?? [])
                      .filter((b) => b.kit_item_id === v)
                      .map((b) => ({
                        itemId: b.component_item_id,
                        qtyPer: String(Number(b.qty_per)),
                      })),
                  })
                }
                options={kits}
                placeholder={t('ops.kit')}
                label={itemLabel}
              />
              <Select
                value={comp.itemId}
                onChange={(v) => setComp({ ...comp, itemId: v })}
                options={stocked.filter((i) => i.id !== bom.kitItemId)}
                placeholder={t('ops.component')}
                label={itemLabel}
              />
              <input
                className={`${input} w-24`}
                dir="ltr"
                placeholder={t('ops.qtyPer')}
                value={comp.qtyPer}
                onChange={(e) => setComp({ ...comp, qtyPer: e.target.value })}
              />
              <button
                type="button"
                className="h-8 rounded-md border border-input px-3 text-[13px] hover:bg-hover disabled:opacity-30"
                disabled={!comp.itemId || !comp.qtyPer}
                onClick={() => {
                  setBom({
                    ...bom,
                    lines: [...bom.lines.filter((l) => l.itemId !== comp.itemId), comp],
                  });
                  setComp({ itemId: '', qtyPer: '1' });
                }}
              >
                {t('ops.addLine')}
              </button>
              <button
                type="button"
                className={button}
                disabled={busy || !bom.kitItemId || !bom.lines.length}
                onClick={() =>
                  void run(
                    () =>
                      command('inv.setBom', { kitItemId: bom.kitItemId, components: bom.lines }),
                    t('ops.done'),
                  )
                }
              >
                {t('ops.saveBom')}
              </button>
            </div>
            {bom.lines.length > 0 && (
              <Table
                cols={[t('ops.component'), t('ops.qtyPer')]}
                rows={bom.lines.map((l) => [itemName(l.itemId), <bdi key="q">{l.qtyPer}</bdi>])}
              />
            )}
          </div>
          <div className="flex flex-wrap items-end gap-2 rounded-lg border border-line bg-panel p-3">
            <Select
              value={asm.kitItemId}
              onChange={(v) => setAsm({ ...asm, kitItemId: v })}
              options={kits}
              placeholder={t('ops.kit')}
              label={itemLabel}
            />
            <Select
              value={asm.warehouseId}
              onChange={(v) => setAsm({ ...asm, warehouseId: v })}
              options={warehouses}
              placeholder={t('ops.warehouse')}
              label={label}
            />
            <input
              className={`${input} w-24`}
              dir="ltr"
              placeholder={t('ops.qty')}
              value={asm.qty}
              onChange={(e) => setAsm({ ...asm, qty: e.target.value })}
            />
            <input
              type="date"
              className={input}
              value={asm.date}
              onChange={(e) => setAsm({ ...asm, date: e.target.value })}
            />
            <button
              type="button"
              className={button}
              disabled={busy || !asm.kitItemId || !asm.warehouseId || !asm.qty}
              onClick={() => void run(() => command('inv.assemble', asm), t('ops.done'))}
            >
              {t('ops.assemble')}
            </button>
          </div>
          <Table
            cols={[
              t('ops.docNo'),
              t('ops.date'),
              t('ops.kit'),
              t('ops.warehouse'),
              t('ops.qty'),
              t('ops.value'),
            ]}
            rows={(assemblies.data ?? []).map((a) => [
              <bdi key="n">{a.doc_no}</bdi>,
              <bdi key="d">{a.assembly_date}</bdi>,
              itemName(a.kit_item_id),
              whName(a.warehouse_id),
              <bdi key="q">{Number(a.qty)}</bdi>,
              num(a.value_func),
            ])}
          />
        </div>
      )}
      {tab === 'adjust' && (
        <div className="flex flex-wrap items-end gap-2 rounded-lg border border-line bg-panel p-3">
          <Select
            value={adj.itemId}
            onChange={(v) => setAdj({ ...adj, itemId: v })}
            options={stocked}
            placeholder={t('ops.item')}
            label={itemLabel}
          />
          <Select
            value={adj.warehouseId}
            onChange={(v) => setAdj({ ...adj, warehouseId: v })}
            options={warehouses}
            placeholder={t('ops.warehouse')}
            label={label}
          />
          <select
            className={input}
            value={adj.direction}
            onChange={(e) => setAdj({ ...adj, direction: e.target.value })}
          >
            <option value="in">{t('ops.in')}</option>
            <option value="out">{t('ops.out')}</option>
          </select>
          <input
            className={`${input} w-24`}
            dir="ltr"
            placeholder={t('ops.qty')}
            value={adj.qty}
            onChange={(e) => setAdj({ ...adj, qty: e.target.value })}
          />
          {adj.direction === 'in' && (
            <input
              className={`${input} w-28`}
              dir="ltr"
              placeholder={t('ops.unitCost')}
              value={adj.unitCost}
              onChange={(e) => setAdj({ ...adj, unitCost: e.target.value })}
            />
          )}
          <input
            className={input}
            placeholder={t('ops.reason')}
            value={adj.reason}
            onChange={(e) => setAdj({ ...adj, reason: e.target.value })}
          />
          <input
            type="date"
            className={input}
            value={adj.date}
            onChange={(e) => setAdj({ ...adj, date: e.target.value })}
          />
          <button
            type="button"
            className={button}
            disabled={busy || !adj.itemId || !adj.warehouseId || !adj.qty || !adj.reason}
            onClick={() => {
              const { unitCost, ...rest } = adj;
              void run(
                () => command('inv.adjust', adj.direction === 'in' ? { ...rest, unitCost } : rest),
                t('ops.done'),
              );
            }}
          >
            {t('ops.adjust')}
          </button>
        </div>
      )}
    </div>
  );
}

/** Purchase orders: create, receive the rest, match a vendor bill, apply landed cost. */
export function PurchaseOrders() {
  const { t } = useTranslation();
  const { items, warehouses, label, itemName } = useLookups();
  const { busy, run, banner } = useRunner(['po', 'receipts', 'bills', 'tb', ...LOOKUPS]);
  const vendors = useQuery({
    queryKey: ['vendors'],
    queryFn: () => read<Party[]>('/v1/ap/vendors'),
  });
  const accounts = useQuery({
    queryKey: ['accounts'],
    queryFn: () => read<(Named & { code: string })[]>('/v1/ledger/accounts'),
  });
  const lines = useQuery({ queryKey: ['po'], queryFn: () => read<PoLine[]>('/v1/purch/orders') });
  const receipts = useQuery({
    queryKey: ['receipts'],
    queryFn: () =>
      read<{ id: string; doc_no: string; receipt_date: string; value: string }[]>(
        '/v1/purch/receipts',
      ),
  });
  const vendorName = (id: string) => label(vendors.data?.find((v) => v.id === id));
  const [po, setPo] = useState({ vendorId: '', poDate: today() });
  const [poLines, setPoLines] = useState<
    { itemId: string; warehouseId: string; qty: string; unitPrice: string }[]
  >([]);
  const [line, setLine] = useState({ itemId: '', warehouseId: '', qty: '', unitPrice: '' });
  const [bill, setBill] = useState({
    poLineId: '',
    vendorInvoiceNo: '',
    allocationNumber: '',
    qty: '',
    unitPrice: '',
    billDate: today(),
  });
  const [lc, setLc] = useState<{
    receiptIds: string[];
    amount: string;
    clearingAccountId: string;
    costDate: string;
  }>({ receiptIds: [], amount: '', clearingAccountId: '', costDate: today() });
  const stocked = items.filter((i) => i.kind !== 'service');
  const billLine = lines.data?.find((l) => l.line_id === bill.poLineId);

  return (
    <div className="flex flex-col gap-4">
      {banner}
      <div className="flex flex-col gap-2 rounded-lg border border-line bg-panel p-3">
        <div className="text-sm font-medium">{t('ops.newPO')}</div>
        <div className="flex flex-wrap items-end gap-2">
          <Select
            value={po.vendorId}
            onChange={(v) => setPo({ ...po, vendorId: v })}
            options={vendors.data ?? []}
            placeholder={t('ops.vendor')}
            label={label}
          />
          <input
            type="date"
            className={input}
            value={po.poDate}
            onChange={(e) => setPo({ ...po, poDate: e.target.value })}
          />
        </div>
        <div className="flex flex-wrap items-end gap-2">
          <Select
            value={line.itemId}
            onChange={(v) => setLine({ ...line, itemId: v })}
            options={stocked}
            placeholder={t('ops.item')}
            label={(i) => `${i.sku} · ${label(i)}`}
          />
          <Select
            value={line.warehouseId}
            onChange={(v) => setLine({ ...line, warehouseId: v })}
            options={warehouses}
            placeholder={t('ops.warehouse')}
            label={label}
          />
          <input
            className={`${input} w-20`}
            dir="ltr"
            placeholder={t('ops.qty')}
            value={line.qty}
            onChange={(e) => setLine({ ...line, qty: e.target.value })}
          />
          <input
            className={`${input} w-28`}
            dir="ltr"
            placeholder={t('ops.price')}
            value={line.unitPrice}
            onChange={(e) => setLine({ ...line, unitPrice: e.target.value })}
          />
          <button
            type="button"
            className="h-8 rounded-md border border-input px-3 text-[13px] hover:bg-hover disabled:opacity-30"
            disabled={!line.itemId || !line.warehouseId || !line.qty || !line.unitPrice}
            onClick={() => {
              setPoLines([...poLines, line]);
              setLine({ itemId: '', warehouseId: line.warehouseId, qty: '', unitPrice: '' });
            }}
          >
            {t('ops.addLine')}
          </button>
          <button
            type="button"
            className={button}
            disabled={busy || !po.vendorId || !poLines.length}
            onClick={() => {
              const v = vendors.data?.find((x) => x.id === po.vendorId);
              void run(async () => {
                await command('purch.createPO', {
                  ...po,
                  currency: v?.currency ?? 'ILS',
                  lines: poLines,
                });
                setPoLines([]);
              }, t('ops.done'));
            }}
          >
            {t('ops.create')}
          </button>
        </div>
        {poLines.length > 0 && (
          <Table
            cols={[t('ops.item'), t('ops.qty'), t('ops.price')]}
            rows={poLines.map((l) => [
              itemName(l.itemId),
              <bdi key="q">{l.qty}</bdi>,
              num(l.unitPrice),
            ])}
          />
        )}
      </div>
      <Table
        cols={[
          t('ops.docNo'),
          t('ops.date'),
          t('ops.vendor'),
          t('ops.item'),
          t('ops.ordered'),
          t('ops.received'),
          t('ops.billed'),
          '',
        ]}
        rows={(lines.data ?? []).map((l) => [
          <bdi key="n">{l.doc_no}</bdi>,
          <bdi key="d">{l.po_date}</bdi>,
          vendorName(l.vendor_id),
          itemName(l.item_id),
          <bdi key="o">{Number(l.qty)}</bdi>,
          <bdi key="r">{Number(l.received)}</bdi>,
          <bdi key="b">{Number(l.billed)}</bdi>,
          open(l.qty, l.received) > 0 ? (
            <button
              key="a"
              type="button"
              className="text-sm text-brand disabled:opacity-40"
              disabled={busy}
              onClick={() =>
                void run(
                  () =>
                    command('purch.receiveGoods', {
                      poId: l.po_id,
                      receiptDate: today(),
                      lines: [{ poLineId: l.line_id, qty: String(open(l.qty, l.received)) }],
                    }),
                  t('ops.done'),
                )
              }
            >
              {t('ops.receive')}
            </button>
          ) : (
            ''
          ),
        ])}
      />
      <div className="flex flex-col gap-2 rounded-lg border border-line bg-panel p-3">
        <div className="text-sm font-medium">{t('ops.billMatch')}</div>
        <div className="flex flex-wrap items-end gap-2">
          <select
            className={input}
            value={bill.poLineId}
            onChange={(e) => {
              const l = lines.data?.find((x) => x.line_id === e.target.value);
              setBill({
                ...bill,
                poLineId: e.target.value,
                qty: l ? String(open(l.received, l.billed)) : '',
                unitPrice: l ? String(Number(l.unit_price)) : '',
              });
            }}
          >
            <option value="">{t('ops.purchaseOrders')}</option>
            {(lines.data ?? [])
              .filter((l) => open(l.received, l.billed) > 0)
              .map((l) => (
                <option key={l.line_id} value={l.line_id}>
                  {`${l.doc_no}/${l.line_no} · ${itemName(l.item_id)}`}
                </option>
              ))}
          </select>
          <input
            className={input}
            dir="ltr"
            placeholder={t('ops.invoiceNo')}
            value={bill.vendorInvoiceNo}
            onChange={(e) => setBill({ ...bill, vendorInvoiceNo: e.target.value })}
          />
          <input
            className={input}
            dir="ltr"
            placeholder={t('ops.allocation')}
            value={bill.allocationNumber}
            onChange={(e) => setBill({ ...bill, allocationNumber: e.target.value })}
          />
          <input
            className={`${input} w-20`}
            dir="ltr"
            placeholder={t('ops.qty')}
            value={bill.qty}
            onChange={(e) => setBill({ ...bill, qty: e.target.value })}
          />
          <input
            className={`${input} w-28`}
            dir="ltr"
            placeholder={t('ops.price')}
            value={bill.unitPrice}
            onChange={(e) => setBill({ ...bill, unitPrice: e.target.value })}
          />
          <input
            type="date"
            className={input}
            value={bill.billDate}
            onChange={(e) => setBill({ ...bill, billDate: e.target.value })}
          />
          <button
            type="button"
            className={button}
            disabled={busy || !billLine || !bill.vendorInvoiceNo || !bill.qty}
            onClick={() =>
              billLine &&
              void run(
                () =>
                  command('purch.matchBill', {
                    vendorId: billLine.vendor_id,
                    vendorInvoiceNo: bill.vendorInvoiceNo,
                    billDate: bill.billDate,
                    ...(bill.allocationNumber ? { allocationNumber: bill.allocationNumber } : {}),
                    matches: [
                      { poLineId: bill.poLineId, qty: bill.qty, unitPrice: bill.unitPrice },
                    ],
                  }),
                t('ops.done'),
              )
            }
          >
            {t('ops.match')}
          </button>
        </div>
      </div>
      <div className="flex flex-col gap-2 rounded-lg border border-line bg-panel p-3">
        <div className="text-sm font-medium">{t('ops.landedCost')}</div>
        <div className="flex flex-wrap gap-3 text-sm">
          {(receipts.data ?? []).slice(0, 30).map((r) => (
            <label key={r.id} className="flex items-center gap-1">
              <input
                type="checkbox"
                checked={lc.receiptIds.includes(r.id)}
                onChange={(e) =>
                  setLc({
                    ...lc,
                    receiptIds: e.target.checked
                      ? [...lc.receiptIds, r.id]
                      : lc.receiptIds.filter((x) => x !== r.id),
                  })
                }
              />
              <bdi>
                {r.doc_no} · {r.receipt_date}
              </bdi>
              {num(r.value)}
            </label>
          ))}
        </div>
        <div className="flex flex-wrap items-end gap-2">
          <input
            className={`${input} w-28`}
            dir="ltr"
            placeholder={t('ops.amount')}
            value={lc.amount}
            onChange={(e) => setLc({ ...lc, amount: e.target.value })}
          />
          <Select
            value={lc.clearingAccountId}
            onChange={(v) => setLc({ ...lc, clearingAccountId: v })}
            options={accounts.data ?? []}
            placeholder={t('ops.clearing')}
            label={(a) => `${a.code} · ${label(a)}`}
          />
          <input
            type="date"
            className={input}
            value={lc.costDate}
            onChange={(e) => setLc({ ...lc, costDate: e.target.value })}
          />
          <button
            type="button"
            className={button}
            disabled={busy || !lc.receiptIds.length || !lc.amount || !lc.clearingAccountId}
            onClick={() =>
              void run(async () => {
                const r = await command<{ toInventory: string; toCogs: string }>(
                  'purch.applyLandedCost',
                  lc,
                );
                setLc({ ...lc, receiptIds: [], amount: '' });
                return r;
              }, t('ops.done'))
            }
          >
            {t('ops.apply')}
          </button>
        </div>
      </div>
    </div>
  );
}

/** Sales orders: create, deliver the rest, invoice what was delivered. */
export function SalesOrders() {
  const { t } = useTranslation();
  const { items, warehouses, label, itemName } = useLookups();
  const { busy, run, banner } = useRunner(['so', 'invoices', 'ar-aging', 'tb', ...LOOKUPS]);
  const customers = useQuery({
    queryKey: ['customers'],
    queryFn: () => read<Party[]>('/v1/ar/customers'),
  });
  const lines = useQuery({ queryKey: ['so'], queryFn: () => read<SoLine[]>('/v1/sales/orders') });
  const customerName = (id: string) => label(customers.data?.find((c) => c.id === id));
  const [so, setSo] = useState({ customerId: '', soDate: today() });
  const [soLines, setSoLines] = useState<
    { itemId: string; warehouseId: string; qty: string; unitPrice: string }[]
  >([]);
  const [line, setLine] = useState({ itemId: '', warehouseId: '', qty: '', unitPrice: '' });
  const sellable = items.filter((i) => i.kind !== 'service');

  return (
    <div className="flex flex-col gap-4">
      {banner}
      <div className="flex flex-col gap-2 rounded-lg border border-line bg-panel p-3">
        <div className="text-sm font-medium">{t('ops.newSO')}</div>
        <div className="flex flex-wrap items-end gap-2">
          <Select
            value={so.customerId}
            onChange={(v) => setSo({ ...so, customerId: v })}
            options={customers.data ?? []}
            placeholder={t('ops.customer')}
            label={label}
          />
          <input
            type="date"
            className={input}
            value={so.soDate}
            onChange={(e) => setSo({ ...so, soDate: e.target.value })}
          />
        </div>
        <div className="flex flex-wrap items-end gap-2">
          <Select
            value={line.itemId}
            onChange={(v) => setLine({ ...line, itemId: v })}
            options={sellable}
            placeholder={t('ops.item')}
            label={(i) => `${i.sku} · ${label(i)}`}
          />
          <Select
            value={line.warehouseId}
            onChange={(v) => setLine({ ...line, warehouseId: v })}
            options={warehouses}
            placeholder={t('ops.warehouse')}
            label={label}
          />
          <input
            className={`${input} w-20`}
            dir="ltr"
            placeholder={t('ops.qty')}
            value={line.qty}
            onChange={(e) => setLine({ ...line, qty: e.target.value })}
          />
          <input
            className={`${input} w-28`}
            dir="ltr"
            placeholder={t('ops.price')}
            value={line.unitPrice}
            onChange={(e) => setLine({ ...line, unitPrice: e.target.value })}
          />
          <button
            type="button"
            className="h-8 rounded-md border border-input px-3 text-[13px] hover:bg-hover disabled:opacity-30"
            disabled={!line.itemId || !line.warehouseId || !line.qty || !line.unitPrice}
            onClick={() => {
              setSoLines([...soLines, line]);
              setLine({ itemId: '', warehouseId: line.warehouseId, qty: '', unitPrice: '' });
            }}
          >
            {t('ops.addLine')}
          </button>
          <button
            type="button"
            className={button}
            disabled={busy || !so.customerId || !soLines.length}
            onClick={() =>
              void run(async () => {
                await command('sales.createSO', { ...so, lines: soLines });
                setSoLines([]);
              }, t('ops.done'))
            }
          >
            {t('ops.create')}
          </button>
        </div>
        {soLines.length > 0 && (
          <Table
            cols={[t('ops.item'), t('ops.qty'), t('ops.price')]}
            rows={soLines.map((l) => [
              itemName(l.itemId),
              <bdi key="q">{l.qty}</bdi>,
              num(l.unitPrice),
            ])}
          />
        )}
      </div>
      <Table
        cols={[
          t('ops.docNo'),
          t('ops.date'),
          t('ops.customer'),
          t('ops.item'),
          t('ops.ordered'),
          t('ops.delivered'),
          t('ops.invoiced'),
          '',
        ]}
        rows={(lines.data ?? []).map((l) => [
          <bdi key="n">{l.doc_no}</bdi>,
          <bdi key="d">{l.so_date}</bdi>,
          customerName(l.customer_id),
          itemName(l.item_id),
          <bdi key="o">{Number(l.qty)}</bdi>,
          <bdi key="r">{Number(l.delivered)}</bdi>,
          <bdi key="i">{Number(l.invoiced)}</bdi>,
          <span key="a" className="flex gap-3">
            {open(l.qty, l.delivered) > 0 && (
              <button
                type="button"
                className="text-sm text-brand disabled:opacity-40"
                disabled={busy}
                onClick={() =>
                  void run(
                    () =>
                      command('sales.deliver', {
                        soId: l.so_id,
                        deliveryDate: today(),
                        lines: [{ soLineId: l.line_id, qty: String(open(l.qty, l.delivered)) }],
                      }),
                    t('ops.done'),
                  )
                }
              >
                {t('ops.deliver')}
              </button>
            )}
            {open(l.delivered, l.invoiced) > 0 && (
              <button
                type="button"
                className="text-sm text-brand disabled:opacity-40"
                disabled={busy}
                onClick={() =>
                  void run(
                    () =>
                      command('sales.invoiceDeliveries', {
                        issueDate: today(),
                        lines: [
                          { soLineId: l.line_id, qty: String(open(l.delivered, l.invoiced)) },
                        ],
                      }),
                    t('ops.done'),
                  )
                }
              >
                {t('ops.invoice')}
              </button>
            )}
          </span>,
        ])}
      />
    </div>
  );
}
