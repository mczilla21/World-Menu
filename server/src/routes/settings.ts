import type { FastifyInstance } from 'fastify';
import { getDb } from '../db/connection.js';
import { broadcastToAll } from '../ws/broadcast.js';
import { logActivity } from '../activity.js';
import { getSession, isManager, settingsFor, pinLockedOut, pinFailed, pinSucceeded, LOCKED_OUT_MESSAGE } from '../auth.js';

let settingsCache: Record<string, string> | null = null;

export function registerSettingsRoutes(app: FastifyInstance) {
  // Get all settings (cached in memory to reduce DB reads on low-spec hardware)
  // Payment keys, backup tokens and the exit PIN are only included for a logged-in
  // manager/owner -- every other device (guest phones included) gets the rest.
  app.get('/api/settings', (req) => {
    if (!settingsCache) {
      const db = getDb();
      const rows = db.prepare('SELECT key, value FROM settings').all() as any[];
      const result: Record<string, string> = {};
      for (const row of rows) result[row.key] = row.value;
      settingsCache = result;
    }
    return settingsFor(getSession(req), settingsCache);
  });

  // Employee auth check for settings — skip if no employees exist (first-time setup)
  function requireEmployeePin(req: any, reply: any): boolean {
    const db = getDb();
    const empCount = (db.prepare("SELECT COUNT(*) as c FROM employees").get() as any)?.c || 0;
    if (empCount === 0) return true; // First-time setup, no employees yet
    if (isManager(getSession(req))) return true; // already logged in as manager/owner on this device
    const pin = req.body?.pin;
    if (!pin) { reply.code(401).send({ error: 'Employee PIN required' }); return false; }
    if (pinLockedOut(req.ip)) { reply.code(429).send({ error: LOCKED_OUT_MESSAGE }); return false; }
    const emp = db.prepare("SELECT id, role FROM employees WHERE pin = ? AND is_active = 1").get(pin) as any;
    if (!emp) { pinFailed(req.ip); reply.code(403).send({ error: 'Invalid PIN' }); return false; }
    pinSucceeded(req.ip);
    if (!['manager', 'owner'].includes(emp.role)) { reply.code(403).send({ error: 'Manager or owner access required' }); return false; }
    return true;
  }

  // Update a setting
  app.put<{ Params: { key: string }; Body: { value: string; pin?: string } }>('/api/settings/:key', (req, reply) => {
    if (!requireEmployeePin(req, reply)) return;
    if (req.params.key === 'session_secret') return reply.code(400).send({ error: 'Not a setting' });
    const db = getDb();
    db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(req.params.key, req.body.value);
    logActivity(req, 'settings_changed', { detail: req.params.key });   // which setting, never its value (some are keys)
    settingsCache = null;
    broadcastToAll({ type: 'SETTINGS_UPDATED' });
    return { ok: true };
  });

  // Batch update settings
  app.put<{ Body: Record<string, string> }>('/api/settings', (req, reply) => {
    if (!requireEmployeePin(req, reply)) return;
    const db = getDb();
    const upsert = db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)');
    for (const [key, value] of Object.entries(req.body)) {
      if (key === 'pin' || key === 'session_secret' || key === 'admin_pin_length') continue; // not real settings
      upsert.run(key, value);
    }
    logActivity(req, 'settings_changed', { detail: Object.keys(req.body).filter(k => k !== 'pin').join(', ').slice(0, 300) });
    settingsCache = null;
    broadcastToAll({ type: 'SETTINGS_UPDATED' });
    return { ok: true };
  });
}
