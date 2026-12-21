import { useEffect, useState, useCallback } from 'react';

// The owner's view of the activity record: who did what, on which table, when,
// from which device. Read-only -- there is deliberately no edit or delete here.

interface Row { id: number; at: string; employee_name: string; role: string; device: string; action: string; label: string; table_number: string; detail: string }

const WATCH = new Set(['order_voided', 'closed_without_payment', 'table_cancelled', 'refund', 'discount_applied', 'item_removed', 'item_edited', 'all_settled', 'data_reset', 'backup_restored']);

const FILTERS: { key: string; label: string }[] = [
  { key: '', label: 'Everything' },
  { key: 'payment_taken', label: 'Payments' },
  { key: 'closed_without_payment', label: 'Closed without payment' },
  { key: 'order_voided', label: 'Voids' },
  { key: 'item_removed', label: 'Items removed' },
  { key: 'discount_applied', label: 'Discounts' },
  { key: 'refund', label: 'Refunds' },
  { key: 'order_sent', label: 'Orders sent' },
  { key: 'item_86', label: "86'd items" },
  { key: 'settings_changed', label: 'Settings changes' },
  { key: 'login', label: 'Logins' },
];

const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

export default function ActivityLog() {
  const [rows, setRows] = useState<Row[]>([]);
  const [people, setPeople] = useState<string[]>([]);
  const [date, setDate] = useState(today());
  const [employee, setEmployee] = useState('');
  const [action, setAction] = useState('');
  const [q, setQ] = useState('');
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    const p = new URLSearchParams({ limit: '500' });
    if (date) p.set('date', date);
    if (employee) p.set('employee', employee);
    if (action) p.set('action', action);
    if (q.trim()) p.set('q', q.trim());
    try {
      const r = await fetch(`/api/activity?${p}`);
      setRows(r.ok ? await r.json() : []);
    } catch { setRows([]); }
    setLoading(false);
  }, [date, employee, action, q]);

  useEffect(() => { const t = setTimeout(load, 200); return () => clearTimeout(t); }, [load]);
  useEffect(() => { fetch('/api/activity/people').then(r => r.ok ? r.json() : []).then(setPeople).catch(() => {}); }, []);

  const input: React.CSSProperties = { padding: '8px 10px', borderRadius: 10, border: '1px solid #cbd5e1', fontSize: 13, background: '#fff', color: '#0f172a' };

  return (
    <div style={{ maxWidth: 900, margin: '0 auto' }}>
      <h2 style={{ fontSize: 18, fontWeight: 700, color: '#0f172a', marginBottom: 4 }}>Activity record</h2>
      <p style={{ fontSize: 13, color: '#64748b', marginBottom: 12 }}>
        Everyone can work any table. This is the record of who actually did what — taken from each person's own login. Highlighted lines are the ones worth a second look.
      </p>

      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 12 }}>
        <input type="date" value={date} onChange={e => setDate(e.target.value)} style={input} />
        <button onClick={() => setDate('')} style={{ ...input, cursor: 'pointer', background: date ? '#fff' : '#e0e7ff' }}>All days</button>
        <select value={employee} onChange={e => setEmployee(e.target.value)} style={input}>
          <option value="">Everyone</option>
          {people.map(p => <option key={p} value={p}>{p}</option>)}
        </select>
        <select value={action} onChange={e => setAction(e.target.value)} style={input}>
          {FILTERS.map(f => <option key={f.key} value={f.key}>{f.label}</option>)}
        </select>
        <input value={q} onChange={e => setQ(e.target.value)} placeholder="Search (table, dish, order #…)" style={{ ...input, flex: '1 1 180px' }} />
      </div>

      {loading && rows.length === 0 && <p style={{ color: '#94a3b8', textAlign: 'center', padding: 24 }}>Loading…</p>}
      {!loading && rows.length === 0 && <p style={{ color: '#94a3b8', textAlign: 'center', padding: 24 }}>Nothing recorded for this filter.</p>}

      <div style={{ background: '#fff', border: '1px solid #e2e8f0', borderRadius: 14, overflow: 'hidden' }}>
        {rows.map(r => (
          <div key={r.id} style={{ display: 'flex', gap: 12, padding: '10px 14px', borderBottom: '1px solid #f1f5f9', background: WATCH.has(r.action) ? '#fffbeb' : '#fff', fontSize: 13 }}>
            <div style={{ width: 92, flexShrink: 0, color: '#64748b' }}>
              {new Date(r.at.replace(' ', 'T')).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}
              {!date && <div style={{ fontSize: 11 }}>{r.at.slice(0, 10)}</div>}
            </div>
            <div style={{ width: 110, flexShrink: 0 }}>
              <div style={{ fontWeight: 700, color: '#0f172a' }}>{r.employee_name || 'Unknown'}</div>
              <div style={{ fontSize: 11, color: '#94a3b8' }} title="Device address">{r.role}{r.device ? ` · ${r.device.replace('::ffff:', '')}` : ''}</div>
            </div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <span style={{ fontWeight: 700, color: WATCH.has(r.action) ? '#b45309' : '#0f172a' }}>{r.label}</span>
              {r.table_number && <span style={{ marginLeft: 8, padding: '1px 8px', borderRadius: 8, background: '#e0e7ff', color: '#3730a3', fontSize: 11, fontWeight: 700 }}>Table {r.table_number}</span>}
              {r.detail && <div style={{ color: '#475569', wordBreak: 'break-word' }}>{r.detail}</div>}
            </div>
          </div>
        ))}
      </div>
      {rows.length >= 500 && <p style={{ fontSize: 12, color: '#94a3b8', marginTop: 8 }}>Showing the latest 500 — narrow the filter to see older ones.</p>}
    </div>
  );
}
