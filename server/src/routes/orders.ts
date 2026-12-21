import type { FastifyInstance, FastifyReply } from 'fastify';
import { getDb } from '../db/connection.js';
import { broadcastToRole, broadcastToAll, broadcastToTable } from '../ws/broadcast.js';
import { getPrinterSettings, printReceipt } from '../printer.js';
import { getSession, noEmployeesYet } from '../auth.js';
import { logActivity, summarizeItems, money } from '../activity.js';

// Today's date on the restaurant's own clock. This used to be the UTC date, which rolls
// over in the early evening in US time zones -- so the daily order counter reset in the
// middle of dinner service and the same order number got handed out twice in one night.
export function localDateKey(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function generateOrderNumber(): string {
  const db = getDb();
  const today = localDateKey();
  const prefix = (db.prepare("SELECT value FROM settings WHERE key = 'order_prefix'").get() as any)?.value || 'A';

  // Atomic — no separate BEGIN needed, works inside or outside a transaction
  db.prepare("INSERT INTO order_sequence (date_key, last_number) VALUES (?, 1) ON CONFLICT(date_key) DO UPDATE SET last_number = last_number + 1").run(today);
  const num = (db.prepare('SELECT last_number FROM order_sequence WHERE date_key = ?').get(today) as any).last_number;

  return `${prefix}${String(num).padStart(3, '0')}`;
}

function getOrderWithItems(orderId: number) {
  const db = getDb();
  const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId) as any;
  if (!order) return null;
  order.items = db.prepare('SELECT * FROM order_items WHERE order_id = ?').all(orderId);
  order.packaging = db.prepare(`
    SELECT p.name FROM order_packaging op
    JOIN packaging_options p ON op.packaging_option_id = p.id
    WHERE op.order_id = ?
  `).all(orderId).map((r: any) => r.name);
  return order;
}

function allKitchenItemsDone(orderId: number): boolean {
  const db = getDb();
  const remaining = db.prepare(`
    SELECT COUNT(*) as count FROM order_items
    WHERE order_id = ? AND show_in_kitchen = 1 AND is_done = 0
  `).get(orderId) as any;
  return remaining.count === 0;
}

