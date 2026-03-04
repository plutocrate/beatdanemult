#!/usr/bin/env node
'use strict';
// ═══════════════════════════════════════════════════════════════
//  server.js — Beat Dancer  (solo + PvP multiplayer)
//
//  WebSocket: pure Node.js — zero dependencies beyond built-ins.
//  Rooms live in memory, expire after 10 min idle.
//  Server is a dumb relay — no game logic runs here.
//  Clients send state snapshots every 200ms; server fans out.
// ═══════════════════════════════════════════════════════════════

const http   = require('http');
const fs     = require('fs');
const path   = require('path');
const zlib   = require('zlib');
const crypto = require('crypto');

const PORT = parseInt(process.env.PORT || process.argv[2] || '3000', 10);
const ROOT = __dirname;

// ── MIME ──────────────────────────────────────────────────────
const MIME = {
  '.html':'text/html; charset=utf-8', '.js':'application/javascript; charset=utf-8',
  '.css':'text/css; charset=utf-8',   '.json':'application/json; charset=utf-8',
  '.fbx':'application/octet-stream',  '.glb':'model/gltf-binary',
  '.mp3':'audio/mpeg', '.wav':'audio/wav', '.ogg':'audio/ogg',
  '.m4a':'audio/mp4',  '.aac':'audio/aac', '.flac':'audio/flac',
  '.opus':'audio/opus','.png':'image/png', '.jpg':'image/jpeg',
  '.svg':'image/svg+xml', '.ico':'image/x-icon',
  '.woff2':'font/woff2', '.woff':'font/woff', '.ttf':'font/ttf',
};
const COMPRESSIBLE = new Set(['.html','.js','.css','.json','.svg']);
const STREAMABLE   = new Set(['.fbx','.glb','.mp3','.wav','.ogg','.m4a','.aac','.flac','.opus']);

// ── Slot detection ─────────────────────────────────────────────
const SLOT_RULES = [
  { slot:'idle',    re:/house|idle|breath|stand|lounge|groove|relax/i },
  { slot:'left',    re:/swing|salsa|left|strut|slide.?l|walk.?l/i },
  { slot:'right',   re:/hip.?hop|step.?hip|right|moonwalk|slide.?r|walk.?r/i },
  { slot:'up',      re:/gangnam|thriller|jump|raise|lift|bounce|hype|floss/i },
  { slot:'down',    re:/chicken|silly|crouch|squat|low|duck|worm|limbo/i },
  { slot:'special', re:/special|robot|bboy|breakdanc|northern|freeze|wave|pop|lock/i },
];
function detectSlot(name, used) {
  const n = name.replace(/\.[^.]+$/,'');
  for (const r of SLOT_RULES) if (!used.has(r.slot) && r.re.test(n)) return r.slot;
  let i=1; while(used.has(`extra${i}`)) i++; return `extra${i}`;
}
function toLabel(f) {
  return f.replace(/\.[^.]+$/,'').replace(/[_\-]+/g,' ').replace(/\s+/g,' ')
          .trim().replace(/\b\w/g,c=>c.toUpperCase());
}
function dedup(files) {
  const seen = new Map();
  for (const f of files) {
    const key = f.replace(/[_ ]+/g,' ').toLowerCase().trim();
    if (!seen.has(key)||(f.includes(' ')&&!seen.get(key).includes(' '))) seen.set(key,f);
  }
  return [...seen.values()];
}

// ── Manifest caches ───────────────────────────────────────────
let _animList=null,_animMtime=0,_musicList=null,_musicMtime=0;
const _textCache = new Map();

