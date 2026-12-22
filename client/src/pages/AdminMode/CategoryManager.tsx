import { useState } from 'react';
import type { Category, MenuItem } from '../../hooks/useMenu';

interface Props {
  categories: Category[];
  items?: MenuItem[];
  onUpdate: () => void | Promise<void>;
}

const input: React.CSSProperties = {
  background: '#fff', border: '1px solid #cbd5e1', borderRadius: 10, padding: '10px 12px', fontSize: 15, outline: 'none', width: '100%',
};

export default function CategoryManager({ categories, items = [], onUpdate }: Props) {
  const [name, setName] = useState('');
  const [editingId, setEditingId] = useState<number | null>(null);
  const [editName, setEditName] = useState('');
  const [confirmId, setConfirmId] = useState<number | null>(null);
  const [error, setError] = useState('');

  const send = async (url: string, method: string, body?: unknown) => {
    setError('');
    try {
      const res = await fetch(url, {
        method,
        headers: body ? { 'Content-Type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.error) {
        setError(res.status === 403 ? 'Only a manager or owner can change the menu.' : 'That did not save. Try again.');
        return false;
      }
      return true;
    } catch {
      setError('Could not reach the POS. Check the connection and try again.');
      return false;
    }
  };

  const handleCreate = async () => {
    if (!name.trim()) return;
    if (await send('/api/categories', 'POST', { name: name.trim(), sort_order: categories.length })) setName('');
    await onUpdate();
  };

  const handleSaveEdit = async (id: number) => {
    if (!editName.trim()) return;
    await send(`/api/categories/${id}`, 'PUT', { name: editName.trim() });
    setEditingId(null);
    await onUpdate();
  };

  const move = async (index: number, dir: -1 | 1) => {
    const next = [...categories];
    const j = index + dir;
    if (j < 0 || j >= next.length) return;
    [next[index], next[j]] = [next[j], next[index]];
    for (let i = 0; i < next.length; i++) {
      if (next[i].sort_order !== i) await send(`/api/categories/${next[i].id}`, 'PUT', { sort_order: i });
    }
    await onUpdate();
  };

  const count = (id: number) => items.filter(i => i.category_id === id).length;

  return (
    <div className="space-y-3">
      <p style={{ fontSize: 13, color: '#64748b' }}>
        Categories are the groups your dishes sit in, like Noodles or Drinks. Staff and guests see them as tabs, in this order.
      </p>

      <div className="flex gap-2">
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && handleCreate()}
          placeholder="New category name"
          style={input}
        />
        <button onClick={handleCreate} style={{ background: '#7c3aed', color: '#fff', border: 'none', borderRadius: 10, padding: '0 18px', fontWeight: 700, fontSize: 14, whiteSpace: 'nowrap', cursor: 'pointer' }}>
          + Add
        </button>
      </div>

      {error && <div style={{ background: '#fee2e2', color: '#b91c1c', borderRadius: 10, padding: '10px 12px', fontSize: 13, fontWeight: 600 }}>{error}</div>}

      {categories.length === 0 && (
        <p style={{ textAlign: 'center', color: '#94a3b8', padding: '20px 0' }}>No categories yet. Add your first one above.</p>
      )}

      {categories.map((cat, i) => {
        const n = count(cat.id);
        return (
          <div key={cat.id} style={{ background: '#fff', border: '1px solid #e2e8f0', borderRadius: 12, padding: 12 }}>
            <div className="flex items-center gap-2">
              <div className="flex flex-col shrink-0">
                <button onClick={() => move(i, -1)} disabled={i === 0} aria-label="Move up" style={{ border: 'none', background: 'none', fontSize: 14, padding: '2px 6px', cursor: 'pointer', color: i === 0 ? '#e2e8f0' : '#64748b' }}>▲</button>
                <button onClick={() => move(i, 1)} disabled={i === categories.length - 1} aria-label="Move down" style={{ border: 'none', background: 'none', fontSize: 14, padding: '2px 6px', cursor: 'pointer', color: i === categories.length - 1 ? '#e2e8f0' : '#64748b' }}>▼</button>
              </div>

              {editingId === cat.id ? (
                <div className="flex-1 flex gap-2 min-w-0">
                  <input value={editName} onChange={(e) => setEditName(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && handleSaveEdit(cat.id)} style={input} autoFocus />
                  <button onClick={() => handleSaveEdit(cat.id)} style={{ background: '#16a34a', color: '#fff', border: 'none', borderRadius: 10, padding: '0 14px', fontWeight: 700, cursor: 'pointer' }}>Save</button>
                </div>
              ) : (
                <button
                  onClick={() => { setEditingId(cat.id); setEditName(cat.name); }}
                  className="flex-1 min-w-0 text-left"
                  style={{ background: 'none', border: 'none', cursor: 'pointer', padding: 0 }}
                >
                  <div style={{ fontWeight: 700, fontSize: 15, color: '#0f172a' }}>{cat.name} <span style={{ fontSize: 12, color: '#94a3b8', fontWeight: 500 }}>✎ rename</span></div>
                  <div style={{ fontSize: 12, color: '#64748b' }}>{n} dish{n !== 1 ? 'es' : ''}</div>
                </button>
              )}

              <button
                onClick={async () => { await send(`/api/categories/${cat.id}`, 'PUT', { show_in_kitchen: !cat.show_in_kitchen }); await onUpdate(); }}
                title="Should orders from this category show up on the kitchen screen?"
                style={{
                  border: 'none', borderRadius: 10, padding: '8px 10px', fontSize: 12, fontWeight: 700, cursor: 'pointer', whiteSpace: 'nowrap',
                  background: cat.show_in_kitchen ? '#dcfce7' : '#f1f5f9', color: cat.show_in_kitchen ? '#15803d' : '#64748b',
                }}
              >
                {cat.show_in_kitchen ? '👨‍🍳 Goes to kitchen' : 'Not sent to kitchen'}
              </button>

              <button onClick={() => { setConfirmId(confirmId === cat.id ? null : cat.id); setError(''); }} aria-label="Remove category" style={{ border: 'none', background: 'none', color: '#94a3b8', fontSize: 18, padding: '4px 8px', cursor: 'pointer' }}>🗑</button>
            </div>

            {confirmId === cat.id && (
              <div style={{ marginTop: 10, background: '#fef2f2', border: '1px solid #fecaca', borderRadius: 10, padding: 12 }}>
                {n > 0 ? (
                  <>
                    <div style={{ fontSize: 13, color: '#991b1b', fontWeight: 600 }}>
                      "{cat.name}" still has {n} dish{n !== 1 ? 'es' : ''} in it. {n === 1 ? 'Move it to another category or remove it first.' : 'Move them to another category or remove them first.'}
                    </div>
                    <button onClick={() => setConfirmId(null)} style={{ marginTop: 8, background: '#fff', border: '1px solid #cbd5e1', borderRadius: 8, padding: '8px 14px', fontWeight: 600, fontSize: 13, cursor: 'pointer', color: '#334155' }}>OK</button>
                  </>
                ) : (
                  <>
                    <div style={{ fontSize: 13, color: '#991b1b', fontWeight: 600 }}>Remove the empty category "{cat.name}"?</div>
                    <div className="flex gap-2" style={{ marginTop: 8 }}>
                      <button onClick={() => setConfirmId(null)} style={{ background: '#fff', border: '1px solid #cbd5e1', borderRadius: 8, padding: '8px 14px', fontWeight: 600, fontSize: 13, cursor: 'pointer', color: '#334155' }}>Keep it</button>
                      <button onClick={async () => { await send(`/api/categories/${cat.id}`, 'DELETE'); setConfirmId(null); await onUpdate(); }} style={{ background: '#dc2626', color: '#fff', border: 'none', borderRadius: 8, padding: '8px 14px', fontWeight: 700, fontSize: 13, cursor: 'pointer' }}>Remove</button>
                    </div>
                  </>
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
