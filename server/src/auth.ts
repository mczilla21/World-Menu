import crypto from 'crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { getDb } from './db/connection.js';

// ============================================================
// Who is asking?
//
// Every phone and tablet in the building talks to this one server -- staff
// devices AND guests' own phones that scanned a table QR code. Before this
// file existed the server answered every request from every device the same
// way, so a guest's phone could ask for the employee PIN list, the saved
// payment keys or the whole database and get them. The PIN screens only
// lived in the browser.
//
// Now: logging in with a PIN (POST /api/employees/auth) hands back a login
// token, staff screens send it with every request, and anything that isn't
// on the short guest list below is refused without one. Guests can still do
// everything a guest needs: read the menu, place an order (which waits for
// a server to approve it), call a waiter, see their own table's bill.
// ============================================================

export interface Session {
  kind: 'employee' | 'station';
  id: number;
  name: string;
  role: string; // owner | manager | server | kitchen | host
}

const TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function getSecret(): string {
  const db = getDb();
  const row = db.prepare("SELECT value FROM settings WHERE key = 'session_secret'").get() as any;
  if (row?.value) return row.value;
  const secret = crypto.randomBytes(32).toString('hex');
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('session_secret', ?)").run(secret);
  return secret;
}

// The PIN is mixed into the signature, so changing someone's PIN (or
// deactivating them) kills every token they were ever given -- no token list
// to keep, and a server restart doesn't log anyone out mid-service.
function sign(kind: string, id: number, exp: number, pin: string): string {
  return crypto.createHmac('sha256', getSecret()).update(`${kind}.${id}.${exp}.${pin}`).digest('hex').slice(0, 40);
}

export function issueToken(kind: 'employee' | 'station', id: number, pin: string): string {
  const exp = Date.now() + TOKEN_TTL_MS;
  return `${kind === 'employee' ? 'e' : 's'}.${id}.${exp}.${sign(kind, id, exp, pin)}`;
}

export function verifyToken(token: string | undefined | null): Session | null {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 4) return null;
  const kind = parts[0] === 'e' ? 'employee' : parts[0] === 's' ? 'station' : null;
  const id = Number(parts[1]);
  const exp = Number(parts[2]);
  if (!kind || !Number.isInteger(id) || !Number.isFinite(exp) || exp < Date.now()) return null;

  const db = getDb();
  let row: any;
  try {
    row = kind === 'employee'
      ? db.prepare('SELECT id, name, role, pin FROM employees WHERE id = ? AND is_active = 1').get(id)
      : db.prepare('SELECT id, name, pin FROM stations WHERE id = ? AND is_active = 1').get(id);
  } catch { return null; }
  if (!row) return null;

  const expected = Buffer.from(sign(kind, id, exp, String(row.pin)));
  const given = Buffer.from(parts[3]);
  if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) return null;

  return { kind, id, name: row.name, role: kind === 'station' ? 'kitchen' : row.role };
}

export function getSession(req: FastifyRequest): Session | null {
  return ((req as any).session as Session | null) ?? null;
}

export function isManager(s: Session | null): boolean {
  return !!s && (s.role === 'owner' || s.role === 'manager');
}

/** True until the setup wizard has created the first account -- nothing to protect yet. */
export function noEmployeesYet(): boolean {
  try {
    return ((getDb().prepare('SELECT COUNT(*) as c FROM employees').get() as any)?.c || 0) === 0;
  } catch { return true; }
}

// ------------------------------------------------------------
// PIN guessing brake. A 4-digit PIN is only 10,000 possibilities; with no
// limit a script on the wifi tries them all in seconds. Ten wrong PINs from
// one device inside five minutes locks that device out until the five
// minutes are up. Real staff fat-fingering a PIN never get near that.
// ------------------------------------------------------------
const FAIL_WINDOW_MS = 5 * 60 * 1000;
const FAIL_LIMIT = 10;
const failures = new Map<string, { count: number; first: number }>();

