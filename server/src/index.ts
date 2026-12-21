import Fastify from 'fastify';
import fastifyWebsocket from '@fastify/websocket';
import fastifyStatic from '@fastify/static';
import fastifyCors from '@fastify/cors';
import fastifyMultipart from '@fastify/multipart';
import fs from 'fs';
import { config } from './config.js';
import { getDb } from './db/connection.js';
import { broadcastToAll } from './ws/broadcast.js';
import { runMigrations } from './db/migrate.js';
import { registerCategoryRoutes } from './routes/categories.js';
import { registerMenuRoutes } from './routes/menu.js';
import { registerOrderRoutes } from './routes/orders.js';
import { registerModifierRoutes } from './routes/modifiers.js';
import { registerSettingsRoutes } from './routes/settings.js';
import { registerTranslationRoutes } from './routes/translations.js';
import { registerUploadRoutes } from './routes/uploads.js';
import { registerComboRoutes } from './routes/combos.js';
import { registerServiceRoutes } from './routes/service.js';
import { registerReportRoutes } from './routes/reports.js';
import { registerPaymentRoutes } from './routes/payments.js';
import { registerPrinterRoutes } from './routes/printer.js';
import { registerBackupRoutes } from './routes/backup.js';
import { registerPosRoutes } from './routes/pos.js';
import { registerDeliveryRoutes } from './routes/delivery.js';
import { registerFloorPlanRoutes } from './routes/floorplan.js';
import { registerTaxReportRoutes } from './routes/tax-reports.js';
import { registerWebSocket } from './ws/handler.js';
import { runDailyReset } from './daily-reset.js';
import { startAutoDailyLog } from './auto-daylog.js';
import { checkForUpdate, downloadAndApplyUpdate, startUpdateChecker } from './auto-update.js';
import { registerLicenseRoutes, startLicenseChecker } from './routes/license.js';
import { startAutoBackup } from './cloud-backup.js';
import { startKeepAwake, stopKeepAwake } from './keep-awake.js';
import { registerActivityRoutes, logActivity } from './activity.js';
import { registerAuth, pinLockedOut, pinFailed, pinSucceeded, LOCKED_OUT_MESSAGE } from './auth.js';

// Picks the LAN IP tablets/phones actually reach this machine on. Plain "first non-internal
// IPv4" (what both call sites used to do) grabs whichever adapter os.networkInterfaces()
// happens to enumerate first -- on a machine with any virtual adapter installed (Hyper-V's
// "Default Switch", a VPN client, Docker, VirtualBox, WSL) that's very often NOT the real
// wifi/ethernet adapter, so the URL printed at startup, the one baked into QR codes, and the
// printer scanner's target subnet could all silently point at a network nothing else is on.
// Prefer names that don't look virtual; fall back to whatever's there rather than nothing.
async function getLocalLanIp(): Promise<string> {
  const os = await import('os');
  const ifaces = os.networkInterfaces();
  const VIRTUAL_NAME = /virtual|vethernet|hyper-v|vmware|virtualbox|docker|wsl|tailscale|vpn|loopback|tap|tun/i;
  let fallback = '';
  for (const [name, iface] of Object.entries(ifaces)) {
    if (!iface) continue;
    for (const addr of iface) {
      if (addr.family !== 'IPv4' || addr.internal) continue;
      if (!VIRTUAL_NAME.test(name)) return addr.address;
      if (!fallback) fallback = addr.address;
    }
  }
  return fallback || 'localhost';
}

const app = Fastify({ logger: false });