function scanAnimations() {
  const dir = path.join(ROOT,'animations');
  let stat; try{stat=fs.statSync(dir);}catch(e){return[];}
  if(_animList && stat.mtimeMs<=_animMtime) return _animList;
  let files; try{files=fs.readdirSync(dir);}catch(e){return[];}
  const fbx = dedup(files.filter(f=>/\.(fbx|glb|gltf)$/i.test(f)));
  fbx.sort((a,b)=>{
    const ai=SLOT_RULES.findIndex(r=>r.re.test(a.replace(/\.[^.]+$/,'')));
    const bi=SLOT_RULES.findIndex(r=>r.re.test(b.replace(/\.[^.]+$/,'')));
    return (ai<0?99:ai)-(bi<0?99:bi)||a.localeCompare(b);
  });
  const used=new Set(),result=[];
  for(const file of fbx){const slot=detectSlot(file,used);used.add(slot);result.push({slot,file,label:toLabel(file)});}
  _animList=result; _animMtime=stat.mtimeMs; return result;
}
function scanMusic() {
  const dir = path.join(ROOT,'music');
  let stat; try{stat=fs.statSync(dir);}catch(e){return[];}
  if(_musicList && stat.mtimeMs<=_musicMtime) return _musicList;
  let files; try{files=fs.readdirSync(dir);}catch(e){return[];}
  const result=files.filter(f=>/\.(mp3|wav|ogg|m4a|aac|flac|opus|weba)$/i.test(f))
    .map(file=>({name:toLabel(file),file})).sort((a,b)=>a.name.localeCompare(b.name));
  _musicList=result; _musicMtime=stat.mtimeMs; return result;
}

function etag(stat){return `"${stat.size.toString(36)}-${stat.mtimeMs.toString(36)}"`;}

function loadTextCached(fp, cb) {
  if(_textCache.has(fp)) return cb(null,_textCache.get(fp));
  fs.stat(fp,(err,stat)=>{
    if(err) return cb(err);
    fs.readFile(fp,(err,raw)=>{
      if(err) return cb(err);
      const ext=path.extname(fp).toLowerCase();
      const mime=MIME[ext]||'text/plain';
      const et=etag(stat);
      zlib.brotliCompress(raw,{params:{[zlib.constants.BROTLI_PARAM_QUALITY]:4}},(e1,br)=>{
        zlib.gzip(raw,{level:6},(e2,gz)=>{
          const entry={raw,br:e1?null:br,gz:e2?null:gz,etag:et,mime,size:stat.size};
          _textCache.set(fp,entry); cb(null,entry);
        });
      });
    });
  });
}

function serveText(entry,req,res,cc) {
  if(req.headers['if-none-match']===entry.etag){res.writeHead(304);res.end();return;}
  const ae=req.headers['accept-encoding']||'';
  let body,enc;
  if(entry.br&&ae.includes('br')){body=entry.br;enc='br';}
  else if(entry.gz&&ae.includes('gzip')){body=entry.gz;enc='gzip';}
  else{body=entry.raw;enc=null;}
  const h={'Content-Type':entry.mime,'Content-Length':body.length,'Cache-Control':cc,'ETag':entry.etag,'Vary':'Accept-Encoding'};
  if(enc) h['Content-Encoding']=enc;
  res.writeHead(200,h);
  res.end(req.method==='HEAD'?undefined:body);
}

function streamBinary(fp,stat,mime,req,res) {
  const et=etag(stat);
  if(req.headers['if-none-match']===et){res.writeHead(304);res.end();return;}
  const range=req.headers['range'];
  if(range){
    const m=range.match(/bytes=(\d*)-(\d*)/);
    if(!m){res.writeHead(416,{'Content-Range':`bytes */${stat.size}`});res.end();return;}
    const start=m[1]?parseInt(m[1],10):stat.size-parseInt(m[2],10);
    const end=m[2]?Math.min(parseInt(m[2],10),stat.size-1):stat.size-1;
    if(start>end||start>=stat.size){res.writeHead(416,{'Content-Range':`bytes */${stat.size}`});res.end();return;}
    res.writeHead(206,{'Content-Type':mime,'Content-Length':end-start+1,'Content-Range':`bytes ${start}-${end}/${stat.size}`,'Accept-Ranges':'bytes','Cache-Control':'public, max-age=86400','ETag':et});
    if(req.method==='HEAD'){res.end();return;}
    fs.createReadStream(fp,{start,end}).pipe(res);
  } else {
    res.writeHead(200,{'Content-Type':mime,'Content-Length':stat.size,'Accept-Ranges':'bytes','Cache-Control':'public, max-age=86400','ETag':et});
    if(req.method==='HEAD'){res.end();return;}
    fs.createReadStream(fp).pipe(res);
  }
}

// ══════════════════════════════════════════════════════════════
//  ROOM SYSTEM
// ══════════════════════════════════════════════════════════════
// Room: { code, host: WsConn, guest: WsConn|null, config: {trackURL,trackName,bpm,animSlots}, startTime, lastActivity }
const rooms = new Map();
const ROOM_TTL = 10 * 60 * 1000; // 10 min idle → delete

