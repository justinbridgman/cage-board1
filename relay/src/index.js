// LSU Cage Relay — receives TrackMan B1 "Live Play-by-Play" webhooks and pushes each
// message to every open Cage Delay Board over a WebSocket.
//
//   POST /tm/session?key=KEY   TrackMan session webhook (session start / end)
//   POST /tm/ball?key=KEY      TrackMan ball webhook (one message per pitch or hit)
//   GET  /tm/recent?key=KEY    last 50 messages, for checking fields and units
//   GET  /tm/test?key=KEY      sends a fake pitch + hit to the boards (pipeline check)
//   GET  /live                 WebSocket the board connects to
//
// Set a secret named RELAY_KEY in Cloudflare; TrackMan's URLs must include ?key=<that value>.

const J = (o, status = 200) => new Response(JSON.stringify(o), {
  status, headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'cache-control': 'no-store' },
});

export class Hub {
  constructor(state) { this.state = state; }
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === '/live') {
      if (req.headers.get('Upgrade') !== 'websocket') return new Response('expected websocket', { status: 426 });
      const pair = new WebSocketPair();
      this.state.acceptWebSocket(pair[1]);
      pair[1].send(JSON.stringify({ kind: 'hello', boards: this.state.getWebSockets().length, now: Date.now() }));
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    if (url.pathname === '/push') {
      const text = await req.text();
      let n = 0;
      for (const ws of this.state.getWebSockets()) { try { ws.send(text); n++; } catch (e) {} }
      const recent = (await this.state.storage.get('recent')) || [];
      recent.push(JSON.parse(text)); while (recent.length > 50) recent.shift();
      await this.state.storage.put('recent', recent);
      return J({ ok: true, boards: n });
    }
    if (url.pathname === '/recent') return J((await this.state.storage.get('recent')) || []);
    if (url.pathname === '/status') return J({ boards: this.state.getWebSockets().length });
    return new Response('not found', { status: 404 });
  }
  webSocketMessage(ws, msg) { if (msg === 'ping') ws.send('pong'); }
  webSocketClose(ws, code) { try { ws.close(code, 'bye'); } catch (e) {} }
  webSocketError() {}
}

function validation(ev) {
  // Azure Event Grid style handshake: reply with the validationCode we were sent.
  if (!ev || typeof ev !== 'object') return null;
  const d = ev.data || ev;
  if (ev.eventType === 'Microsoft.EventGrid.SubscriptionValidationEvent' || ev.EventType === 'SubscriptionValidation' || (d && d.validationCode && !d.Kind && !d.SessionId))
    return d.validationCode || null;
  return null;
}

function fakeMessages() {
  const now = Date.now(), t0 = new Date(now - 400).toISOString(), t1 = new Date(now).toISOString();
  return [
    { feed: 'ball', msg: { Version: '1.2.0', Time: t1, SessionId: 'test', PlayId: 'test-p', TrackId: 'p', TrackStartTime: t0, Kind: 'Pitch',
      Pitch: { Release: { Speed: 88.4, SpinRate: 2245, Extension: 6.3 }, Location: { Time: 0.42, Height: 2.6, Side: -0.3 }, Movement: { Horizontal: 14.2, Vertical: -16.0, InducedVertical: 15.1 } } } },
    { feed: 'ball', msg: { Version: '1.2.0', Time: t1, SessionId: 'test', PlayId: 'test-h', TrackId: 'h', TrackStartTime: t1, Kind: 'Hit',
      Hit: { Launch: { Speed: 101.3, SpinRate: 2400, VerticalAngle: 16, HorizontalAngle: -12 }, LandingFlat: { Distance: 352, Bearing: -12 } } } },
  ];
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url), path = url.pathname;
    const hub = env.HUB.get(env.HUB.idFromName('main'));
    if (req.method === 'OPTIONS') {
      // CloudEvents-style webhook validation, plus CORS preflight
      return new Response(null, { status: 200, headers: {
        'WebHook-Allowed-Origin': req.headers.get('WebHook-Request-Origin') || '*', 'WebHook-Allowed-Rate': '*',
        'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET,POST,OPTIONS', 'access-control-allow-headers': 'content-type' } });
    }
    if (path === '/' ) return J({ ok: true, service: 'LSU cage relay', keyRequired: !!env.RELAY_KEY, ...(await (await hub.fetch('https://hub/status')).json()) });
    if (path === '/live') return hub.fetch(new Request('https://hub/live', req));
    if (!path.startsWith('/tm/')) return new Response('not found', { status: 404 });
    if (env.RELAY_KEY && url.searchParams.get('key') !== env.RELAY_KEY) return J({ ok: false, error: 'bad key' }, 403);

    const push = (feed, msg) => hub.fetch('https://hub/push', { method: 'POST', body: JSON.stringify({ kind: 'tm', feed, recvUtc: Date.now(), msg }) });
    if (req.method === 'GET' && path === '/tm/recent') return hub.fetch('https://hub/recent');
    if (req.method === 'GET' && path === '/tm/test') { for (const m of fakeMessages()) await push(m.feed, m.msg); return J({ ok: true, sent: 2 }); }
    if (req.method !== 'POST' || (path !== '/tm/ball' && path !== '/tm/session')) return new Response('not found', { status: 404 });

    let body; const raw = await req.text();
    try { body = JSON.parse(raw); } catch (e) { return J({ ok: false, error: 'not json' }, 400); }
    const list = Array.isArray(body) ? body : [body];
    for (const ev of list) { const code = validation(ev); if (code) return J({ validationResponse: code }); }
    const feed = path === '/tm/session' ? 'session' : 'ball';
    for (const ev of list) {
      const msg = ev && ev.data && (ev.data.Kind || ev.data.SessionId) ? ev.data : ev; // unwrap an Event Grid envelope if present
      await push(feed, msg);
    }
    return J({ ok: true });
  },
};