export function pinLockedOut(ip: string): boolean {
  const f = failures.get(ip);
  if (!f) return false;
  if (Date.now() - f.first > FAIL_WINDOW_MS) { failures.delete(ip); return false; }
  return f.count >= FAIL_LIMIT;
}

export function pinFailed(ip: string) {
  const f = failures.get(ip);
  if (!f || Date.now() - f.first > FAIL_WINDOW_MS) failures.set(ip, { count: 1, first: Date.now() });
  else f.count++;
}

export function pinSucceeded(ip: string) {
  failures.delete(ip);
}

export const LOCKED_OUT_MESSAGE = 'Too many wrong PINs. Wait a few minutes and try again.';

// ------------------------------------------------------------
// Settings a browser should never be handed unless a manager/owner is
// logged in on it: payment keys, backup tokens, the exit PIN.
// ------------------------------------------------------------
const SECRET_KEY = /secret|token|service_key|password|api_key/i;

export function settingsFor(session: Session | null, all: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  const manager = isManager(session) || noEmployeesYet();
  for (const [key, value] of Object.entries(all)) {
    if (key === 'session_secret') continue;
    if (manager) { out[key] = value; continue; }
    if (key === 'admin_pin' || SECRET_KEY.test(key)) continue;
    // The screens only need to know WHICH kind of license this is, not the key itself.
    if (key === 'license_key') { out[key] = value.startsWith('WM-') ? 'WM-HIDDEN' : value === 'OWNER' ? 'OWNER' : ''; continue; }
    out[key] = value;
  }
  // The "enter PIN to leave customer mode" pad needs to know how many dots to draw.
  out.admin_pin_length = String((all.admin_pin || '').length);
  return out;
}

// ------------------------------------------------------------
// What a device with NO login may do. Everything else under /api/ needs a
// staff token. Keep this list short and boring.
// ------------------------------------------------------------
const PUBLIC: Array<[string, RegExp]> = [
  // Signing in / clocking (each checks the PIN itself)
  ['POST', /^\/api\/employees\/(auth|clock-in|clock-out)$/],
  ['POST', /^\/api\/auth\/verify-exit-pin$/],
  // These check a manager/owner PIN in the request body themselves
  ['PUT', /^\/api\/settings(\/[^/]+)?$/],
  ['POST', /^\/api\/reset-financial-data$/],

  // App shell
  ['GET', /^\/api\/settings$/],          // secrets stripped for non-managers
  ['GET', /^\/api\/employees$/],         // PINs stripped for non-managers
  ['GET', /^\/api\/(version|server-info|license)$/],
  ['GET', /^\/api\/payments\/provider$/],

  // Guest menu
  ['GET', /^\/api\/(menu|categories|combos|modifier-groups|floor-tables|tax-rates|packaging-options)$/],
  ['GET', /^\/api\/menu\/\d+\/(modifier-groups|variants)$/],
  ['GET', /^\/api\/categories\/\d+\/modifier-groups$/],
  ['GET', /^\/api\/modifier-groups\/\d+\/items$/],
  ['GET', /^\/api\/menu-schedules\/current$/],
  ['GET', /^\/api\/translations(\/[a-z_]+)?$/],

  // Guest ordering -- a guest's order is forced to "needs server approval" in routes/orders.ts
  ['POST', /^\/api\/orders$/],
  ['GET', /^\/api\/orders\/table\/[^/]+\/bill$/],
  ['GET', /^\/api\/orders\/customer\/[^/]+$/],
  ['POST', /^\/api\/service\/call-waiter$/],
  ['POST', /^\/api\/printer\/receipt$/],

  // The Android tap-to-pay app has no login screen of its own yet
  ['POST', /^\/api\/payments\/stripe\/terminal\/(connection-token|create-intent|capture)$/],
];