function makeCode() {
  // 6 uppercase alphanumeric, easy to type
  return crypto.randomBytes(4).toString('hex').toUpperCase().slice(0,6);
}
function pruneRooms() {
  const now = Date.now();
  for (const [code, room] of rooms) {
    if (now - room.lastActivity > ROOM_TTL) {
      if (room.host)  wsSend(room.host,  {t:'room_closed', reason:'timeout'});
      if (room.guest) wsSend(room.guest, {t:'room_closed', reason:'timeout'});
      rooms.delete(code);
    }
  }
}
setInterval(pruneRooms, 60_000);

// ══════════════════════════════════════════════════════════════
//  PURE-NODE WEBSOCKET  (no external deps)
// ══════════════════════════════════════════════════════════════
function wsHandshake(req, socket, head) {
  const key = req.headers['sec-websocket-key'];
  if (!key) { socket.destroy(); return; }
  const accept = crypto.createHash('sha1')
    .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
    .digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\nConnection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );

  const conn = { socket, roomCode: null, role: null, buf: Buffer.alloc(0) };

  socket.on('data', chunk => {
    conn.buf = Buffer.concat([conn.buf, chunk]);
    while (conn.buf.length >= 2) {
      const b0 = conn.buf[0], b1 = conn.buf[1];
      const masked  = !!(b1 & 0x80);
      let payLen    = b1 & 0x7f;
      let offset    = 2;
      if (payLen === 126) { if (conn.buf.length < 4) break; payLen = conn.buf.readUInt16BE(2); offset = 4; }
      else if (payLen === 127) { if (conn.buf.length < 10) break; payLen = Number(conn.buf.readBigUInt64BE(2)); offset = 10; }
      const frameLen = offset + (masked ? 4 : 0) + payLen;
      if (conn.buf.length < frameLen) break;
      const opcode = b0 & 0x0f;
      if (opcode === 8) { socket.destroy(); break; } // close
      if (opcode === 9) { wsPong(socket, conn.buf.slice(offset + (masked?4:0), frameLen)); } // ping
      if (opcode === 1 || opcode === 2) { // text or binary
        let payload = conn.buf.slice(offset + (masked?4:0), frameLen);
        if (masked) {
          const mask = conn.buf.slice(offset, offset+4);
          for (let i=0; i<payload.length; i++) payload[i] ^= mask[i%4];
        }
        try { handleWsMsg(conn, JSON.parse(payload.toString())); } catch(e) {}
      }
      conn.buf = conn.buf.slice(frameLen);
    }
  });

  socket.on('close', () => onWsClose(conn));
  socket.on('error', () => onWsClose(conn));
}

function wsSend(conn, obj) {
  if (!conn || conn.socket.destroyed) return;
  const data = Buffer.from(JSON.stringify(obj));
  const len  = data.length;
  let header;
  if (len < 126)       header = Buffer.from([0x81, len]);
  else if (len < 65536) { header = Buffer.alloc(4); header[0]=0x81; header[1]=126; header.writeUInt16BE(len,2); }
  else                 { header = Buffer.alloc(10); header[0]=0x81; header[1]=127; header.writeBigUInt64BE(BigInt(len),2); }
  try { conn.socket.write(Buffer.concat([header, data])); } catch(e) {}
}

function wsPong(socket, payload) {
  const h = Buffer.from([0x8a, payload.length]);
  try { socket.write(Buffer.concat([h, payload])); } catch(e) {}
}

