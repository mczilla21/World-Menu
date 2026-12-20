import type { FastifyInstance } from 'fastify';
import { addClient, removeClient } from './broadcast.js';
import { verifyToken, noEmployeesYet } from '../auth.js';

export function registerWebSocket(app: FastifyInstance) {
  app.get('/ws', { websocket: true }, (socket, req) => {
    const url = new URL(req.url!, `http://${req.headers.host}`);
    let role = url.searchParams.get('role') || 'server';
    // The staff feeds (server / kitchen) carry every order in the building. A device with
    // no staff login only gets its own table's feed, or the general announcements feed.
    if (!role.startsWith('table-') && !noEmployeesYet() && !verifyToken(url.searchParams.get('token'))) {
      role = 'guest';
    }

    const ip = req.ip || req.headers['x-forwarded-for'] || 'unknown';
    addClient(role, socket);
    console.log(`  ✓ ${role} connected from ${ip}`);

    socket.on('close', () => {
      removeClient(role, socket);
      console.log(`  ✗ ${role} disconnected from ${ip}`);
    });

    socket.on('message', (raw: any) => {
      try {
        const msg = JSON.parse(raw.toString());
        if (msg.type === 'ping') {
          socket.send(JSON.stringify({ type: 'pong' }));
        }
      } catch {}
    });
  });
}