// Logged-in staff can do the rest -- except these, which need a manager or owner.
const MANAGER_ONLY: Array<[string | null, RegExp]> = [
  [null, /^\/api\/backup\//],
  [null, /^\/api\/apply-update$/],
  ['GET', /^\/api\/employees\/all$/],
  ['POST', /^\/api\/employees$/],
  ['PUT', /^\/api\/employees\/\d+$/],
  ['DELETE', /^\/api\/employees\/\d+$/],
  ['GET', /^\/api\/stations\/all$/],
  ['POST', /^\/api\/stations$/],
  ['PUT', /^\/api\/stations\/\d+$/],
  ['DELETE', /^\/api\/stations\/\d+$/],
  ['POST', /^\/api\/time-entries$/],
  ['PUT', /^\/api\/time-entries\/\d+$/],
  ['DELETE', /^\/api\/time-entries\/\d+$/],
  ['POST', /^\/api\/menu\/import$/],
  // Building the menu is the boss's job. (Marking a dish sold out is NOT on this list:
  // PUT /api/menu/:id checks for itself, so the kitchen can still 86 a dish.)
  ['POST', /^\/api\/menu$/],
  ['DELETE', /^\/api\/menu\/\d+$/],
  ['POST', /^\/api\/menu\/\d+\/variants$/],
  ['PUT', /^\/api\/menu\/\d+\/(allergens|modifier-groups)$/],
  ['PUT', /^\/api\/variants\/\d+$/],
  ['DELETE', /^\/api\/variants\/\d+$/],
  ['POST', /^\/api\/(categories|modifier-groups|modifiers|combos)$/],
  ['PUT', /^\/api\/(categories|modifier-groups|modifiers|combos)\/\d+$/],
  ['DELETE', /^\/api\/(categories|modifier-groups|modifiers|combos|combo-slots)\/\d+$/],
  ['POST', /^\/api\/daily-reset$/],
];

const matches = (list: Array<[string | null, RegExp]>, method: string, path: string) =>
  list.some(([m, re]) => (m === null || m === method) && re.test(path));

export function registerAuth(app: FastifyInstance) {
  app.addHook('onRequest', async (req, reply) => {
    const path = req.url.split('?')[0];
    if (!path.startsWith('/api/') || req.method === 'OPTIONS') return;

    // Header from the app's own requests; query param for the few things a browser
    // opens directly (the card-payment popup, the "Download Backup" link).
    const header = req.headers['x-wm-token'];
    const token = (Array.isArray(header) ? header[0] : header) || (req.query as any)?.wm_token;
    const session = verifyToken(token);
    (req as any).session = session;

    if (noEmployeesYet()) return;   // first-run setup wizard

    if (session) {
      if (matches(MANAGER_ONLY, req.method, path) && !isManager(session)) {
        return reply.code(403).send({ error: 'manager_required', message: 'Manager or owner login required' });
      }
      return;
    }

    if (matches(PUBLIC, req.method, path)) return;
    return reply.code(401).send({ error: 'auth_required', message: 'Staff login required' });
  });

  // "Enter PIN to leave customer mode" on a table tablet. Used to compare against a PIN
  // the server had already sent to the browser, which meant anyone could read it there.
  app.post<{ Body: { pin?: string } }>('/api/auth/verify-exit-pin', (req, reply) => {
    if (pinLockedOut(req.ip)) return reply.code(429).send({ ok: false, error: LOCKED_OUT_MESSAGE });
    const pin = String(req.body?.pin || '');
    const db = getDb();
    const adminPin = (db.prepare("SELECT value FROM settings WHERE key = 'admin_pin'").get() as any)?.value || '';
    const boss = pin ? db.prepare("SELECT id FROM employees WHERE pin = ? AND is_active = 1 AND role IN ('owner','manager')").get(pin) : null;
    if (pin && ((adminPin && pin === adminPin) || boss)) { pinSucceeded(req.ip); return { ok: true }; }
    pinFailed(req.ip);
    return { ok: false };
  });
}