// ── Message handler ───────────────────────────────────────────
function handleWsMsg(conn, msg) {
  const { t } = msg;

  // ── CREATE ROOM ─────────────────────────────────────────────
  if (t === 'create_room') {
    let code; do { code = makeCode(); } while (rooms.has(code));
    const room = { code, host: conn, guest: null, config: null, lastActivity: Date.now() };
    rooms.set(code, room);
    conn.roomCode = code;
    conn.role = 'host';
    wsSend(conn, { t: 'room_created', code });
    console.log(`[room] created ${code}`);
    return;
  }

  // ── JOIN ROOM ────────────────────────────────────────────────
  if (t === 'join_room') {
    const room = rooms.get(msg.code);
    if (!room)        { wsSend(conn, { t: 'error', msg: 'Room not found' }); return; }
    if (room.guest)   { wsSend(conn, { t: 'error', msg: 'Room is full' });   return; }
    room.guest = conn;
    conn.roomCode = msg.code;
    conn.role = 'guest';
    room.lastActivity = Date.now();
    // Tell guest the room config (if host already set it)
    wsSend(conn, { t: 'joined', code: msg.code, config: room.config });
    // Tell host guest arrived
    wsSend(room.host, { t: 'guest_joined' });
    console.log(`[room] ${msg.code} guest joined`);
    return;
  }

  // ── ROOM CONFIG (host sets song + anims) ─────────────────────
  if (t === 'room_config') {
    const room = rooms.get(conn.roomCode);
    if (!room || conn.role !== 'host') return;
    room.config = msg.config;
    room.lastActivity = Date.now();
    if (room.guest) wsSend(room.guest, { t: 'room_config', config: msg.config });
    return;
  }

  // ── COUNTDOWN / START ─────────────────────────────────────────
  if (t === 'start_game') {
    const room = rooms.get(conn.roomCode);
    if (!room || conn.role !== 'host') return;
    room.startTime = Date.now();
    room.lastActivity = Date.now();
    // Send start signal with server timestamp so both clients sync audio
    const payload = { t: 'start_game', serverTime: room.startTime };
    wsSend(room.host,  payload);
    if (room.guest) wsSend(room.guest, payload);
    return;
  }

  // ── STATE UPDATE (score/hp/combo/anim — sent every 200ms) ────
  if (t === 'state') {
    const room = rooms.get(conn.roomCode);
    if (!room) return;
    room.lastActivity = Date.now();
    const other = conn.role === 'host' ? room.guest : room.host;
    if (other) wsSend(other, { t: 'opponent_state', state: msg.state });
    return;
  }

  // ── CHAT / EMOJI ──────────────────────────────────────────────
  if (t === 'taunt') {
    const room = rooms.get(conn.roomCode);
    if (!room) return;
    const other = conn.role === 'host' ? room.guest : room.host;
    if (other) wsSend(other, { t: 'taunt', emoji: msg.emoji });
    return;
  }

  // ── GAME OVER ─────────────────────────────────────────────────
  if (t === 'game_over') {
    const room = rooms.get(conn.roomCode);
    if (!room) return;
    const other = conn.role === 'host' ? room.guest : room.host;
    if (other) wsSend(other, { t: 'opponent_done', score: msg.score });
    return;
  }
}

function onWsClose(conn) {
  if (!conn.roomCode) return;
  const room = rooms.get(conn.roomCode);
  if (!room) return;
  const other = conn.role === 'host' ? room.guest : room.host;
  if (other) wsSend(other, { t: 'opponent_left' });
  rooms.delete(conn.roomCode);
  console.log(`[room] ${conn.roomCode} closed (${conn.role} left)`);
}

