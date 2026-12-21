import { useEffect, useMemo, useState } from 'react';
import type { MenuItem } from '../../hooks/useMenu';
import { ALLERGEN_MAP } from '../../constants/allergens';
import { useMenuTranslations } from '../../hooks/useMenuTranslations';

// ============================================================
// Look up -- the "a guest just stopped me" sheet.
//
// It opens ON TOP of whatever the server was doing and changes nothing underneath:
// closing it puts them back exactly where they were, half-built order and all.
//   Tables: what a table ordered, what the kitchen has finished, how long they've
//           waited, the total, and who did what on it.
//   Menu:   search anything -> description, ingredients, allergens, price, 86 status.
// ============================================================

interface OrderItem { id: number; item_name: string; variant_name?: string; quantity: number; item_price: number; notes?: string; is_done: number; menu_item_id?: number }
interface Order { id: number; order_number: string; table_number: string; status: string; closed: number; created_at: string; order_type?: string; customer_name?: string; needs_approval?: number; items: OrderItem[] }
interface Activity { id: number; at: string; employee_name: string; label: string; detail: string }

interface Props {
  initialTab: 'tables' | 'menu';
  items: MenuItem[];
  currency: string;
  draftTables: Set<string>;
  onClose: () => void;
}

const minutesSince = (iso: string) => {
  const t = new Date(iso.includes('T') ? iso : iso.replace(' ', 'T')).getTime();
  return Math.max(0, Math.floor((Date.now() - t) / 60000));
};
const clock = (at: string) => {
  const d = new Date(at.replace(' ', 'T'));
  return isNaN(d.getTime()) ? at : d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
};

