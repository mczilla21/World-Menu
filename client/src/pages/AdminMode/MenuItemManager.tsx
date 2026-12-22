import { useState, useRef, useMemo, useEffect } from 'react';
import type { MenuItem, Category, ItemVariant } from '../../hooks/useMenu';
import { useSettings } from '../../hooks/useSettings';
import { ALLERGENS } from '../../constants/allergens';
import CategoryManager from './CategoryManager';

// ============================================================
// Admin -> Menu -> Dishes.
//
// Built for the owner standing in the restaurant with a tablet: one big
// "Add a dish" button, a search box, and a sold-out switch on every row.
// Removing a dish for good lives inside the dish, behind a warning, so it
// can't be hit by accident next to the sold-out switch.
// ============================================================

interface Props {
  items: MenuItem[];
  categories: Category[];
  onUpdate: () => void | Promise<void>;
}

interface ModGroup {
  id: number; name: string; category_id: number; selection_type: string; required: number;
  modifiers: { id: number; name: string; extra_price: number; default_on: number }[];
}

const TAGS = ['Vegetarian', 'Vegan', 'Gluten-Free', 'Spicy', 'Nuts', 'Dairy', 'Seafood', 'Halal'];
const CHOICE_TYPES: Record<string, string> = { single: 'Pick one', multi: 'Pick any', toggle: 'Yes / No' };

// ---------- shared looks ----------
const field: React.CSSProperties = {
  background: '#fff', border: '1px solid #cbd5e1', borderRadius: 10, padding: '11px 12px', fontSize: 16, outline: 'none', width: '100%',
};
const label: React.CSSProperties = { display: 'block', fontSize: 13, fontWeight: 700, color: '#334155', marginBottom: 5 };
const hint: React.CSSProperties = { fontSize: 12, color: '#64748b', marginTop: 4 };
const btn = (bg: string, color = '#fff'): React.CSSProperties => ({
  background: bg, color, border: bg === '#fff' ? '1px solid #cbd5e1' : 'none', borderRadius: 10, padding: '11px 16px', fontWeight: 700, fontSize: 14, cursor: 'pointer', whiteSpace: 'nowrap',
});
const chip = (on: boolean, onBg: string): React.CSSProperties => ({
  background: on ? onBg : '#f1f5f9', color: on ? '#fff' : '#475569', border: 'none', borderRadius: 999, padding: '8px 12px', fontSize: 13, fontWeight: 600, cursor: 'pointer',
});

// ---------- talking to the server ----------
async function api(url: string, method: string, body?: unknown): Promise<any> {
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new Error('Could not reach the POS. Check the connection and try again.');
  }
  const data = await res.json().catch(() => ({}));
  if (res.status === 403) throw new Error('Only a manager or owner can change the menu.');
  if (!res.ok || data?.error) throw new Error('That did not save. Try again.');
  return data;
}

/** Phone photos are huge. Shrink to a sensible size before sending so uploads are quick and never hit the size limit. */
async function shrinkPhoto(file: File, max = 1400): Promise<Blob> {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('unreadable'));
      el.src = url;
    });
    const scale = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
    const w = Math.max(1, Math.round(img.naturalWidth * scale));
    const h = Math.max(1, Math.round(img.naturalHeight * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(img, 0, 0, w, h);
    const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.85));
    if (!blob) throw new Error('unreadable');
    return blob;
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function uploadPhoto(file: File): Promise<string> {
  let body: Blob = file;
  let filename = file.name || 'photo.jpg';
  if (!/svg|gif/i.test(file.type)) {
    try {
      body = await shrinkPhoto(file);
      filename = 'photo.jpg';
    } catch {
      throw new Error("This device couldn't read that picture. Try taking the photo again, or pick a different one.");
    }
  }
  const form = new FormData();
  form.append('file', body, filename);
  let res: Response;
  try {
    res = await fetch('/api/uploads', { method: 'POST', body: form });
  } catch {
    throw new Error('Could not reach the POS. Check the connection and try again.');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.filename) throw new Error('The photo did not save. Try again.');
  return data.filename as string;
}

// ---------- small pieces ----------
function Thumb({ image, size }: { image?: string; size: number }) {
  return image ? (
    <img src={`/uploads/${image}`} alt="" style={{ width: size, height: size, borderRadius: 12, objectFit: 'cover', display: 'block' }} />
  ) : (
    <div style={{ width: size, height: size, borderRadius: 12, background: '#f1f5f9', border: '1px dashed #cbd5e1', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', color: '#94a3b8' }}>
      <span style={{ fontSize: size > 70 ? 28 : 20, lineHeight: 1 }}>📷</span>
      <span style={{ fontSize: 10, fontWeight: 700, marginTop: 2 }}>Add photo</span>
    </div>
  );
}

/** Take photo / Choose from gallery / Remove. Hands back the saved filename ('' = removed). */
function PhotoButtons({ hasPhoto, onPicked, onError }: { hasPhoto: boolean; onPicked: (filename: string) => void | Promise<void>; onError: (msg: string) => void }) {
  const cameraRef = useRef<HTMLInputElement>(null);
  const galleryRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);

  const handle = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setBusy(true);
    onError('');
    try {
      await onPicked(await uploadPhoto(file));
    } catch (err: any) {
      onError(err?.message || 'The photo did not save. Try again.');
    }
    setBusy(false);
  };
  const remove = async () => {
    onError('');
    try { await onPicked(''); } catch (err: any) { onError(err?.message || 'That did not save. Try again.'); }
  };

  return (
    <div className="flex flex-col gap-2">
      <input ref={cameraRef} type="file" accept="image/*" capture="environment" className="hidden" onChange={handle} />
      <input ref={galleryRef} type="file" accept="image/*" className="hidden" onChange={handle} />
      {busy ? (
        <div style={{ fontSize: 14, fontWeight: 700, color: '#7c3aed', padding: '10px 0' }}>Saving photo…</div>
      ) : (
        <>
          <button onClick={() => cameraRef.current?.click()} style={btn('#7c3aed')}>📷 Take photo</button>
          <button onClick={() => galleryRef.current?.click()} style={btn('#fff', '#334155')}>🖼 Choose from gallery</button>
          {hasPhoto && <button onClick={remove} style={{ ...btn('#fff', '#b91c1c'), border: '1px solid #fecaca' }}>Remove photo</button>}
        </>
      )}
    </div>
  );
}