// ══════════════════════════════════════════════════════════════
//  HTTP SERVER
// ══════════════════════════════════════════════════════════════
const server = http.createServer((req, res) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405); res.end('Method Not Allowed'); return;
  }
  let pathname;
  try { pathname = decodeURIComponent(req.url.split('?')[0]); }
  catch(e) { res.writeHead(400); res.end('Bad Request'); return; }
  const full = path.resolve(ROOT, '.' + pathname);
  if (!full.startsWith(ROOT)) { res.writeHead(403); res.end('Forbidden'); return; }

  const apiH = { 'Content-Type':'application/json', 'Cache-Control':'no-cache, no-store', 'Access-Control-Allow-Origin':'*' };

  if (pathname === '/api/animations') {
    const body = JSON.stringify({ animations: scanAnimations() });
    res.writeHead(200, { ...apiH, 'Content-Length': Buffer.byteLength(body) });
    res.end(body); return;
  }
  if (pathname === '/api/music') {
    const body = JSON.stringify({ tracks: scanMusic() });
    res.writeHead(200, { ...apiH, 'Content-Length': Buffer.byteLength(body) });
    res.end(body); return;
  }

  if (pathname === '/') pathname = '/index.html';
  const candidates = [path.join(ROOT, pathname), path.join(ROOT, 'public', pathname)];

  function tryNext(i) {
    if (i >= candidates.length) { res.writeHead(404); res.end('Not found'); return; }
    const fp = candidates[i];
    if (!fp.startsWith(ROOT)) { tryNext(i+1); return; }
    fs.stat(fp, (err, stat) => {
      if (err || !stat.isFile()) { tryNext(i+1); return; }
      const ext = path.extname(fp).toLowerCase();
      const mime = MIME[ext] || 'application/octet-stream';
      if (STREAMABLE.has(ext)) {
        streamBinary(fp, stat, mime, req, res);
      } else if (COMPRESSIBLE.has(ext)) {
        const cc = ext === '.html' ? 'no-cache, no-store' : 'public, max-age=31536000, immutable';
        loadTextCached(fp, (err, entry) => {
          if (err) { res.writeHead(500); res.end(); return; }
          serveText(entry, req, res, cc);
        });
      } else {
        const et = etag(stat);
        if (req.headers['if-none-match'] === et) { res.writeHead(304); res.end(); return; }
        fs.readFile(fp, (err, data) => {
          if (err) { res.writeHead(500); res.end(); return; }
          res.writeHead(200, { 'Content-Type':mime, 'Content-Length':data.length, 'Cache-Control':'public, max-age=86400', 'ETag':et });
          res.end(req.method==='HEAD'?undefined:data);
        });
      }
    });
  }
  tryNext(0);
});

// Attach WebSocket upgrade handler
server.on('upgrade', (req, socket, head) => {
  if (req.url === '/ws') wsHandshake(req, socket, head);
  else socket.destroy();
});

// ── Startup ───────────────────────────────────────────────────
function warmup() {
  try {
    fs.writeFileSync(path.join(ROOT,'animations','manifest.json'), JSON.stringify({animations:scanAnimations()},null,2));
    fs.writeFileSync(path.join(ROOT,'music','manifest.json'),      JSON.stringify({tracks:scanMusic()},null,2));
  } catch(e) {}
  [path.join(ROOT,'public','index.html'), path.join(ROOT,'dist','bundle.js')]
    .filter(fs.existsSync).forEach(fp => loadTextCached(fp, ()=>{}));
}

server.listen(PORT, () => {
  const W=54, bar='═'.repeat(W), pad=s=>s+' '.repeat(Math.max(0,W-s.length));
  console.log(`\n╔${bar}╗`);
  console.log(`║  ${pad('🕺  BEAT DANCER  (solo + PvP)')}║`);
  console.log(`╠${bar}╣`);
  console.log(`║  ${pad('➜  http://localhost:'+PORT)}║`);
  console.log(`║  ${pad('WebSocket: ws://localhost:'+PORT+'/ws')}║`);
  console.log(`╚${bar}╝\n`);
  const anims=scanAnimations(), tracks=scanMusic();
  console.log(`  Animations (${anims.length}): ${anims.map(a=>a.label).join(', ')||'none'}`);
  console.log(`  Music      (${tracks.length}): ${tracks.map(t=>t.name).join(', ')||'none'}\n`);
  warmup();
});

// Keep-alive ping (free tier)
const SELF_URL = process.env.RAILWAY_PUBLIC_DOMAIN
  ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}`
  : process.env.RENDER_EXTERNAL_URL || null;
if (SELF_URL) {
  setInterval(() => {
    require('https').get(`${SELF_URL}/api/animations`, r=>r.resume()).on('error',()=>{});
  }, 14*60*1000);
}

// Graceful shutdown
function shutdown(sig) {
  console.log(`\n[${sig}] Shutting down…`);
  for (const [,room] of rooms) {
    if (room.host)  wsSend(room.host,  {t:'room_closed',reason:'server_shutdown'});
    if (room.guest) wsSend(room.guest, {t:'room_closed',reason:'server_shutdown'});
  }
  server.close(()=>process.exit(0));
  setTimeout(()=>process.exit(1), 8000);
}
process.on('SIGTERM', ()=>shutdown('SIGTERM'));
process.on('SIGINT',  ()=>shutdown('SIGINT'));
process.on('uncaughtException', err=>console.error('[uncaught]',err));
server.on('error', e=>{ console.error(e); process.exit(1); });