export function registerOrderRoutes(app: FastifyInstance) {
  // Create order
  app.post<{
    Body: {
      table_number: string;
      source?: string;
      order_type?: string;
      customer_name?: string;
      tip_amount?: number;
      items: Array<{
        menu_item_id: number; item_name: string; quantity: number;
        show_in_kitchen: boolean; notes?: string; customer_number?: number;
        item_price?: number; variant_name?: string;
        combo_id?: number; combo_slot_label?: string;
      }>;
    };
  }>('/api/orders', (req) => {
    const db = getDb();
    const {
      table_number, items,
      order_type = 'dine_in', customer_name = '', tip_amount = 0,
    } = req.body;
    // Only a logged-in staff device can send an order straight to the kitchen. Anything
    // from a device with no staff login (a guest's phone, a table tablet) is a customer
    // order no matter what it claims to be, and waits for a server to approve it.
    const source = (getSession(req) || noEmployeesYet()) ? (req.body.source || 'server') : 'customer';
    // Guard against a genuine double-submit (the same tap/request landing twice --
    // a network retry, a double-tap) without also swallowing a second, DIFFERENT
    // order that lands on the same table in the same window (e.g. two staff both
    // opening a brand-new table within 5 seconds of each other). Compare the
    // incoming items against what's already on the recent order: identical items
    // means it's the same submission retried, so no-op; different items means
    // it's a real second order, so merge it in instead of silently dropping it.
    const recent = db.prepare(
      "SELECT id FROM orders WHERE table_number = ? AND created_at > datetime('now', 'localtime', '-5 seconds') AND closed = 0"
    ).get(table_number) as any;
    if (recent) {
      const sig = (arr: any[]) => JSON.stringify(
        arr.map(i => [i.menu_item_id, i.item_name, i.quantity, i.customer_number || 0, i.variant_name || '', i.notes || '']).sort()
      );
      const existingItems = db.prepare(
        'SELECT menu_item_id, item_name, quantity, customer_number, variant_name, notes FROM order_items WHERE order_id = ?'
      ).all(recent.id) as any[];
      if (sig(existingItems) === sig(items)) {
        return getOrderWithItems(recent.id);
      }
    }
    // (Merging is for staff only: a guest's items must not ride into the kitchen on the
    // back of an order that was already approved -- theirs becomes its own pending order.)
    if (recent && source !== 'customer') {

      const insertMergedItem = db.prepare(
        `INSERT INTO order_items (order_id, menu_item_id, item_name, quantity, show_in_kitchen,
         notes, customer_number, item_price, variant_name, combo_id, combo_slot_label)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      db.exec('BEGIN');
      try {
        for (const item of items) {
          insertMergedItem.run(recent.id, item.menu_item_id, item.item_name, item.quantity,
            item.show_in_kitchen ? 1 : 0, item.notes || '', item.customer_number || 0,
            item.item_price || 0, item.variant_name || '', item.combo_id || null, item.combo_slot_label || '');
        }
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
      const merged = getOrderWithItems(recent.id);
      logActivity(req, 'items_added', { table: table_number, orderId: recent.id, detail: summarizeItems(items) });
      broadcastToRole('kitchen', { type: 'ORDER_UPDATED', order: merged });
      broadcastToRole('server', { type: 'ORDER_UPDATED', order: merged });
      return merged;
    }

    // Validate item prices and quantities
    for (const item of items) {
      if (typeof item.item_price !== 'number' || item.item_price < 0) item.item_price = 0;
      if (typeof item.quantity !== 'number' || item.quantity < 1) item.quantity = 1;
      item.quantity = Math.floor(item.quantity);
    }

    const insertOrder = db.prepare(
      'INSERT INTO orders (order_number, table_number, source, order_type, customer_name, tip_amount, needs_approval, employee_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    );
    const insertItem = db.prepare(
      `INSERT INTO order_items (order_id, menu_item_id, item_name, quantity, show_in_kitchen,
       notes, customer_number, item_price, variant_name, combo_id, combo_slot_label)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );

    let orderId: number;
    db.exec('BEGIN');
    try {
      const order_number = generateOrderNumber();
      const needsApproval = (source === 'customer') ? 1 : 0;
      const sender = getSession(req);
      const orderResult = insertOrder.run(order_number, table_number, source, order_type, customer_name, tip_amount, needsApproval,
        sender?.kind === 'employee' ? sender.id : null);
      orderId = Number(orderResult.lastInsertRowid);
      for (const item of items) {
        insertItem.run(orderId, item.menu_item_id, item.item_name, item.quantity,
          item.show_in_kitchen ? 1 : 0, item.notes || '', item.customer_number || 0,
          item.item_price || 0, item.variant_name || '', item.combo_id || null, item.combo_slot_label || '');
      }
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }

    const order = getOrderWithItems(orderId!);
    logActivity(req, source === 'customer' ? 'guest_order' : 'order_sent', {
      table: table_number, orderId: orderId!,
      detail: `#${order.order_number}: ${summarizeItems(items)}${source === 'customer' ? ' -- waiting for approval' : ''}`,
    });

    if (source === 'customer') {
      // Customer orders need server approval first
      broadcastToRole('server', { type: 'ORDER_NEEDS_APPROVAL', order });
    } else {
      // Server/staff orders go straight to kitchen + notify floor plan
      broadcastToRole('kitchen', { type: 'NEW_ORDER', order });
      broadcastToRole('server', { type: 'NEW_ORDER', order });
    }

    // Auto-print kitchen ticket if configured (only for non-customer / approved orders)
    if (source !== 'customer') try {
      const ps = getPrinterSettings();
      if (ps.auto_print_kitchen && ps.kitchen_ip) {
        const settingsRow = db.prepare("SELECT value FROM settings WHERE key = 'restaurant_name'").get() as any;
        const kitchenItems = order.items.filter((i: any) => i.show_in_kitchen);
        if (kitchenItems.length > 0) {
          printReceipt(ps.kitchen_ip, ps.kitchen_port, {
            restaurant_name: settingsRow?.value || 'Restaurant',
            table_number: order.table_number,
            order_number: order.order_number,
            items: kitchenItems,
            subtotal: 0,
            type: 'kitchen',
            date: new Date().toLocaleString(),
          }).catch(() => {});
        }
      }
    } catch {}

    return order;
  });

  // Approve a customer order (sends it to kitchen)
  app.patch<{ Params: { id: string }; Body: { employee_id?: number } }>('/api/orders/:id/approve', (req) => {
    const db = getDb();
    const orderId = Number(req.params.id);
    db.prepare("UPDATE orders SET needs_approval = 0, approved_by = ?, approved_at = datetime('now', 'localtime') WHERE id = ?")
      .run(req.body?.employee_id || (getSession(req)?.kind === 'employee' ? getSession(req)!.id : null), orderId);

    const order = getOrderWithItems(orderId);
    logActivity(req, 'order_approved', { table: order?.table_number, orderId, detail: `#${order?.order_number}: ${summarizeItems(order?.items || [])}` });
    broadcastToRole('kitchen', { type: 'NEW_ORDER', order });
    broadcastToRole('server', { type: 'NEW_ORDER', order });
    broadcastToTable(order.table_number, { type: 'ORDER_APPROVED', orderId });

    // Auto-print kitchen ticket now that it's approved
    try {
      const ps = getPrinterSettings();
      if (ps.auto_print_kitchen && ps.kitchen_ip) {
        const settingsRow = db.prepare("SELECT value FROM settings WHERE key = 'restaurant_name'").get() as any;
        const kitchenItems = order.items.filter((i: any) => i.show_in_kitchen);
        if (kitchenItems.length > 0) {
          printReceipt(ps.kitchen_ip, ps.kitchen_port, {
            restaurant_name: settingsRow?.value || 'Restaurant',
            table_number: order.table_number,
            order_number: order.order_number,
            items: kitchenItems,
            subtotal: 0,
            type: 'kitchen',
            date: new Date().toLocaleString(),
          }).catch(() => {});
        }
      }
    } catch {}

    return { ok: true };
  });

  // Reject a customer order
  app.patch<{ Params: { id: string }; Body: { reason?: string } }>('/api/orders/:id/reject', (req, reply) => {
    const db = getDb();
    const orderId = Number(req.params.id);
    const order = getOrderWithItems(orderId);
    if (!order) return reply.code(404).send({ error: 'Order not found' });

    const tableNum = order.table_number;
    db.prepare("DELETE FROM order_items WHERE order_id = ?").run(orderId);
    db.prepare("DELETE FROM orders WHERE id = ?").run(orderId);

    logActivity(req, 'order_rejected', { table: tableNum, orderId, detail: `#${order.order_number}: ${summarizeItems(order.items || [])}${req.body?.reason ? ' -- ' + req.body.reason : ''}` });
    broadcastToTable(tableNum, { type: 'ORDER_REJECTED', orderId, reason: req.body?.reason || 'Order declined by server' });

    return { ok: true };
  });

  // Get pending approval orders
  app.get('/api/orders/pending-approval', () => {
    const db = getDb();
    const orders = db.prepare("SELECT * FROM orders WHERE needs_approval = 1 AND status = 'active' AND is_archived = 0 ORDER BY created_at ASC").all() as any[];
    return orders.map(o => {
      o.items = db.prepare('SELECT * FROM order_items WHERE order_id = ?').all(o.id);
      return o;
    });
  });

  // List active orders
  app.get('/api/orders/active', () => {
    const db = getDb();
    const orders = db.prepare("SELECT * FROM orders WHERE status = 'active' AND closed = 0 AND is_archived = 0 ORDER BY created_at ASC").all() as any[];
    return orders.map(o => {
      o.items = db.prepare('SELECT * FROM order_items WHERE order_id = ?').all(o.id);
      return o;
    });
  });

  // List finished orders
  app.get('/api/orders/finished', () => {
    const db = getDb();
    const orders = db.prepare("SELECT * FROM orders WHERE status = 'finished' AND is_archived = 0 AND date(created_at) >= date('now', '-7 days', 'localtime') ORDER BY finished_at DESC LIMIT 200").all() as any[];
    return orders.map(o => {
      o.items = db.prepare('SELECT * FROM order_items WHERE order_id = ?').all(o.id);
      return o;
    });
  });

  // Remove item from order (server correction)
  app.delete<{ Params: { id: string } }>('/api/order-items/:id', (req, reply) => {
    const db = getDb();
    const item = db.prepare('SELECT * FROM order_items WHERE id = ?').get(Number(req.params.id)) as any;
    if (!item) return reply.code(404).send({ error: 'Not found' });

    const parent = db.prepare('SELECT table_number, order_number FROM orders WHERE id = ?').get(item.order_id) as any;
    db.prepare('DELETE FROM order_items WHERE id = ?').run(req.params.id);
    logActivity(req, 'item_removed', { table: parent?.table_number, orderId: item.order_id, detail: `#${parent?.order_number}: ${summarizeItems([item])}` });

    // Check if order is now empty
    const remaining = db.prepare('SELECT COUNT(*) as count FROM order_items WHERE order_id = ?').get(item.order_id) as any;
    if (remaining.count === 0) {
      db.prepare('DELETE FROM orders WHERE id = ?').run(item.order_id);
      broadcastToRole('kitchen', { type: 'ORDER_REMOVED', orderId: item.order_id });
      broadcastToRole('server', { type: 'ORDER_REMOVED', orderId: item.order_id });
    } else {
      const order = getOrderWithItems(item.order_id);
      broadcastToRole('kitchen', { type: 'ORDER_UPDATED', order, newItemIds: [] });
      broadcastToRole('server', { type: 'ORDER_UPDATED', order });
    }

    return { ok: true };
  });

  // Mark item as done
  app.patch<{ Params: { id: string } }>('/api/order-items/:id/done', (req, reply) => {
    const db = getDb();
    const item = db.prepare('SELECT * FROM order_items WHERE id = ?').get(Number(req.params.id)) as any;
    if (!item) return reply.code(404).send({ error: 'Not found' });

    db.prepare('UPDATE order_items SET is_done = 1 WHERE id = ?').run(req.params.id);

    const allDone = allKitchenItemsDone(item.order_id);
    broadcastToRole('kitchen', { type: 'ITEM_DONE', itemId: item.id, orderId: item.order_id, allDone });

    // Notify customer
    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(item.order_id) as any;
    if (order?.table_number) {
      broadcastToTable(order.table_number, { type: 'ITEM_DONE', itemId: item.id, orderId: item.order_id, allDone });
    }

    return { ok: true, allDone };
  });

  // Undo item done
  app.patch<{ Params: { id: string } }>('/api/order-items/:id/undone', (req, reply) => {
    const db = getDb();
    const item = db.prepare('SELECT * FROM order_items WHERE id = ?').get(Number(req.params.id)) as any;
    if (!item) return reply.code(404).send({ error: 'Not found' });

    db.prepare('UPDATE order_items SET is_done = 0 WHERE id = ?').run(req.params.id);

    db.prepare("UPDATE orders SET status = 'active', finished_at = NULL WHERE id = ? AND status = 'finished'")
      .run(item.order_id);

    const order = getOrderWithItems(item.order_id);
    broadcastToRole('kitchen', { type: 'ITEM_UNDONE', itemId: item.id, orderId: item.order_id, order });

    return { ok: true };
  });

  // Complete an order (manual)
  app.patch<{ Params: { id: string } }>('/api/orders/:id/complete', (req) => {
    const db = getDb();
    db.prepare("UPDATE orders SET status = 'finished', customer_status = 'ready', finished_at = datetime('now', 'localtime') WHERE id = ? AND status = 'active'")
      .run(req.params.id);
    const order = getOrderWithItems(Number(req.params.id));
    logActivity(req, 'order_ready', { table: order?.table_number, orderId: Number(req.params.id), detail: `#${order?.order_number}` });
    broadcastToRole('kitchen', { type: 'ORDER_FINISHED', order });
    broadcastToRole('server', { type: 'ORDER_READY', order });
    if (order?.table_number) {
      broadcastToTable(order.table_number, { type: 'ORDER_READY', orderId: order.id, orderNumber: order.order_number, tableNumber: order.table_number });
    }
    return { ok: true };
  });

  // Record payment method and tax on an order
  app.patch<{ Params: { id: string }; Body: { payment_method?: string; tax_amount?: number; tip_amount?: number } }>('/api/orders/:id/payment', (req, reply) => {
    const db = getDb();
    const b = req.body;
    const existing = db.prepare('SELECT * FROM orders WHERE id = ?').get(Number(req.params.id)) as any;
    if (!existing) return reply.code(404).send({ error: 'Not found' });

    const updates: string[] = [];
    const values: any[] = [];
    if (b.payment_method) { updates.push('payment_method = ?'); values.push(b.payment_method); }
    if (b.tax_amount !== undefined) { updates.push('tax_amount = ?'); values.push(b.tax_amount); }
    if (b.tip_amount !== undefined) { updates.push('tip_amount = ?'); values.push(b.tip_amount); }

    if (updates.length > 0) {
      values.push(req.params.id);
      db.prepare(`UPDATE orders SET ${updates.join(', ')} WHERE id = ?`).run(...values);
    }
    return { ok: true };
  });

  // Update customer-facing status
  app.patch<{ Params: { id: string }; Body: { status?: string; customer_status?: string } }>('/api/orders/:id/customer-status', (req, reply) => {
    const db = getDb();
    // The kitchen screen sends this as "customer_status"; this route only read "status",
    // so "Mark Preparing" crashed here and never saved or reached the guest's screen.
    const status = req.body?.status ?? req.body?.customer_status;
    if (!status) return reply.code(400).send({ error: 'status required' });
    db.prepare('UPDATE orders SET customer_status = ? WHERE id = ?').run(status, req.params.id);
    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(Number(req.params.id)) as any;
    if (order?.table_number) {
      broadcastToTable(order.table_number, { type: 'ORDER_STATUS_CHANGED', orderId: order.id, customer_status: status });
    }
    broadcastToRole('kitchen', { type: 'ORDER_STATUS_CHANGED', orderId: Number(req.params.id), customer_status: status });
    return { ok: true };
  });

  // Update tip
  app.patch<{ Params: { id: string }; Body: { tip_amount: number } }>('/api/orders/:id/tip', (req) => {
    const tipAmount = Math.max(0, Number(req.body.tip_amount) || 0);
    getDb().prepare('UPDATE orders SET tip_amount = ? WHERE id = ?').run(tipAmount, req.params.id);
    return { ok: true };
  });

  // Get bill for a table (all unclosed orders)
  app.get<{ Params: { tableNumber: string } }>('/api/orders/table/:tableNumber/bill', (req) => {
    const db = getDb();
    const orders = db.prepare(
      "SELECT * FROM orders WHERE table_number = ? AND closed = 0 ORDER BY created_at ASC"
    ).all(req.params.tableNumber) as any[];

    let grandTotal = 0;
    let tipTotal = 0;
    for (const o of orders) {
      o.items = db.prepare('SELECT * FROM order_items WHERE order_id = ?').all(o.id);
      o.subtotal = o.items.reduce((s: number, i: any) => s + (i.item_price * i.quantity), 0);
      grandTotal += o.subtotal;
      tipTotal += o.tip_amount || 0;
    }

    return { orders, grandTotal, tipTotal };
  });

  // Set packaging on an order
  app.post<{ Params: { id: string }; Body: { packaging_option_ids: number[] } }>('/api/orders/:id/packaging', (req) => {
    const db = getDb();
    const orderId = Number(req.params.id);
    db.prepare('DELETE FROM order_packaging WHERE order_id = ?').run(orderId);
    const insert = db.prepare('INSERT OR IGNORE INTO order_packaging (order_id, packaging_option_id) VALUES (?, ?)');
    for (const pid of req.body.packaging_option_ids) {
      insert.run(orderId, pid);
    }
    return { ok: true };
  });

  // Customer orders for a table
  app.get<{ Params: { tableNumber: string } }>('/api/orders/customer/:tableNumber', (req) => {
    const db = getDb();
    const orders = db.prepare(
      "SELECT * FROM orders WHERE table_number = ? AND closed = 0 ORDER BY created_at DESC"
    ).all(req.params.tableNumber) as any[];
    return orders.map(o => {
      o.items = db.prepare('SELECT * FROM order_items WHERE order_id = ?').all(o.id);
      return o;
    });
  });

  // Add items to existing order
  app.post<{
    Params: { id: string };
    Body: {
      items: Array<{
        menu_item_id: number; item_name: string; quantity: number;
        show_in_kitchen: boolean; notes?: string; customer_number?: number;
        item_price?: number; variant_name?: string;
        combo_id?: number; combo_slot_label?: string;
      }>;
    };
  }>('/api/orders/:id/add-items', (req, reply) => {
    const db = getDb();
    const orderId = Number(req.params.id);
    const { items } = req.body;

    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId) as any;
    if (!order) return reply.code(404).send({ error: 'Order not found' });

    const insertItem = db.prepare(
      `INSERT INTO order_items (order_id, menu_item_id, item_name, quantity, show_in_kitchen,
       notes, customer_number, item_price, variant_name, combo_id, combo_slot_label)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );

    const newItemIds: number[] = [];

    db.exec('BEGIN');
    try {
      if (order.status === 'finished') {
        db.prepare("UPDATE orders SET status = 'active', finished_at = NULL WHERE id = ?").run(orderId);
      }
      for (const item of items) {
        const result = insertItem.run(orderId, item.menu_item_id, item.item_name, item.quantity,
          item.show_in_kitchen ? 1 : 0, item.notes || '', item.customer_number || 0,
          item.item_price || 0, item.variant_name || '', item.combo_id || null, item.combo_slot_label || '');
        newItemIds.push(Number(result.lastInsertRowid));
      }
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }

    const updated = getOrderWithItems(orderId);
    logActivity(req, 'items_added', { table: order.table_number, orderId, detail: `#${order.order_number}: ${summarizeItems(items)}` });
    broadcastToRole('kitchen', { type: 'ORDER_UPDATED', order: updated, newItemIds });
    broadcastToRole('server', { type: 'ORDER_UPDATED', order: updated });
    return updated;
  });

  // Get current order for a table
  app.get<{ Params: { tableNumber: string } }>('/api/orders/table/:tableNumber/current', (req) => {
    const db = getDb();
    const { tableNumber } = req.params;

    let order = db.prepare(
      "SELECT * FROM orders WHERE table_number = ? AND status = 'active' AND closed = 0 ORDER BY created_at DESC LIMIT 1"
    ).get(tableNumber) as any;

    if (!order) {
      order = db.prepare(
        "SELECT * FROM orders WHERE table_number = ? AND status = 'finished' AND closed = 0 AND date(created_at) = date('now', 'localtime') ORDER BY finished_at DESC LIMIT 1"
      ).get(tableNumber) as any;
    }

    if (!order) return null;
    order.items = db.prepare('SELECT * FROM order_items WHERE order_id = ?').all(order.id);
    return order;
  });

  // Get single order
  app.get<{ Params: { id: string } }>('/api/orders/:id', (req) => {
    return getOrderWithItems(Number(req.params.id));
  });

  // Close table
  app.post<{ Params: { tableNumber: string }; Body: { mode?: string; payment_method?: string; details?: any } }>('/api/tables/:tableNumber/close', (req) => {
    const db = getDb();
    const { tableNumber } = req.params;
    const mode = req.body?.mode || 'complete';
    const paymentMethod = req.body?.payment_method || '';

    // What's on the table right now, before it's closed -- for the activity record, and
    // so the payment screen's numbers can be stored on the order.
    const open = db.prepare('SELECT id, order_number FROM orders WHERE table_number = ? AND closed = 0 ORDER BY created_at ASC').all(tableNumber) as any[];
    const itemsTotal = open.length === 0 ? 0 : ((db.prepare(
      `SELECT SUM(item_price * quantity) as t FROM order_items WHERE order_id IN (${open.map(() => '?').join(',')})`
    ).get(...open.map(o => o.id)) as any)?.t || 0);
    const orderList = open.map(o => '#' + o.order_number).join(', ');
    const num = (v: any) => (typeof v === 'number' && isFinite(v) && v >= 0 ? v : 0);

    if (mode === 'cancel') {
      if (open.length > 0) logActivity(req, 'table_cancelled', { table: tableNumber, orderId: open[0].id, detail: `${orderList} -- items ${money(itemsTotal)}` });
      db.prepare(
        "UPDATE orders SET closed = 1, status = 'voided', is_archived = 1 WHERE table_number = ? AND closed = 0"
      ).run(tableNumber);
    } else {
      // Complete — close all orders and record the payment method. If none was
      // given, this table was closed without going through Process Payment (e.g.
      // the direct "Close Table" button) -- tag it so it's distinguishable from a
      // real paid closeout instead of looking identical in the data/reports.
      db.prepare(
        "UPDATE orders SET closed = 1, status = 'finished', payment_method = ?, finished_at = COALESCE(finished_at, datetime('now', 'localtime')) WHERE table_number = ? AND closed = 0"
      ).run(paymentMethod || 'closed_without_payment', tableNumber);

      // The payment screen works out discount, tax and tip; until now it never told the
      // server, so those never reached the tax reports. Store them on the table's first
      // order (so sums across the table stay right) and write the payment into the record.
      const d = req.body?.details;
      if (open.length > 0 && paymentMethod && d && typeof d === 'object') {
        db.prepare('UPDATE orders SET discount_amount = ?, tax_amount = ?, tip_amount = ? WHERE id = ?')
          .run(num(d.discount_amount), num(d.tax_amount), num(d.tip_amount), open[0].id);
        const parts = [`${paymentMethod.replace('_', ' ')} ${money(num(d.total))}`, `items ${money(itemsTotal)}`];
        if (num(d.discount_amount) > 0) parts.push(`discount "${String(d.discount_name || '').slice(0, 40)}" -${money(num(d.discount_amount))}`);
        if (num(d.tip_amount) > 0) parts.push(`tip ${money(num(d.tip_amount))}`);
        if (num(d.gift_amount) > 0) parts.push(`gift card ${money(num(d.gift_amount))}`);
        logActivity(req, 'payment_taken', { table: tableNumber, orderId: open[0].id, detail: `${orderList}: ${parts.join(', ')}` });
        if (num(d.discount_amount) > 0) {
          logActivity(req, 'discount_applied', { table: tableNumber, orderId: open[0].id, detail: `"${String(d.discount_name || '').slice(0, 40)}" -${money(num(d.discount_amount))} on ${money(itemsTotal)}` });
        }
      } else if (open.length > 0 && paymentMethod) {
        logActivity(req, 'payment_taken', { table: tableNumber, orderId: open[0].id, detail: `${orderList}: ${paymentMethod.replace('_', ' ')}, items ${money(itemsTotal)}` });
      } else if (open.length > 0) {
        logActivity(req, 'closed_without_payment', { table: tableNumber, orderId: open[0].id, detail: `${orderList} -- unpaid items ${money(itemsTotal)}` });
      }
    }

    broadcastToAll({ type: 'TABLE_CLOSED', tableNumber });
    return { ok: true };
  });

  // Void a single order — records who voided and when
  app.post<{ Params: { id: string }; Body: { employee_name?: string } }>('/api/orders/:id/void', (req, reply) => {
    const db = getDb();
    const id = Number(req.params.id);
    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(id) as any;
    if (!order) return reply.code(404).send({ error: 'Order not found' });
    // Who voided it comes from the verified login, not from a name the browser sends.
    const voidedBy = getSession(req)?.name || req.body?.employee_name || 'Unknown';
    const voidedAt = new Date().toISOString();
    const voidedItems = db.prepare('SELECT item_name, quantity, item_price FROM order_items WHERE order_id = ?').all(id) as any[];
    db.prepare("UPDATE orders SET status = 'voided', is_archived = 1, closed = 1 WHERE id = ?").run(id);
    logActivity(req, 'order_voided', { table: order.table_number, orderId: id, detail: `#${order.order_number}: ${summarizeItems(voidedItems)}` });
    broadcastToAll({ type: 'ORDER_UPDATED', order: getOrderWithItems(id) });
    return { ok: true, voided_by: voidedBy, voided_at: voidedAt };
  });

  // Settle all
  app.post('/api/orders/clear-history', (req) => {
    const db = getDb();
    const openCount = (db.prepare('SELECT COUNT(*) as c FROM orders WHERE closed = 0').get() as any)?.c || 0;
    logActivity(req, 'all_settled', { detail: `${openCount} open order(s) closed at once` });
    db.prepare(
      "UPDATE orders SET closed = 1, status = 'finished', finished_at = COALESCE(finished_at, datetime('now', 'localtime')) WHERE closed = 0 AND status = 'active'"
    ).run();
    db.prepare(
      "UPDATE orders SET closed = 1 WHERE closed = 0 AND status = 'finished'"
    ).run();
    broadcastToAll({ type: 'HISTORY_CLEARED' });
    return { ok: true };
  });

  // Reopen table
  app.post<{ Params: { tableNumber: string } }>('/api/tables/:tableNumber/reopen', (req) => {
    const db = getDb();
    const { tableNumber } = req.params;

    db.prepare(
      "UPDATE orders SET closed = 0 WHERE table_number = ? AND closed = 1 AND date(created_at) = date('now', 'localtime')"
    ).run(tableNumber);

    logActivity(req, 'table_reopened', { table: tableNumber });
    broadcastToAll({ type: 'TABLE_REOPENED', tableNumber });
    return { ok: true };
  });

  // Get receipt data for any order (active or closed)
  app.get<{ Params: { id: string } }>('/api/orders/:id/receipt', (req, reply) => {
    const db = getDb();
    const orderId = Number(req.params.id);
    const order = getOrderWithItems(orderId);
    if (!order) return reply.code(404).send({ error: 'Order not found' });

    const settingsRow = db.prepare("SELECT value FROM settings WHERE key = 'restaurant_name'").get() as any;
    const taxRateRow = db.prepare("SELECT value FROM settings WHERE key = 'tax_rate'").get() as any;
    const restaurantName = settingsRow?.value || 'Restaurant';
    const taxRate = parseFloat(taxRateRow?.value || '0');

    const subtotal = (order.items || []).reduce((s: number, i: any) => s + (i.item_price * i.quantity), 0);
    const taxAmount = order.tax_amount ?? (subtotal * taxRate / 100);
    const tipAmount = order.tip_amount || 0;
    const total = subtotal + taxAmount + tipAmount;

    return {
      restaurant_name: restaurantName,
      order_id: order.id,
      order_number: order.order_number,
      table_number: order.table_number,
      order_type: order.order_type,
      customer_name: order.customer_name,
      items: order.items,
      subtotal,
      tax_amount: taxAmount,
      tip_amount: tipAmount,
      total,
      payment_method: order.payment_method || null,
      created_at: order.created_at,
      status: order.status,
      date: new Date().toLocaleString(),
    };
  });

  // Transfer order to a different table
  app.patch<{ Params: { id: string }; Body: { new_table_number: string } }>('/api/orders/:id/transfer', (req, reply) => {
    const db = getDb();
    const orderId = Number(req.params.id);
    const { new_table_number } = req.body;

    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId) as any;
    if (!order) return reply.code(404).send({ error: 'Order not found' });

    const oldTable = order.table_number;

    // Update all unclosed orders on this table to the new table
    db.prepare('UPDATE orders SET table_number = ? WHERE table_number = ? AND closed = 0').run(new_table_number, oldTable);

    logActivity(req, 'table_transferred', { table: new_table_number, orderId, detail: `${oldTable} -> ${new_table_number}` });
    logActivity(req, 'table_transferred', { table: oldTable, orderId, detail: `${oldTable} -> ${new_table_number}` });
    // Broadcast so both floor plan tiles update
    broadcastToAll({ type: 'TABLE_CLOSED', tableNumber: oldTable });
    broadcastToAll({ type: 'NEW_ORDER', order: getOrderWithItems(orderId) });

    return { ok: true, old_table: oldTable, new_table: new_table_number };
  });
}
