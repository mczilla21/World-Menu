import type { FastifyInstance, FastifyRequest } from 'fastify';
import { getDb } from './db/connection.js';
import { getSession, isManager } from './auth.js';

// ============================================================
// The activity record: who did what, when, from which device.
//
// Any logged-in staff member can work any table -- that's deliberate, the floor
// runs as a team. This record is the other half of that deal: because anyone CAN
// touch any table, the system writes down who actually DID. The "who" comes from
// the login token the server verified (auth.ts), never from a name in the request.
// ============================================================

/** Plain-language label for each action, used by both screens that show the record. */
export const ACTION_LABELS: Record<string, string> = {
  login: 'Logged in',
  order_sent: 'Sent order',
  items_added: 'Added items',
  guest_order: 'Guest placed order',
  order_approved: 'Approved guest order',
  order_rejected: 'Rejected guest order',
  item_removed: 'Removed item',
  item_edited: 'Edited item',
  order_ready: 'Marked order ready',
  order_voided: 'Voided order',
  payment_taken: 'Took payment',
  closed_without_payment: 'Closed WITHOUT payment',
  table_cancelled: 'Cancelled table (orders voided)',
  table_transferred: 'Moved table',
  table_reopened: 'Reopened table',
  all_settled: 'Settled all open tables',
  discount_applied: 'Applied discount',
  refund: 'Refund',
  gift_card_created: 'Created gift card',
  gift_card_redeemed: 'Redeemed gift card',
  cash_drawer: 'Cash drawer',
  item_86: 'Marked sold out',
  item_un86: 'Put back on menu',
  menu_item_added: 'Added dish to menu',
  menu_item_changed: 'Changed dish',
  menu_item_removed: 'Removed dish from menu',
  manual_order: 'Entered manual order',
  settings_changed: 'Changed settings',
  employee_changed: 'Changed team',
  data_reset: 'Wiped sales data',
  day_closed: 'Closed the day',
  backup_restored: 'Restored a backup',
  update_applied: 'Installed update',
};

interface Info { table?: string | null; orderId?: number | null; detail?: string }

export function logActivity(req: FastifyRequest | null, action: string, info: Info = {}) {
  try {
    const session = req ? getSession(req) : null;
    const name = session
      ? (session.kind === 'station' ? `Station: ${session.name}` : session.name)
      : (action === 'guest_order' ? 'Guest' : '');
    const db = getDb();
    const detail = (info.detail || '').slice(0, 500);

    // Settings save on every keystroke in some fields -- don't write the same line
    // over and over for one sitting.
    if (action === 'settings_changed') {
      const last = db.prepare(
        "SELECT id FROM activity_log WHERE action = ? AND detail = ? AND employee_name = ? AND at > datetime('now', 'localtime', '-5 minutes') LIMIT 1"
      ).get(action, detail, name);
      if (last) return;
    }

    db.prepare(
      'INSERT INTO activity_log (employee_id, employee_name, role, device, action, table_number, order_id, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(
      session?.kind === 'employee' ? session.id : null,
      name, session?.role || '', req?.ip || '',
      action, info.table ? String(info.table) : '', info.orderId ?? null, detail,
    );
  } catch (e) {
    // The record must never be the reason an order or a payment fails.
    console.error('activity log failed:', (e as any)?.message);
  }
}

export const money = (n: number) => `$${(Number(n) || 0).toFixed(2)}`;

export function summarizeItems(items: Array<{ quantity?: number; item_name?: string; item_price?: number }>): string {
  const total = items.reduce((s, i) => s + (Number(i.item_price) || 0) * (Number(i.quantity) || 1), 0);
  const names = items.slice(0, 4).map(i => `${i.quantity || 1}x ${i.item_name}`).join(', ');
  return `${names}${items.length > 4 ? `, +${items.length - 4} more` : ''} (${money(total)})`;
}

export function registerActivityRoutes(app: FastifyInstance) {
  // Any staff member can read one table's record (it's shown in the Look up sheet so a
  // teammate picking up a table sees what's been done). The full record is manager/owner.
  app.get<{ Querystring: { table?: string; order_id?: string; employee?: string; action?: string; q?: string; date?: string; limit?: string } }>(
    '/api/activity', (req, reply) => {
      const q = req.query;
      if (!q.table && !q.order_id && !isManager(getSession(req))) {
        return reply.code(403).send({ error: 'manager_required', message: 'Manager or owner login required' });
      }
      const where: string[] = [];
      const args: any[] = [];
      if (q.table) { where.push('table_number = ?'); args.push(q.table); }
      if (q.order_id) { where.push('order_id = ?'); args.push(Number(q.order_id)); }
      if (q.employee) { where.push('employee_name = ?'); args.push(q.employee); }
      if (q.action) { where.push('action = ?'); args.push(q.action); }
      if (q.date) { where.push('date(at) = ?'); args.push(q.date); }
      if (q.q) { where.push('(detail LIKE ? OR employee_name LIKE ? OR table_number LIKE ?)'); const like = `%${q.q}%`; args.push(like, like, like); }
      // A table's record on the floor only needs the current sitting, not last week's.
      if (q.table && !q.date && !isManager(getSession(req))) where.push("at > datetime('now', 'localtime', '-18 hours')");
      const limit = Math.min(Math.max(Number(q.limit) || 200, 1), 1000);
      const rows = getDb().prepare(
        `SELECT * FROM activity_log ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT ${limit}`
      ).all(...args) as any[];
      return rows.map(r => ({ ...r, label: ACTION_LABELS[r.action] || r.action }));
    });

  app.get('/api/activity/people', (req, reply) => {
    if (!isManager(getSession(req))) return reply.code(403).send({ error: 'manager_required' });
    return (getDb().prepare("SELECT DISTINCT employee_name FROM activity_log WHERE employee_name != '' ORDER BY employee_name").all() as any[]).map(r => r.employee_name);
  });
}