export default function LookupSheet({ initialTab, items, currency, draftTables, onClose }: Props) {
  const [tab, setTab] = useState<'tables' | 'menu'>(initialTab);
  const [orders, setOrders] = useState<Order[]>([]);
  const [labels, setLabels] = useState<string[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [openTable, setOpenTable] = useState<string | null>(null);
  const [activity, setActivity] = useState<Activity[]>([]);
  const [query, setQuery] = useState('');
  const [openItem, setOpenItem] = useState<MenuItem | null>(null);
  const { itemName: tItem } = useMenuTranslations();

  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const [a, f, ft] = await Promise.all([
          fetch('/api/orders/active').then(r => r.ok ? r.json() : []),
          fetch('/api/orders/finished').then(r => r.ok ? r.json() : []),
          fetch('/api/floor-tables').then(r => r.ok ? r.json() : []),
        ]);
        if (!alive) return;
        setOrders([...a, ...f].filter((o: Order) => !o.closed));
        setLabels((ft as any[]).map(t => String(t.label)));
      } catch {}
      if (alive) setLoaded(true);
    };
    load();
    const timer = setInterval(load, 15000);
    return () => { alive = false; clearInterval(timer); };
  }, []);

  useEffect(() => {
    if (!openTable) { setActivity([]); return; }
    fetch(`/api/activity?table=${encodeURIComponent(openTable)}&limit=40`)
      .then(r => r.ok ? r.json() : []).then(setActivity).catch(() => setActivity([]));
  }, [openTable]);

  // Occupied tables (and open to-go orders), longest-waiting first.
  const tables = useMemo(() => {
    const byTable = new Map<string, Order[]>();
    for (const o of orders) {
      const key = String(o.table_number || '').trim() || `To-Go #${o.order_number}`;
      byTable.set(key, [...(byTable.get(key) || []), o]);
    }
    return [...byTable.entries()].map(([name, list]) => {
      const all = list.flatMap(o => o.items || []);
      return {
        name, orders: list,
        total: all.reduce((s, i) => s + i.item_price * i.quantity, 0),
        waiting: all.filter(i => !i.is_done).reduce((s, i) => s + i.quantity, 0),
        count: all.reduce((s, i) => s + i.quantity, 0),
        minutes: minutesSince(list.reduce((m, o) => (o.created_at < m ? o.created_at : m), list[0].created_at)),
        pending: list.some(o => o.needs_approval),
      };
    }).sort((a, b) => b.minutes - a.minutes);
  }, [orders]);

  const emptyTables = labels.filter(l => !tables.some(t => t.name === l));
  const current = tables.find(t => t.name === openTable);

  const q = query.trim().toLowerCase();
  const matches = useMemo(() => {
    const list = q
      ? items.filter(i => [i.name, tItem(i.id, i.name), i.description, i.ingredients, i.category_name, i.tags, (i.allergens || []).join(' ')]
          .some(f => (f || '').toLowerCase().includes(q)))
      : items;
    return [...list].sort((a, b) => a.name.localeCompare(b.name));
  }, [items, q, tItem]);

  const price = (i: MenuItem) => {
    if (i.variants && i.variants.length > 0) {
      return i.variants.map(v => `${v.name} ${currency}${v.price.toFixed(2)}`).join(' · ');
    }
    return i.is_special && i.special_price != null
      ? `${currency}${i.special_price.toFixed(2)} (special, normally ${currency}${i.price.toFixed(2)})`
      : `${currency}${i.price.toFixed(2)}`;
  };

  return (
    <div className="fixed inset-0 z-[60] flex items-end sm:items-center justify-center">
      <div className="absolute inset-0 bg-black/60" onClick={onClose} />
      <div className="relative bg-slate-800 w-full sm:max-w-lg sm:mx-4 rounded-t-2xl sm:rounded-2xl flex flex-col overflow-hidden" style={{ height: 'min(88vh, 720px)' }}>
        {/* Header */}
        <div className="px-4 pt-4 pb-3 border-b border-slate-700/60 shrink-0">
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-lg font-bold text-white">🔍 Look up</h2>
            <button onClick={onClose} className="px-4 py-2 rounded-xl text-sm font-bold bg-slate-700 hover:bg-slate-600 text-white">
              Done
            </button>
          </div>
          <div className="flex gap-2">
            {(['tables', 'menu'] as const).map(k => (
              <button key={k} onClick={() => { setTab(k); setOpenTable(null); setOpenItem(null); }}
                className={`flex-1 py-2.5 rounded-xl text-sm font-bold transition-colors ${tab === k ? 'bg-violet-600 text-white' : 'bg-slate-700 text-slate-300'}`}>
                {k === 'tables' ? '🪑 Tables' : '🍜 Menu'}
              </button>
            ))}
          </div>
        </div>

        <div className="flex-1 overflow-auto p-4">
          {/* ---------- TABLES: list ---------- */}
          {tab === 'tables' && !current && (
            <>
              {!loaded && <p className="text-center text-slate-500 py-8">Loading…</p>}
              {loaded && tables.length === 0 && <p className="text-center text-slate-500 py-8">No tables have orders right now.</p>}
              <div className="space-y-2">
                {tables.map(t => (
                  <button key={t.name} onClick={() => setOpenTable(t.name)} className="w-full text-left bg-slate-700/50 hover:bg-slate-700 rounded-xl px-4 py-3 flex items-center justify-between">
                    <div>
                      <div className="text-base font-bold text-white">
                        {t.name.startsWith('To-Go') ? t.name : `Table ${t.name}`}
                        {draftTables.has(t.name) && <span className="ml-2 text-[10px] font-bold text-amber-300">+ UNSENT ITEMS</span>}
                      </div>
                      <div className="text-xs mt-0.5">
                        {t.pending
                          ? <span className="text-amber-300 font-semibold">Guest order waiting for approval</span>
                          : t.waiting > 0
                            ? <span className="text-amber-300 font-semibold">{t.waiting} of {t.count} still cooking</span>
                            : <span className="text-emerald-400 font-semibold">All {t.count} served</span>}
                      </div>
                    </div>
                    <div className="text-right">
                      <div className={`text-sm font-bold ${t.minutes >= 30 ? 'text-red-400' : 'text-slate-200'}`}>{t.minutes}m</div>
                      <div className="text-xs text-emerald-400 font-semibold">{currency}{t.total.toFixed(2)}</div>
                    </div>
                  </button>
                ))}
              </div>
              {emptyTables.length > 0 && (
                <p className="text-xs text-slate-500 mt-4">
                  Open: {emptyTables.map(l => draftTables.has(l) ? `${l} (unsent items)` : l).join(', ')}
                </p>
              )}
            </>
          )}

          {/* ---------- TABLES: one table ---------- */}
          {tab === 'tables' && current && (
            <>
              <button onClick={() => setOpenTable(null)} className="text-sm text-violet-300 font-semibold mb-3">← All tables</button>
              <div className="flex items-end justify-between mb-3">
                <div>
                  <div className="text-xl font-black text-white">{current.name.startsWith('To-Go') ? current.name : `Table ${current.name}`}</div>
                  <div className="text-xs text-slate-400">Seated {current.minutes} min ago</div>
                </div>
                <div className="text-xl font-black text-emerald-400">{currency}{current.total.toFixed(2)}</div>
              </div>
              <p className="text-[11px] text-slate-500 mb-3">Total is items only — tax and tip are added at payment.</p>

              {current.orders.map(o => (
                <div key={o.id} className="bg-slate-700/50 rounded-xl p-3 mb-2">
                  <div className="flex items-center justify-between mb-2">
                    <span className="text-sm font-bold text-white">
                      #{o.order_number}
                      {!!o.needs_approval && <span className="ml-2 text-[10px] font-bold text-amber-300">WAITING FOR APPROVAL</span>}
                    </span>
                    <span className="text-[11px] text-slate-400">{clock(o.created_at)} · {minutesSince(o.created_at)}m ago</span>
                  </div>
                  <div className="space-y-1.5">
                    {(o.items || []).map(i => (
                      <div key={i.id}>
                        <div className="flex items-center justify-between text-sm">
                          <span className="text-slate-100">
                            {i.quantity}× {i.menu_item_id ? tItem(i.menu_item_id, i.item_name) : i.item_name}
                            {i.variant_name ? <span className="text-slate-400"> ({i.variant_name})</span> : null}
                          </span>
                          <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${i.is_done ? 'bg-emerald-500/20 text-emerald-300' : 'bg-amber-500/20 text-amber-300'}`}>
                            {i.is_done ? 'READY' : 'COOKING'}
                          </span>
                        </div>
                        {i.notes && <div className="text-[11px] text-slate-400 pl-4">{i.notes}</div>}
                      </div>
                    ))}
                  </div>
                </div>
              ))}

              {draftTables.has(current.name) && (
                <p className="text-xs text-amber-300 mb-2">This table also has unsent items waiting on this device.</p>
              )}

              <div className="mt-4">
                <div className="text-xs font-bold text-slate-400 uppercase tracking-wide mb-2">Who did what</div>
                {activity.length === 0
                  ? <p className="text-xs text-slate-500">Nothing recorded yet.</p>
                  : (
                    <div className="space-y-1.5">
                      {activity.map(a => (
                        <div key={a.id} className="text-xs text-slate-300 flex gap-2">
                          <span className="text-slate-500 shrink-0 w-16">{clock(a.at)}</span>
                          <span><b className="text-white">{a.employee_name || 'Unknown'}</b> — {a.label}{a.detail ? <span className="text-slate-400">: {a.detail}</span> : null}</span>
                        </div>
                      ))}
                    </div>
                  )}
              </div>
            </>
          )}

          {/* ---------- MENU: search ---------- */}
          {tab === 'menu' && !openItem && (
            <>
              <input
                autoFocus
                value={query}
                onChange={e => setQuery(e.target.value)}
                placeholder="Search: dish, ingredient, allergen…"
                className="w-full px-4 py-3 rounded-xl bg-slate-900 border border-slate-600 text-white text-base placeholder-slate-500 mb-3 outline-none focus:border-violet-500"
              />
              {matches.length === 0 && <p className="text-center text-slate-500 py-8">Nothing on the menu matches “{query}”.</p>}
              <div className="space-y-1.5">
                {matches.map(i => (
                  <button key={i.id} onClick={() => setOpenItem(i)} className="w-full text-left bg-slate-700/50 hover:bg-slate-700 rounded-xl px-4 py-2.5 flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <div className={`text-sm font-bold ${i.is_active ? 'text-white' : 'text-slate-500 line-through'}`}>{tItem(i.id, i.name)}</div>
                      <div className="text-[11px] text-slate-400 truncate">{i.category_name}{i.description ? ` · ${i.description}` : ''}</div>
                    </div>
                    <div className="text-right shrink-0">
                      {!i.is_active
                        ? <span className="text-[10px] font-black px-2 py-1 rounded-full bg-red-500/20 text-red-300">86 — OUT</span>
                        : <span className="text-sm font-semibold text-emerald-400">{currency}{(i.is_special && i.special_price != null ? i.special_price : (i.variants?.[0]?.price ?? i.price)).toFixed(2)}{i.variants?.length > 1 ? '+' : ''}</span>}
                    </div>
                  </button>
                ))}
              </div>
            </>
          )}

          {/* ---------- MENU: one item ---------- */}
          {tab === 'menu' && openItem && (
            <>
              <button onClick={() => setOpenItem(null)} className="text-sm text-violet-300 font-semibold mb-3">← Back to search</button>
              <div className="text-xl font-black text-white">{tItem(openItem.id, openItem.name)}</div>
              {tItem(openItem.id, openItem.name) !== openItem.name && <div className="text-xs text-slate-400">{openItem.name}</div>}
              <div className="text-xs text-slate-400 mb-2">{openItem.category_name}</div>

              {!openItem.is_active && (
                <div className="mb-3 px-3 py-2 rounded-xl bg-red-500/20 text-red-200 text-sm font-bold">86 — out right now. Can't be ordered.</div>
              )}

              <div className="text-base font-bold text-emerald-400 mb-3">{price(openItem)}</div>

              <Section title="Description">
                {openItem.description || <Missing />}
              </Section>
              <Section title="Ingredients">
                {(openItem.ingredients || '').trim()
                  ? <div className="flex flex-wrap gap-1.5">{openItem.ingredients.split(',').map(s => s.trim()).filter(Boolean).map(s => (
                      <span key={s} className="px-2 py-1 rounded-lg bg-slate-700 text-slate-100 text-xs">{s}</span>
                    ))}</div>
                  : <Missing />}
              </Section>
              <Section title="Allergens">
                {(openItem.allergens || []).length > 0
                  ? <div className="flex flex-wrap gap-1.5">{openItem.allergens.map(code => (
                      <span key={code} className="px-2 py-1 rounded-lg bg-red-500/20 text-red-200 text-xs font-semibold">
                        {ALLERGEN_MAP[code]?.icon} {ALLERGEN_MAP[code]?.name || code}
                      </span>
                    ))}</div>
                  : <span className="text-amber-300">None entered for this dish — that does NOT mean it has none. Check with the kitchen.</span>}
              </Section>
              {(openItem.serves || openItem.prep_time_minutes > 0 || !!openItem.is_alcohol) && (
                <Section title="Good to know">
                  {[openItem.serves && `Serves ${openItem.serves}`, openItem.prep_time_minutes > 0 && `About ${openItem.prep_time_minutes} min to make`, !!openItem.is_alcohol && 'Contains alcohol — check ID'].filter(Boolean).join(' · ')}
                </Section>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="mb-3">
      <div className="text-[11px] font-bold text-slate-400 uppercase tracking-wide mb-1">{title}</div>
      <div className="text-sm text-slate-100 leading-relaxed">{children}</div>
    </div>
  );
}

function Missing() {
  return <span className="text-slate-500">Not entered yet (Admin → Menu).</span>;
}