function Sheet({ title, onClose, children, footer }: { title: string; onClose: () => void; children: React.ReactNode; footer?: React.ReactNode }) {
  return (
    <div style={{ position: 'fixed', inset: 0, zIndex: 60, background: 'rgba(15,23,42,0.55)', display: 'flex', justifyContent: 'center', alignItems: 'stretch' }} onClick={onClose}>
      <div onClick={e => e.stopPropagation()} style={{ background: '#f8fafc', width: '100%', maxWidth: 620, display: 'flex', flexDirection: 'column', maxHeight: '100%' }}>
        <div style={{ background: '#fff', borderBottom: '1px solid #e2e8f0', padding: '14px 16px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
          <h2 style={{ fontSize: 18, fontWeight: 800, color: '#0f172a', margin: 0 }}>{title}</h2>
          <button onClick={onClose} aria-label="Close" style={{ background: '#f1f5f9', border: 'none', borderRadius: 999, width: 38, height: 38, fontSize: 18, cursor: 'pointer', color: '#475569' }}>✕</button>
        </div>
        <div style={{ flex: 1, overflowY: 'auto', padding: 16 }}>{children}</div>
        {footer && <div style={{ background: '#fff', borderTop: '1px solid #e2e8f0', padding: 12 }}>{footer}</div>}
      </div>
    </div>
  );
}

function Fold({ title, summary, open, onToggle, children }: { title: string; summary: string; open: boolean; onToggle: () => void; children: React.ReactNode }) {
  return (
    <div style={{ background: '#fff', border: '1px solid #e2e8f0', borderRadius: 14, overflow: 'hidden' }}>
      <button onClick={onToggle} className="w-full text-left" style={{ background: 'none', border: 'none', padding: '14px 14px', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 10 }}>
        <div className="flex-1 min-w-0">
          <div style={{ fontSize: 15, fontWeight: 700, color: '#0f172a' }}>{title}</div>
          <div style={{ fontSize: 12, color: '#64748b' }} className="truncate">{summary}</div>
        </div>
        <span style={{ fontSize: 13, fontWeight: 700, color: '#7c3aed' }}>{open ? 'Hide ▲' : 'Open ▼'}</span>
      </button>
      {open && <div style={{ padding: '0 14px 14px', borderTop: '1px solid #f1f5f9', paddingTop: 14 }} className="space-y-4">{children}</div>}
    </div>
  );
}

function SoldOutSwitch({ active, onToggle, big }: { active: boolean; onToggle: () => void; big?: boolean }) {
  return (
    <button
      onClick={onToggle}
      aria-pressed={active}
      title={active ? 'Tap to mark sold out' : 'Tap to put back on the menu'}
      style={{
        display: 'flex', alignItems: 'center', gap: 8, border: 'none', cursor: 'pointer', borderRadius: 999,
        padding: big ? '10px 14px' : '8px 10px', background: active ? '#dcfce7' : '#fee2e2', flexShrink: 0,
      }}
    >
      <span style={{ width: 34, height: 20, borderRadius: 999, background: active ? '#16a34a' : '#dc2626', position: 'relative', display: 'inline-block', transition: 'background 0.15s' }}>
        <span style={{ position: 'absolute', top: 2, left: active ? 16 : 2, width: 16, height: 16, borderRadius: 999, background: '#fff', transition: 'left 0.15s' }} />
      </span>
      <span style={{ fontSize: big ? 14 : 12, fontWeight: 800, color: active ? '#15803d' : '#b91c1c', minWidth: big ? 0 : 58, textAlign: 'left' }}>
        {active ? 'On menu' : 'Sold out'}
      </span>
    </button>
  );
}

// ============================================================
// The dish screen: add a new dish, or change one.
// ============================================================
function DishEditor({ item, categories, defaultCatId, currency, onClose, onUpdate, onCreated }: {
  item: MenuItem | null;
  categories: Category[];
  defaultCatId: number;
  currency: string;
  onClose: () => void;
  onUpdate: () => void | Promise<void>;
  onCreated: (id: number) => void;
}) {
  const isNew = !item;
  const [name, setName] = useState(item?.name ?? '');
  const [price, setPrice] = useState(item ? String(item.price || 0) : '');
  const [catId, setCatId] = useState<number>(item?.category_id ?? defaultCatId);
  const [description, setDescription] = useState(item?.description ?? '');
  const [image, setImage] = useState(item?.image ?? '');
  const [active, setActive] = useState(item ? !!item.is_active : true);
  const [tags, setTags] = useState<string[]>((item?.tags || '').split(',').map(t => t.trim()).filter(Boolean));
  const [popular, setPopular] = useState(!!item?.is_popular);
  const [special, setSpecial] = useState(!!item?.is_special);
  const [specialPrice, setSpecialPrice] = useState(item?.special_price != null ? String(item.special_price) : '');
  const [alcohol, setAlcohol] = useState(!!item?.is_alcohol);
  const [prepTime, setPrepTime] = useState(item?.prep_time_minutes ? String(item.prep_time_minutes) : '');
  const [serves, setServes] = useState(item?.serves ?? '');
  const [ingredients, setIngredients] = useState(item?.ingredients ?? '');
  const [allergens, setAllergens] = useState<Set<string>>(new Set(item?.allergens || []));

  const [variants, setVariants] = useState<ItemVariant[]>(item?.variants || []);
  const [newSizeName, setNewSizeName] = useState('');
  const [newSizePrice, setNewSizePrice] = useState('');

  const [allGroups, setAllGroups] = useState<ModGroup[]>([]);
  const [assigned, setAssigned] = useState<number[]>([]);
  const [groupsLoaded, setGroupsLoaded] = useState(false);
  const [newGroupName, setNewGroupName] = useState('');
  const [newGroupType, setNewGroupType] = useState('single');
  const [addingTo, setAddingTo] = useState<number | null>(null);
  const [newOptName, setNewOptName] = useState('');
  const [newOptPrice, setNewOptPrice] = useState('');

  const [open, setOpen] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [removing, setRemoving] = useState(false);

  const loadGroups = async () => {
    if (!item) return;
    try {
      const [all, mine] = await Promise.all([
        fetch('/api/modifier-groups').then(r => r.json()),
        fetch(`/api/menu/${item.id}/modifier-groups`).then(r => r.json()),
      ]);
      setAllGroups(all);
      setAssigned(mine.map((g: { id: number }) => g.id));
    } catch {
      setAllGroups([]);
      setAssigned([]);
    }
    setGroupsLoaded(true);
  };
  useEffect(() => { loadGroups(); /* eslint-disable-next-line */ }, [item?.id]);

  const attempt = async (fn: () => Promise<void>) => {
    setError('');
    try { await fn(); } catch (e: any) { setError(e?.message || 'That did not save. Try again.'); }
  };

  const body = () => ({
    name: name.trim(),
    category_id: catId,
    price: parseFloat(price) || 0,
    description: description.trim(),
    image,
    tags: tags.join(','),
    is_popular: popular ? 1 : 0,
    is_special: special ? 1 : 0,
    special_price: special && specialPrice ? parseFloat(specialPrice) : null,
    is_alcohol: alcohol ? 1 : 0,
    prep_time_minutes: parseInt(prepTime) || 0,
    serves: serves.trim(),
    ingredients: ingredients.trim(),
  });

  const save = async (thenContinue = false) => {
    if (!name.trim()) { setError('Give the dish a name first.'); return; }
    if (!catId) { setError('Pick a category first. If there are none yet, close this and tap "Categories".'); return; }
    setSaving(true);
    await attempt(async () => {
      if (isNew) {
        const created = await api('/api/menu', 'POST', body());
        if (allergens.size) await api(`/api/menu/${created.id}/allergens`, 'PUT', { allergens: [...allergens] });
        await onUpdate();
        if (thenContinue) onCreated(created.id); else onClose();
      } else {
        await api(`/api/menu/${item!.id}`, 'PUT', { ...body(), is_active: active });
        await api(`/api/menu/${item!.id}/allergens`, 'PUT', { allergens: [...allergens] });
        await onUpdate();
        onClose();
      }
    });
    setSaving(false);
  };

  const markSoldOut = () => attempt(async () => {
    await api(`/api/menu/${item!.id}`, 'PUT', { is_active: false });
    await onUpdate();
    onClose();
  });
  const removeForGood = () => attempt(async () => {
    await api(`/api/menu/${item!.id}`, 'DELETE');
    await onUpdate();
    onClose();
  });

  // Sizes and choices save the moment you tap, so there's nothing to lose by closing.
  const addSize = () => attempt(async () => {
    if (!newSizeName.trim()) return;
    const v = await api(`/api/menu/${item!.id}/variants`, 'POST', { name: newSizeName.trim(), price: parseFloat(newSizePrice) || 0 });
    setVariants([...variants, v]);
    setNewSizeName(''); setNewSizePrice('');
    await onUpdate();
  });
  const removeSize = (id: number) => attempt(async () => {
    await api(`/api/variants/${id}`, 'DELETE');
    setVariants(variants.filter(v => v.id !== id));
    await onUpdate();
  });
  const setGroups = (ids: number[]) => attempt(async () => {
    setAssigned(ids);
    await api(`/api/menu/${item!.id}/modifier-groups`, 'PUT', { group_ids: ids });
    await loadGroups();
  });
  const createGroup = () => attempt(async () => {
    if (!newGroupName.trim()) return;
    const g = await api('/api/modifier-groups', 'POST', { category_id: catId, name: newGroupName.trim(), selection_type: newGroupType });
    setNewGroupName('');
    await api(`/api/menu/${item!.id}/modifier-groups`, 'PUT', { group_ids: [...assigned, g.id] });
    await loadGroups();
    setAddingTo(g.id);
  });
  const addOption = (groupId: number) => attempt(async () => {
    if (!newOptName.trim()) return;
    await api('/api/modifiers', 'POST', { group_id: groupId, name: newOptName.trim(), extra_price: parseFloat(newOptPrice) || 0 });
    setNewOptName(''); setNewOptPrice('');
    await loadGroups();
  });
  const removeOption = (id: number) => attempt(async () => {
    await api(`/api/modifiers/${id}`, 'DELETE');
    await loadGroups();
  });

  const toggle = (key: string) => setOpen(open === key ? null : key);
  const mine = allGroups.filter(g => assigned.includes(g.id));
  const others = allGroups.filter(g => !assigned.includes(g.id));

  const extrasSummary = [popular && 'Popular', special && 'On special', alcohol && 'Alcohol', prepTime && `${prepTime} min`, serves && `Serves ${serves}`].filter(Boolean).join(' · ') || 'Popular, on special, alcohol, cooking time';
  const allergySummary = allergens.size || tags.length || ingredients
    ? [allergens.size ? `${allergens.size} allergen${allergens.size > 1 ? 's' : ''} marked` : 'No allergens marked', tags.length ? tags.join(', ') : ''].filter(Boolean).join(' · ')
    : 'Nothing entered yet';

  return (
    <Sheet
      title={isNew ? 'Add a dish' : 'Change dish'}
      onClose={onClose}
      footer={
        <div>
          {error && <div style={{ background: '#fee2e2', color: '#b91c1c', borderRadius: 10, padding: '10px 12px', fontSize: 13, fontWeight: 600, marginBottom: 10 }}>{error}</div>}
          <div className="flex gap-2">
            <button onClick={onClose} style={btn('#fff', '#334155')}>Cancel</button>
            <button onClick={() => save(false)} disabled={saving} style={{ ...btn('#16a34a'), flex: 1, fontSize: 16, opacity: saving ? 0.6 : 1 }}>
              {saving ? 'Saving…' : isNew ? 'Add to menu' : 'Save changes'}
            </button>
          </div>
        </div>
      }
    >
      <div className="space-y-4">
        {/* The basics */}
        <div style={{ background: '#fff', border: '1px solid #e2e8f0', borderRadius: 14, padding: 14 }} className="space-y-4">
          <div className="flex gap-4 items-start">
            <Thumb image={image} size={110} />
            <div className="flex-1">
              <PhotoButtons
                hasPhoto={!!image}
                onError={setError}
                onPicked={async (filename) => {
                  setImage(filename);
                  // On a dish that already exists, the photo saves straight away.
                  if (item) { await api(`/api/menu/${item.id}`, 'PUT', { image: filename }); await onUpdate(); }
                }}
              />
            </div>
          </div>

          <div>
            <label style={label}>Dish name</label>
            <input value={name} onChange={e => setName(e.target.value)} placeholder="e.g. Pad Thai" style={field} autoFocus={isNew} />
            <div style={hint}>Type it the way the kitchen reads it. Other languages for guests are filled in automatically.</div>
          </div>

          <div className="flex gap-3">
            <div style={{ width: 130 }}>
              <label style={label}>Price ({currency})</label>
              <input value={price} onChange={e => setPrice(e.target.value)} placeholder="0.00" type="number" inputMode="decimal" step="0.01" min="0" style={field} />
            </div>
            <div className="flex-1">
              <label style={label}>Category</label>
              <select value={catId} onChange={e => setCatId(Number(e.target.value))} style={field}>
                {categories.length === 0 && <option value={0}>No categories yet</option>}
                {categories.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
            </div>
          </div>
          {variants.length > 0 && <div style={{ ...hint, marginTop: -8 }}>This dish has sizes, so each size's price is used instead of this one.</div>}

          <div>
            <label style={label}>Description <span style={{ fontWeight: 500, color: '#94a3b8' }}>(optional)</span></label>
            <textarea value={description} onChange={e => setDescription(e.target.value)} placeholder="What guests read under the name" rows={2} style={{ ...field, resize: 'vertical', fontFamily: 'inherit' }} />
          </div>

          {!isNew && (
            <div className="flex items-center justify-between gap-3">
              <div>
                <div style={{ fontSize: 14, fontWeight: 700, color: '#334155' }}>Available right now?</div>
                <div style={hint}>Sold out hides it from guests and stops staff ordering it. Switch it back any time.</div>
              </div>
              <SoldOutSwitch big active={active} onToggle={() => setActive(!active)} />
            </div>
          )}
        </div>

        <div style={{ fontSize: 12, fontWeight: 800, color: '#94a3b8', letterSpacing: 1, textTransform: 'uppercase', paddingLeft: 4 }}>More details — all optional</div>

        <Fold title="Allergens & ingredients" summary={allergySummary} open={open === 'allergy'} onToggle={() => toggle('allergy')}>
          <div>
            <label style={label}>Contains these allergens</label>
            <div className="flex flex-wrap gap-2">
              {ALLERGENS.map(a => {
                const on = allergens.has(a.code);
                return (
                  <button key={a.code} style={chip(on, '#ea580c')} onClick={() => {
                    const next = new Set(allergens);
                    if (on) next.delete(a.code); else next.add(a.code);
                    setAllergens(next);
                  }}>{a.icon} {a.name}</button>
                );
              })}
            </div>
            <div style={hint}>Staff see these in "Look up" when a guest asks. Only mark what the kitchen has confirmed.</div>
          </div>
          <div>
            <label style={label}>Ingredients</label>
            <input value={ingredients} onChange={e => setIngredients(e.target.value)} placeholder="rice noodles, egg, peanuts, lime" style={field} />
            <div style={hint}>Separate with commas. Guests can press and hold a dish to see them.</div>
          </div>
          <div>
            <label style={label}>Diet labels</label>
            <div className="flex flex-wrap gap-2">
              {TAGS.map(t => {
                const on = tags.includes(t);
                return <button key={t} style={chip(on, '#7c3aed')} onClick={() => setTags(on ? tags.filter(x => x !== t) : [...tags, t])}>{t}</button>;
              })}
            </div>
          </div>
        </Fold>

        <Fold title="Sizes" summary={variants.length ? variants.map(v => `${v.name} ${currency}${v.price.toFixed(2)}`).join(' · ') : 'Small / Large, each with its own price'} open={open === 'sizes'} onToggle={() => toggle('sizes')}>
          {isNew ? (
            <SaveFirst what="sizes" onSave={() => save(true)} saving={saving} />
          ) : (
            <>
              {variants.length === 0 && <div style={hint}>No sizes. The dish sells at the one price above.</div>}
              {variants.map(v => (
                <div key={v.id} className="flex items-center gap-3" style={{ background: '#f8fafc', borderRadius: 10, padding: '10px 12px' }}>
                  <span className="flex-1" style={{ fontSize: 15, fontWeight: 600, color: '#0f172a' }}>{v.name}</span>
                  <span style={{ fontSize: 15, fontWeight: 700, color: '#15803d' }}>{currency}{v.price.toFixed(2)}</span>
                  <button onClick={() => removeSize(v.id)} style={{ background: 'none', border: 'none', color: '#b91c1c', fontSize: 13, fontWeight: 700, cursor: 'pointer' }}>Remove</button>
                </div>
              ))}
              <div className="flex gap-2">
                <input value={newSizeName} onChange={e => setNewSizeName(e.target.value)} placeholder="Size name, e.g. Large" style={field} />
                <input value={newSizePrice} onChange={e => setNewSizePrice(e.target.value)} placeholder="Price" type="number" inputMode="decimal" step="0.01" style={{ ...field, width: 100 }} />
                <button onClick={addSize} style={btn('#2563eb')}>+ Add</button>
              </div>
              <div style={hint}>Sizes save as you add them.</div>
            </>
          )}
        </Fold>

        <Fold title="Choices & add-ons" summary={isNew ? 'Spice level, protein, extras' : mine.length ? mine.map(g => g.name).join(' · ') : 'Spice level, protein, extras'} open={open === 'choices'} onToggle={() => toggle('choices')}>
          {isNew ? (
            <SaveFirst what="choices" onSave={() => save(true)} saving={saving} />
          ) : !groupsLoaded ? (
            <div style={hint}>Loading…</div>
          ) : (
            <>
              <div style={hint}>These are the questions staff and guests answer when ordering this dish. They save as you go.</div>
              {mine.map(g => (
                <div key={g.id} style={{ background: '#f5f3ff', border: '1px solid #ddd6fe', borderRadius: 12, padding: 12 }}>
                  <div className="flex items-center justify-between gap-2" style={{ marginBottom: 8 }}>
                    <div>
                      <span style={{ fontSize: 15, fontWeight: 800, color: '#5b21b6' }}>{g.name}</span>
                      <span style={{ fontSize: 11, fontWeight: 700, color: '#6d28d9', background: '#ede9fe', borderRadius: 999, padding: '2px 8px', marginLeft: 8 }}>{CHOICE_TYPES[g.selection_type] || g.selection_type}</span>
                    </div>
                    <button onClick={() => setGroups(assigned.filter(id => id !== g.id))} style={{ background: 'none', border: 'none', color: '#b91c1c', fontSize: 12, fontWeight: 700, cursor: 'pointer' }}>Take off this dish</button>
                  </div>
                  <div className="space-y-1">
                    {(g.modifiers || []).map(m => (
                      <div key={m.id} className="flex items-center justify-between" style={{ background: '#fff', borderRadius: 8, padding: '8px 10px', fontSize: 14 }}>
                        <span style={{ color: '#0f172a' }}>{m.name}</span>
                        <span className="flex items-center gap-3">
                          {m.extra_price > 0 && <span style={{ color: '#64748b' }}>+{currency}{m.extra_price.toFixed(2)}</span>}
                          <button onClick={() => removeOption(m.id)} aria-label={`Remove ${m.name}`} style={{ background: 'none', border: 'none', color: '#b91c1c', fontSize: 15, cursor: 'pointer' }}>✕</button>
                        </span>
                      </div>
                    ))}
                  </div>
                  {addingTo === g.id ? (
                    <div className="flex gap-2" style={{ marginTop: 8 }}>
                      <input value={newOptName} onChange={e => setNewOptName(e.target.value)} onKeyDown={e => e.key === 'Enter' && addOption(g.id)} placeholder="e.g. Extra spicy" style={field} autoFocus />
                      <input value={newOptPrice} onChange={e => setNewOptPrice(e.target.value)} placeholder={`+${currency}`} type="number" inputMode="decimal" step="0.01" style={{ ...field, width: 84 }} />
                      <button onClick={() => addOption(g.id)} style={btn('#7c3aed')}>Add</button>
                    </div>
                  ) : (
                    <button onClick={() => { setAddingTo(g.id); setNewOptName(''); setNewOptPrice(''); }} style={{ background: 'none', border: 'none', color: '#6d28d9', fontSize: 13, fontWeight: 700, cursor: 'pointer', marginTop: 8, padding: 0 }}>+ Add an option</button>
                  )}
                  <div style={{ ...hint, marginTop: 6 }}>Changing these options changes them on every dish that uses "{g.name}".</div>
                </div>
              ))}

              {others.length > 0 && (
                <div>
                  <label style={label}>Use one you already made</label>
                  <div className="flex flex-wrap gap-2">
                    {others.map(g => (
                      <button key={g.id} onClick={() => setGroups([...assigned, g.id])} style={chip(false, '')}>+ {g.name}</button>
                    ))}
                  </div>
                </div>
              )}

              <div>
                <label style={label}>Make a new one</label>
                <div className="flex gap-2">
                  <input value={newGroupName} onChange={e => setNewGroupName(e.target.value)} placeholder="e.g. Spice level" style={field} />
                  <select value={newGroupType} onChange={e => setNewGroupType(e.target.value)} style={{ ...field, width: 120 }}>
                    <option value="single">Pick one</option>
                    <option value="multi">Pick any</option>
                    <option value="toggle">Yes / No</option>
                  </select>
                  <button onClick={createGroup} style={btn('#7c3aed')}>+ Add</button>
                </div>
              </div>
            </>
          )}
        </Fold>

        <Fold title="Labels & kitchen info" summary={extrasSummary} open={open === 'extras'} onToggle={() => toggle('extras')}>
          <div className="flex flex-wrap gap-2">
            <button style={chip(popular, '#ca8a04')} onClick={() => setPopular(!popular)}>⭐ Popular</button>
            <button style={chip(special, '#dc2626')} onClick={() => setSpecial(!special)}>🏷️ On special</button>
            <button style={chip(alcohol, '#7c3aed')} onClick={() => setAlcohol(!alcohol)}>🍷 Alcohol</button>
          </div>
          {special && (
            <div style={{ width: 160 }}>
              <label style={label}>Special price ({currency})</label>
              <input value={specialPrice} onChange={e => setSpecialPrice(e.target.value)} placeholder="0.00" type="number" inputMode="decimal" step="0.01" style={field} />
            </div>
          )}
          <div className="flex gap-3">
            <div style={{ width: 160 }}>
              <label style={label}>Cooking time (minutes)</label>
              <input value={prepTime} onChange={e => setPrepTime(e.target.value)} placeholder="e.g. 12" type="number" inputMode="numeric" min="0" style={field} />
            </div>
            <div style={{ width: 160 }}>
              <label style={label}>Serves</label>
              <input value={serves} onChange={e => setServes(e.target.value)} placeholder="e.g. 2-3" style={field} />
            </div>
          </div>
        </Fold>

        {/* Removing for good -- deliberately the last thing on the screen */}
        {!isNew && (
          <div style={{ paddingTop: 8 }}>
            {!removing ? (
              <button onClick={() => setRemoving(true)} style={{ background: 'none', border: 'none', color: '#b91c1c', fontSize: 14, fontWeight: 700, cursor: 'pointer', padding: '8px 4px' }}>
                🗑 Remove this dish from the menu for good…
              </button>
            ) : (
              <div style={{ background: '#fef2f2', border: '1px solid #fecaca', borderRadius: 14, padding: 14 }}>
                <div style={{ fontSize: 15, fontWeight: 800, color: '#991b1b' }}>Remove "{item!.name}" for good?</div>
                <div style={{ fontSize: 13, color: '#7f1d1d', marginTop: 6 }}>
                  Its photo, sizes, allergens and translations go with it and can't be brought back. Past sales stay in your reports.
                  If it's only off for now, mark it sold out instead.
                </div>
                <div className="flex flex-wrap gap-2" style={{ marginTop: 12 }}>
                  <button onClick={markSoldOut} style={btn('#fff', '#334155')}>Just mark it sold out</button>
                  <button onClick={removeForGood} style={btn('#dc2626')}>Yes, remove for good</button>
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </Sheet>
  );
}

function SaveFirst({ what, onSave, saving }: { what: string; onSave: () => void; saving: boolean }) {
  return (
    <div>
      <div style={{ fontSize: 14, color: '#475569', marginBottom: 10 }}>Add the dish to the menu first, then you can set up its {what}.</div>
      <button onClick={onSave} disabled={saving} style={btn('#7c3aed')}>{saving ? 'Saving…' : `Add dish and set up ${what}`}</button>
    </div>
  );
}

// ============================================================
// The list
// ============================================================
export default function MenuItemManager({ items, categories, onUpdate }: Props) {
  const [search, setSearch] = useState('');
  const [catFilter, setCatFilter] = useState<number | 'all'>('all');
  const [editor, setEditor] = useState<{ id: number | null } | null>(null);
  const [photoFor, setPhotoFor] = useState<number | null>(null);
  const [showCats, setShowCats] = useState(false);
  const [message, setMessage] = useState<{ kind: 'ok' | 'bad'; text: string } | null>(null);
  const [photoError, setPhotoError] = useState('');
  const [importing, setImporting] = useState(false);
  const importRef = useRef<HTMLInputElement>(null);
  const { settings } = useSettings();
  const currency = settings.currency_symbol || '$';

  const q = search.trim().toLowerCase();
  const visible = useMemo(() => items.filter(i =>
    (catFilter === 'all' || i.category_id === catFilter) &&
    (!q || i.name.toLowerCase().includes(q) || (i.description || '').toLowerCase().includes(q))
  ), [items, catFilter, q]);

  const groups = categories
    .filter(c => catFilter === 'all' || c.id === catFilter)
    .map(c => ({ ...c, items: visible.filter(i => i.category_id === c.id) }))
    .filter(g => g.items.length > 0 || (!q && catFilter !== 'all'));

  const soldOut = items.filter(i => !i.is_active).length;
  const editingItem = editor?.id != null ? items.find(i => i.id === editor.id) ?? null : null;
  const photoItem = photoFor != null ? items.find(i => i.id === photoFor) ?? null : null;

  const toggleSoldOut = async (item: MenuItem) => {
    setMessage(null);
    try {
      await api(`/api/menu/${item.id}`, 'PUT', { is_active: !item.is_active });
      await onUpdate();
    } catch (e: any) {
      setMessage({ kind: 'bad', text: e?.message || 'That did not save. Try again.' });
    }
  };

  const handleExport = async () => {
    try {
      const data = await fetch('/api/menu/export').then(r => r.json());
      const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = 'menu-copy.json';
      a.click();
      URL.revokeObjectURL(url);
    } catch {
      setMessage({ kind: 'bad', text: 'Could not save a copy of the menu. Try again.' });
    }
  };

  const handleImport = async (file: File) => {
    setImporting(true);
    setMessage(null);
    try {
      const result = await api('/api/menu/import', 'POST', JSON.parse(await file.text()));
      await onUpdate();
      setMessage({ kind: 'ok', text: result.items_created ? `Added ${result.items_created} dish${result.items_created !== 1 ? 'es' : ''} from that file.` : 'Nothing new in that file. Every dish in it is already on the menu.' });
    } catch (e: any) {
      setMessage({ kind: 'bad', text: e instanceof SyntaxError ? "That file isn't a menu copy from this POS." : e?.message || 'Could not load that file.' });
    }
    setImporting(false);
    if (importRef.current) importRef.current.value = '';
  };

  const tab = (on: boolean): React.CSSProperties => ({
    background: on ? '#0f172a' : '#fff', color: on ? '#fff' : '#334155', border: on ? '1px solid #0f172a' : '1px solid #e2e8f0',
    borderRadius: 999, padding: '9px 14px', fontSize: 13, fontWeight: 700, cursor: 'pointer', whiteSpace: 'nowrap', flexShrink: 0,
  });

  return (
    <div className="max-w-2xl mx-auto space-y-4">
      {/* Add + search */}
      <div className="flex gap-2">
        <button onClick={() => setEditor({ id: null })} style={{ ...btn('#16a34a'), fontSize: 16, padding: '14px 20px', boxShadow: '0 4px 12px rgba(22,163,74,0.25)' }}>
          + Add a dish
        </button>
        <div className="flex-1" style={{ position: 'relative' }}>
          <input value={search} onChange={e => setSearch(e.target.value)} placeholder="🔍 Find a dish" style={{ ...field, height: '100%' }} />
          {search && (
            <button onClick={() => setSearch('')} aria-label="Clear search" style={{ position: 'absolute', right: 8, top: '50%', transform: 'translateY(-50%)', background: '#f1f5f9', border: 'none', borderRadius: 999, width: 28, height: 28, cursor: 'pointer', color: '#475569' }}>✕</button>
          )}
        </div>
      </div>

      {/* Category tabs */}
      <div className="flex flex-wrap gap-2 items-center">
        <button style={tab(catFilter === 'all')} onClick={() => setCatFilter('all')}>All ({items.length})</button>
        {categories.map(c => (
          <button key={c.id} style={tab(catFilter === c.id)} onClick={() => setCatFilter(c.id)}>
            {c.name} ({items.filter(i => i.category_id === c.id).length})
          </button>
        ))}
        <button onClick={() => setShowCats(true)} style={{ ...tab(false), border: '1px dashed #a78bfa', color: '#6d28d9', background: '#f5f3ff' }}>⚙ Categories</button>
      </div>

      {message && (
        <div style={{ background: message.kind === 'ok' ? '#dcfce7' : '#fee2e2', color: message.kind === 'ok' ? '#166534' : '#b91c1c', borderRadius: 10, padding: '10px 12px', fontSize: 13, fontWeight: 600 }}>
          {message.text}
        </div>
      )}

      {soldOut > 0 && !q && (
        <div style={{ fontSize: 13, color: '#b91c1c', fontWeight: 600 }}>
          {soldOut} dish{soldOut !== 1 ? 'es are' : ' is'} marked sold out right now.
        </div>
      )}

      {/* Empty states */}
      {categories.length === 0 && (
        <div style={{ background: '#fff', border: '1px solid #e2e8f0', borderRadius: 14, padding: 24, textAlign: 'center' }}>
          <div style={{ fontSize: 16, fontWeight: 700, color: '#0f172a' }}>Start with a category</div>
          <div style={{ fontSize: 14, color: '#64748b', margin: '6px 0 14px' }}>Dishes live in categories like Noodles, Rice or Drinks. Make one, then add dishes to it.</div>
          <button onClick={() => setShowCats(true)} style={btn('#7c3aed')}>+ Add a category</button>
        </div>
      )}
      {categories.length > 0 && visible.length === 0 && (
        <div style={{ textAlign: 'center', color: '#64748b', padding: '24px 0', fontSize: 14 }}>
          {q ? <>No dish matches "{search}".</> : 'No dishes here yet. Tap "+ Add a dish".'}
        </div>
      )}

      {/* The dishes */}
      {groups.map(group => (
        <div key={group.id}>
          <div className="flex items-baseline gap-2" style={{ marginBottom: 8, paddingLeft: 2 }}>
            <h3 style={{ fontSize: 13, fontWeight: 800, color: '#475569', letterSpacing: 0.6, textTransform: 'uppercase', margin: 0 }}>{group.name}</h3>
            <span style={{ fontSize: 12, color: '#94a3b8' }}>{group.items.length} dish{group.items.length !== 1 ? 'es' : ''}</span>
            {!group.show_in_kitchen && <span style={{ fontSize: 11, color: '#64748b', background: '#f1f5f9', borderRadius: 6, padding: '2px 6px' }}>not sent to kitchen</span>}
          </div>
          <div className="space-y-2">
            {group.items.map(item => (
              <div key={item.id} className="flex items-center gap-3" style={{ background: '#fff', border: '1px solid #e2e8f0', borderRadius: 14, padding: 10 }}>
                <button onClick={() => { setPhotoError(''); setPhotoFor(item.id); }} aria-label={`Photo for ${item.name}`} style={{ background: 'none', border: 'none', padding: 0, cursor: 'pointer', flexShrink: 0, opacity: item.is_active ? 1 : 0.5 }}>
                  <Thumb image={item.image} size={60} />
                </button>

                <button onClick={() => setEditor({ id: item.id })} className="flex-1 min-w-0 text-left" style={{ background: 'none', border: 'none', padding: 0, cursor: 'pointer', opacity: item.is_active ? 1 : 0.5 }}>
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span style={{ fontSize: 16, fontWeight: 700, color: '#0f172a' }}>{item.name}</span>
                    {item.is_popular ? <span title="Popular">⭐</span> : null}
                    {item.is_special ? <span title="On special">🏷️</span> : null}
                    {item.is_alcohol ? <span title="Alcohol">🍷</span> : null}
                  </div>
                  <div style={{ fontSize: 14 }}>
                    {item.variants?.length
                      ? <span style={{ color: '#2563eb', fontWeight: 600 }}>{item.variants.map(v => `${v.name} ${currency}${v.price.toFixed(2)}`).join(' · ')}</span>
                      : <span style={{ color: '#15803d', fontWeight: 700 }}>{currency}{(item.price || 0).toFixed(2)}</span>}
                  </div>
                  {item.description && <div className="truncate" style={{ fontSize: 12, color: '#64748b' }}>{item.description}</div>}
                </button>

                <SoldOutSwitch active={!!item.is_active} onToggle={() => toggleSoldOut(item)} />
                <button onClick={() => setEditor({ id: item.id })} style={{ ...btn('#f1f5f9', '#334155'), padding: '9px 12px', fontSize: 13 }}>Edit</button>
              </div>
            ))}
          </div>
        </div>
      ))}

      {/* Menu copy -- rarely needed, so it sits at the bottom */}
      <div style={{ borderTop: '1px solid #e2e8f0', marginTop: 24, paddingTop: 14 }}>
        <div style={{ fontSize: 13, fontWeight: 700, color: '#475569' }}>Copy of this menu</div>
        <div style={{ fontSize: 12, color: '#64748b', margin: '2px 0 10px' }}>
          Save the whole menu to a file as a spare, or load a menu file from another World Menu POS. Loading only adds dishes that aren't here yet.
        </div>
        <div className="flex gap-2 flex-wrap">
          <button onClick={handleExport} style={{ ...btn('#fff', '#334155'), fontSize: 13, padding: '9px 14px' }}>⬇ Save a copy to a file</button>
          <button onClick={() => importRef.current?.click()} disabled={importing} style={{ ...btn('#fff', '#334155'), fontSize: 13, padding: '9px 14px', opacity: importing ? 0.6 : 1 }}>
            {importing ? 'Loading…' : '⬆ Load from a file'}
          </button>
          <input ref={importRef} type="file" accept=".json" className="hidden" onChange={e => { const f = e.target.files?.[0]; if (f) handleImport(f); }} />
        </div>
      </div>

      {/* Add / change a dish */}
      {editor && (editor.id === null || editingItem) && (
        <DishEditor
          key={editor.id ?? 'new'}
          item={editingItem}
          categories={categories}
          defaultCatId={catFilter !== 'all' ? catFilter : categories[0]?.id ?? 0}
          currency={currency}
          onClose={() => setEditor(null)}
          onUpdate={onUpdate}
          onCreated={(id) => setEditor({ id })}
        />
      )}

      {/* Photo, straight from the list */}
      {photoItem && (
        <Sheet title={`Photo: ${photoItem.name}`} onClose={() => setPhotoFor(null)}>
          <div className="flex flex-col items-center gap-4">
            <Thumb image={photoItem.image} size={220} />
            {photoError && <div style={{ background: '#fee2e2', color: '#b91c1c', borderRadius: 10, padding: '10px 12px', fontSize: 13, fontWeight: 600, width: '100%' }}>{photoError}</div>}
            <div style={{ width: '100%', maxWidth: 320 }}>
              <PhotoButtons
                hasPhoto={!!photoItem.image}
                onError={setPhotoError}
                onPicked={async (filename) => {
                  try {
                    await api(`/api/menu/${photoItem.id}`, 'PUT', { image: filename });
                    await onUpdate();
                    if (filename) setPhotoFor(null);
                  } catch (e: any) {
                    setPhotoError(e?.message || 'The photo did not save. Try again.');
                  }
                }}
              />
            </div>
          </div>
        </Sheet>
      )}

      {/* Categories */}
      {showCats && (
        <Sheet title="Categories" onClose={() => setShowCats(false)}>
          <CategoryManager categories={categories} items={items} onUpdate={onUpdate} />
        </Sheet>
      )}
    </div>
  );
}