async function start() {
  // Plugins
  await app.register(fastifyCors, { origin: true });
  await app.register(fastifyWebsocket);
  await app.register(fastifyMultipart, { limits: { fileSize: 10 * 1024 * 1024 } });

  // Serve uploaded images
  if (!fs.existsSync(config.uploadsDir)) {
    fs.mkdirSync(config.uploadsDir, { recursive: true });
  }
  await app.register(fastifyStatic, {
    root: config.uploadsDir,
    prefix: '/uploads/',
    decorateReply: false,
  });

  // Serve client in production
  if (fs.existsSync(config.clientDist)) {
    await app.register(fastifyStatic, {
      root: config.clientDist,
      prefix: '/',
      wildcard: false,
      maxAge: '0',
    });

    app.get('/sw.js', (req, reply) => {
      reply.header('Content-Type', 'application/javascript');
      reply.header('Cache-Control', 'no-cache, no-store, must-revalidate');
      return reply.send(`self.addEventListener('install',()=>self.skipWaiting());self.addEventListener('activate',e=>{e.waitUntil(caches.keys().then(k=>Promise.all(k.map(c=>caches.delete(c)))).then(()=>self.registration.unregister()).then(()=>self.clients.matchAll()).then(cl=>cl.forEach(c=>c.navigate(c.url))))});`);
    });

    app.addHook('onSend', (req, reply, payload, done) => {
      if (req.url === '/index.html' || req.url === '/') {
        reply.header('Cache-Control', 'no-cache, no-store, must-revalidate');
      }
      done();
    });

    // SPA fallback
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith('/api/') || req.url.startsWith('/ws')) {
        return reply.status(404).send({ error: 'Not found' });
      }
      reply.header('Cache-Control', 'no-cache, no-store, must-revalidate');
      return reply.sendFile('index.html');
    });
  }

  // Database
  runMigrations();
  // Log DB info for debugging
  try {
    const dbName = (getDb().prepare("SELECT value FROM settings WHERE key = 'restaurant_name'").get() as any)?.value;
    console.log(`  Database: ${config.dbPath}`);
    console.log(`  Restaurant: ${dbName || '(not set)'}`);
  } catch {}

  // Who-is-asking check for every /api/ request -- see auth.ts
  registerAuth(app);

  // Routes
  registerCategoryRoutes(app);
  registerMenuRoutes(app);
  registerOrderRoutes(app);
  registerModifierRoutes(app);
  registerSettingsRoutes(app);
  registerTranslationRoutes(app);
  registerUploadRoutes(app);
  registerComboRoutes(app);
  registerServiceRoutes(app);
  registerReportRoutes(app);
  registerPaymentRoutes(app);
  registerPrinterRoutes(app);
  registerBackupRoutes(app);
  registerPosRoutes(app);
  registerDeliveryRoutes(app);
  registerFloorPlanRoutes(app);
  registerTaxReportRoutes(app);
  registerLicenseRoutes(app);
  registerActivityRoutes(app);
  registerWebSocket(app);

  // Version & update check
  app.get('/api/version', async () => {
    const fs = await import('fs');
    const path = await import('path');
    try {
      const vFile = path.join(config.clientDist, '..', '..', 'version.json');
      const local = JSON.parse(fs.readFileSync(vFile, 'utf8'));
      return local;
    } catch {
      return { version: '1.0.0', build: 1 };
    }
  });

  app.get('/api/check-update', async () => {
    return checkForUpdate();
  });

  app.post('/api/apply-update', async (req) => {
    logActivity(req, 'update_applied');
    return downloadAndApplyUpdate();
  });

  // Server network info (for tablet connection URLs)
  app.get('/api/server-info', async () => {
    const localIp = await getLocalLanIp();
    return { ip: localIp, port: config.port, url: `http://${localIp}:${config.port}` };
  });

  // License system — see routes/license.ts

  // Daily log routes
  app.get('/api/daily-logs', () => {
    return getDb().prepare('SELECT * FROM daily_logs ORDER BY date DESC LIMIT 30').all();
  });

  app.post('/api/daily-reset', (req) => {
    logActivity(req, 'day_closed');
    runDailyReset();
    return { ok: true };
  });

  // Simple owner-only auth check
  function requireOwnerPin(req: any, reply: any): boolean {
    const pin = req.body?.pin;
    if (!pin) { reply.code(401).send({ error: 'Owner PIN required' }); return false; }
    if (pinLockedOut(req.ip)) { reply.code(429).send({ error: LOCKED_OUT_MESSAGE }); return false; }
    const owner = getDb().prepare("SELECT id FROM employees WHERE pin = ? AND role = 'owner' AND is_active = 1").get(pin);
    if (!owner) { pinFailed(req.ip); reply.code(403).send({ error: 'Invalid owner PIN' }); return false; }
    pinSucceeded(req.ip);
    return true;
  }

  // Owner-only: wipe all financial/test data (keeps menu, employees, settings, floor plan)
  app.post('/api/reset-financial-data', (req, reply) => {
    if (!requireOwnerPin(req, reply)) return;
    const db = getDb();
    db.exec('DELETE FROM order_items');
    db.exec('DELETE FROM orders');
    db.exec('DELETE FROM daily_logs');
    db.exec('DELETE FROM time_entries');
    db.exec('DELETE FROM service_calls');
    db.exec('DELETE FROM cash_drawer_sessions');
    db.exec('DELETE FROM refunds');
    // Test activity goes with the test sales; the wipe itself is the first line of the new record.
    db.exec('DELETE FROM activity_log');
    logActivity(req, 'data_reset', { detail: 'Orders, time entries, cash sessions, refunds and the activity record cleared' });
    broadcastToAll({ type: 'HISTORY_CLEARED' });
    return { ok: true, message: 'All financial data cleared' };
  });

  // Start
  await app.listen({ port: config.port, host: config.host });

  // Name the window, so it's findable on the taskbar (the launcher's own title gets
  // replaced with a generic "cmd.exe" as soon as the server process starts).
  process.title = 'World Menu POS - Server (do not close)';

  // Find real local IP for tablet connections
  const localIp = await getLocalLanIp();

  // Advertise on local network via mDNS
  try {
    const { Bonjour } = await import('bonjour-service');
    const bonjour = new Bonjour();
    bonjour.publish({ name: 'World Menu POS', type: 'http', port: config.port, host: 'worldmenu.local' });
    console.log('');
    console.log('  World Menu POS is running!');
    console.log('');
    console.log(`  This computer:  http://localhost:${config.port}`);
    console.log(`  Tablets/Phones: http://${localIp}:${config.port}`);
    console.log(`  Network name:   http://worldmenu.local:${config.port}`);
    console.log('');
  } catch {
    console.log('');
    console.log('  World Menu POS is running!');
    console.log('');
    console.log(`  This computer:  http://localhost:${config.port}`);
    console.log(`  Tablets/Phones: http://${localIp}:${config.port}`);
    console.log('');
  }

  // Ensure essential settings exist
  try {
    const db = getDb();
    const ensure = (key: string, defaultVal: string) => {
      const existing = db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as any;
      if (!existing) db.prepare("INSERT INTO settings (key, value) VALUES (?, ?)").run(key, defaultVal);
    };
    ensure('github_repo', 'mczilla21/World-Menu');
    ensure('sandbox_mode', '1');
    ensure('app_theme', 'warm-night');
    ensure('floor_theme', 'dark-wood');
    ensure('card_surcharge', '3');
    ensure('license_key', '');
    ensure('license_status', 'demo');
    ensure('helcim_api_token', '');
    ensure('helcim_account_id', '');
    ensure('helcim_js_token', '');
    ensure('stripe_secret_key', '');
    ensure('stripe_publishable_key', '');
    ensure('supabase_url', '');
    ensure('supabase_service_key', '');
  } catch {}

  // Auto-close stale orders older than 48 hours (runs on startup + every 6 hours)
  const closeStaleOrders = () => {
    try {
      const db = getDb();
      const stale = db.prepare(
        "UPDATE orders SET closed = 1, status = 'finished', finished_at = COALESCE(finished_at, datetime('now', 'localtime')) WHERE closed = 0 AND status = 'active' AND created_at < datetime('now', 'localtime', '-48 hours')"
      ).run();
      if (stale.changes > 0) console.log(`  Auto-closed ${stale.changes} stale order(s) older than 48 hours`);
    } catch {}
  };
  closeStaleOrders();
  setInterval(closeStaleOrders, 6 * 60 * 60 * 1000);

  // Start automatic daily log bookkeeping
  startAutoDailyLog();

  // Start update checker (checks twice a day)
  startUpdateChecker();

  startLicenseChecker();

  // Start auto cloud backup (every 6 hours + on startup)
  startAutoBackup();

  // Every other device is a thin client with no local data -- if this machine sleeps,
  // the whole restaurant loses the system at once. Keep it awake for as long as we run.
  startKeepAwake();

}

start().catch((err) => {
  console.error('Failed to start:', err);
  process.exit(1);
});

// Graceful shutdown
process.on('SIGTERM', async () => {
  console.log('Shutting down gracefully...');
  stopKeepAwake();
  await app.close();
  process.exit(0);
});

process.on('SIGINT', async () => {
  console.log('Shutting down...');
  stopKeepAwake();
  await app.close();
  process.exit(0);
});

// An uncaught error leaves the process in an undefined state -- continuing
// after one (the old behavior here) risks some routes silently working and
// others silently failing, with no visible "it's down" signal. Exiting lets
// START.bat's restart loop do its job: a clean few-second restart instead of
// a half-broken server nobody notices until later.
process.on('uncaughtException', (err) => {
  console.error('Uncaught exception:', err);
  stopKeepAwake();
  process.exit(1);
});

process.on('unhandledRejection', (err) => {
  console.error('Unhandled rejection:', err);
  stopKeepAwake();
  process.exit(1);
});
