/* เซิร์ฟเวอร์เกม CC Card Battle: ศึกการ์ดสารวัตรลิขสิทธิ์
   รันบนเครื่องครู/โฮสต์เครื่องเดียว นักเรียนเปิดเบราว์เซอร์ใส่ IP เพื่อเข้าเล่น (ไม่ต้องใช้เน็ต) */

import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { createServer } from 'node:http';
import { Server } from 'socket.io';
import crypto from 'node:crypto';

import * as G from './src/game.js';
import { BOT_PROFILES, tickBots } from './src/bots.js';
import { SCENARIOS } from './src/data.js';
import { CC_ELEMENTS, CC_META, ACTION_META, CC_SVGS, CHARACTERS, EMOTES, THEMES, TEAM_THEMES, RULES } from './public/shared/rules.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3100;
const HOST_PIN = process.env.HOST_PIN || String(Math.floor(1000 + Math.random() * 9000));

const app = express();
app.use(express.static(path.join(__dirname, 'public'), { etag: true, maxAge: 0 }));

const http = createServer(app);
const io = new Server(http, { pingInterval: 10000, pingTimeout: 20000 });

/* ---------------- สถานะห้องและตั้งค่า ---------------- */

const M = {
  phase: 'lobby', // lobby | playing | finished
  config: {
    playMode: 'team',          // solo | team
    teamCount: 3,              // 2..8 ทีม
    teamAssignMode: 'manual',  // manual (เลือกเอง) | random (สุ่ม)
    roundStyle: 'simultaneous',// simultaneous (แข่งพร้อมกัน) | turn (สลับเทิร์น)
    arenaLimit: 0,             // 0 = ไม่จำกัด (เล่นทุกคนพร้อมกัน) หรือ >0 แบ่งสายละ N ที่นั่ง
    totalRounds: 10,           // 0 = ไม่จำกัดรอบ
    roundTimeSec: 35,          // 0 = ไม่จำกัดเวลา (เฉพาะ simultaneous)
    autoNextSec: 5,            // วินาทีหลังเฉลยก่อนขึ้นข้อถัดไปอัตโนมัติ (0 = ครูกดเอง)
    specialCards: true,        // เปิดการ์ดลูกเล่นพิเศษ
    showCardHint: true,        // แสดงคำใบ้บนการ์ด
    handSize: 6,               // 5..7 ใบ
    difficulty: 'all',         // all | easy | medium | hard
    theme: 'bright',           // bright | christmas | halloween | loykrathong | meteor | sakura | beach
  },
  players: new Map(), // token -> Player
  heats: [],          // รายการสาย (กรณีโหมดเดี่ยวที่มี arenaLimit > 0)
  heatIndex: -1,
  game: null,
  slotOf: new Map(),  // token -> seat slot
  finalStandings: null,
};

const newPlayer = (token, name, { isBot = false, skill = 0.75, teamIndex = -1, avatar = 'cyber' } = {}) => ({
  token,
  name,
  isBot,
  skill,
  teamIndex,
  avatar,
  sockets: new Set(),
  totalScore: 0,
  gamesPlayed: 0,
  wins: 0,
  online: true,
  offlineAt: 0,
});

const playersArr = () => [...M.players.values()];
const byToken = t => M.players.get(t);

function lobbyPayload() {
  return {
    phase: M.phase,
    config: M.config,
    heats: M.heats,
    heatIndex: M.heatIndex,
    botCount: playersArr().filter(p => p.isBot).length,
    totalScenarios: SCENARIOS.length,
    finalStandings: M.finalStandings,
    players: playersArr().map(p => ({
      token: p.token,
      name: p.name,
      isBot: p.isBot,
      teamIndex: p.teamIndex,
      avatar: p.avatar,
      totalScore: p.totalScore,
      gamesPlayed: p.gamesPlayed,
      wins: p.wins,
      online: p.online,
      slot: M.slotOf.has(p.token) ? M.slotOf.get(p.token) : null,
    })),
  };
}

function pushLobby() {
  io.emit('lobby', lobbyPayload());
}

function pushGameState() {
  if (!M.game) return;
  const pubPlayer = G.publicState(M.game, { includeSolution: false });
  const pubHost = G.publicState(M.game, { includeSolution: true });

  io.to('host').emit('game:state', pubHost);
  io.to('players').emit('game:state', pubPlayer);

  // ส่งไพ่ในมือส่วนตัวให้เฉพาะผู้เล่นที่อยู่ตรงกับ slot ของตัวเอง (ป้องกันดูไพ่ฝ่ายอื่น)
  for (const [token, slot] of M.slotOf) {
    const p = byToken(token);
    if (!p || p.isBot) continue;
    const priv = G.seatPrivateState(M.game, slot);
    if (!priv) continue;
    for (const sid of p.sockets) {
      io.to(sid).emit('game:hand', priv);
    }
  }
}

function pushSeatHand(slot) {
  if (!M.game) return;
  const seat = M.game.seats[slot];
  if (!seat) return;
  const priv = G.seatPrivateState(M.game, slot);
  for (const token of seat.members) {
    const p = byToken(token);
    if (!p || p.isBot) continue;
    for (const sid of p.sockets) {
      io.to(sid).emit('game:hand', priv);
    }
  }
}

function emitReveal(results) {
  if (!M.game) return;
  M.game.revealLeft = M.config.autoNextSec;
  pushGameState();
  io.emit('game:reveal', {
    roundNo: M.game.roundNo,
    autoNextSec: M.config.autoNextSec,
    scenario: {
      id: M.game.currentScenario.id,
      text: M.game.currentScenario.text,
      requiredElements: M.game.currentScenario.requiredElements,
      explanation: M.game.currentScenario.explanation,
      bonusPoints: M.game.currentScenario.bonusPoints,
    },
    results,
  });
}

function advanceRoundOrFinish() {
  if (!M.game || M.phase !== 'playing') return;
  G.advanceTurnPointer(M.game);
  const next = G.startRound(M.game);
  if (!next) {
    finishMatch();
    return;
  }
  io.emit('game:nextRound', { roundNo: M.game.roundNo });
  pushGameState();
}

function finishMatch() {
  if (!M.game) return;
  M.game.over = true;
  const rank = G.standings(M.game);
  M.finalStandings = rank;

  // บันทึกคะแนนรวมเข้าประวัติผู้เล่นทุกคน
  for (const row of rank) {
    const seat = M.game.seats[row.slot];
    if (!seat) continue;
    for (const token of seat.members) {
      const p = byToken(token);
      if (!p) continue;
      p.totalScore += row.score;
      p.gamesPlayed += 1;
      if (row.rank === 1) p.wins += 1;
    }
  }

  M.phase = 'finished';
  io.emit('game:finish', { standings: rank });
  pushGameState();
  pushLobby();
}

function randomizeTeamsInternal() {
  const pool = playersArr().filter(p => p.online);
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  const tc = M.config.teamCount;
  pool.forEach((p, idx) => {
    p.teamIndex = idx % tc;
  });
}

function buildHeatsInternal(size) {
  const pool = playersArr().filter(p => p.online);
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  const lim = size > 0 ? size : pool.length || 1;
  M.heats = [];
  for (let i = 0; i < pool.length; i += lim) {
    M.heats.push(pool.slice(i, i + lim).map(p => p.token));
  }
  M.heatIndex = -1;
}

function startMatch(heatIdx = 0) {
  const onlinePlayers = playersArr().filter(p => p.online);
  if (!onlinePlayers.length) return 'ยังไม่มีผู้เล่นออนไลน์ (กดเพิ่มบอทหรือรอผู้เล่นเข้ามาก่อน)';

  M.slotOf.clear();
  M.finalStandings = null;
  const g = G.createGame({
    playMode: M.config.playMode,
    roundStyle: M.config.roundStyle,
    specialCards: M.config.specialCards,
    showCardHint: M.config.showCardHint,
    roundTimeSec: M.config.roundTimeSec,
    totalRounds: M.config.totalRounds,
    handSize: M.config.handSize,
    difficulty: M.config.difficulty,
  });

  if (M.config.playMode === 'team') {
    // หากโหมดทีมเป็น random หรือยังมีคนไม่มีทีม ให้จัดเข้าทีมอัตโนมัติอย่างสมดุล
    const tc = M.config.teamCount;
    if (M.config.teamAssignMode === 'random') {
      randomizeTeamsInternal();
    } else {
      const counts = Array(tc).fill(0);
      onlinePlayers.forEach(p => {
        if (p.teamIndex >= 0 && p.teamIndex < tc) counts[p.teamIndex]++;
      });
      onlinePlayers.forEach(p => {
        if (p.teamIndex < 0 || p.teamIndex >= tc) {
          let best = 0;
          for (let i = 1; i < tc; i++) if (counts[i] < counts[best]) best = i;
          p.teamIndex = best;
          counts[best]++;
        }
      });
    }

    // สร้างที่นั่งตามทีมที่มีสมาชิก (หรือสร้างทุกทีมตาม teamCount เพื่อให้บอท/ผู้เข้าใหม่เห็น)
    const teamGroups = Array.from({ length: tc }, () => []);
    for (const p of onlinePlayers) {
      teamGroups[p.teamIndex].push(p);
    }

    const activeTeams = teamGroups
      .map((members, tIdx) => ({ tIdx, members }))
      .filter(t => t.members.length > 0);

    const limit = M.config.arenaLimit > 0 ? M.config.arenaLimit : activeTeams.length;
    const chosen = activeTeams.slice(0, limit);
    if (!chosen.length) return 'ยังไม่มีผู้เล่นในทีม';

    for (const { tIdx, members } of chosen) {
      const theme = TEAM_THEMES[tIdx % TEAM_THEMES.length];
      const allBots = members.every(m => m.isBot);
      const seat = G.addSeat(g, {
        id: 'team-' + tIdx,
        name: theme.name,
        color: theme.color,
        emoji: theme.emoji,
        avatar: theme.avatar || members[0]?.avatar || 'cyber',
        isTeam: true,
        members: members.map(m => m.token),
        isBot: allBots,
        skill: members.reduce((a, b) => a + b.skill, 0) / members.length,
      });
      for (const m of members) M.slotOf.set(m.token, seat.slot);
    }
    M.heatIndex = 0;
  } else {
    // โหมดเล่นเดี่ยว (เล่นทุกคนในสนามหรือตามสาย)
    const lim = M.config.arenaLimit;
    let roster;
    if (lim > 0) {
      if (!M.heats.length) buildHeatsInternal(lim);
      const idx = heatIdx >= 0 && heatIdx < M.heats.length ? heatIdx : 0;
      M.heatIndex = idx;
      roster = M.heats[idx].map(byToken).filter(p => p && p.online);
    } else {
      M.heatIndex = 0;
      roster = onlinePlayers;
    }

    if (!roster.length) return 'ไม่มีผู้เล่นในสายนี้';

    roster.forEach((p, idx) => {
      const theme = TEAM_THEMES[idx % TEAM_THEMES.length];
      const seat = G.addSeat(g, {
        id: p.token,
        name: p.name,
        color: theme.color,
        emoji: p.isBot ? '🤖' : theme.emoji,
        avatar: p.avatar,
        isTeam: false,
        members: [p.token],
        isBot: p.isBot,
        skill: p.skill,
      });
      M.slotOf.set(p.token, seat.slot);
    });
  }

  M.game = g;
  M.phase = 'playing';
  G.startRound(g);
  io.emit('game:started', { playMode: g.playMode, roundStyle: g.roundStyle });
  pushGameState();
  pushLobby();
  return null;
}

/* ลบผู้เล่นที่หลุดนานเกิน 3 นาทีและยังไม่เคยเล่น */
setInterval(() => {
  if (M.phase === 'playing') return;
  let removed = 0;
  for (const p of playersArr()) {
    if (p.isBot || p.online || p.gamesPlayed > 0) continue;
    if (Date.now() - (p.offlineAt || 0) < 3 * 60 * 1000) continue;
    M.players.delete(p.token);
    removed++;
  }
  if (removed) {
    M.heats = M.heats.map(h => h.filter(t => M.players.has(t))).filter(h => h.length);
    pushLobby();
  }
}, 30000);

/* ---------------- ลูปจับเวลา + บอท ---------------- */
let lastTickMs = Date.now();
setInterval(() => {
  const now = Date.now();
  const dt = Math.min(0.5, (now - lastTickMs) / 1000);
  lastTickMs = now;

  if (M.phase !== 'playing' || !M.game) return;

  if (M.game.roundPhase === 'reveal') {
    if (M.config.autoNextSec > 0) {
      const prevSec = Math.ceil(M.game.revealLeft);
      M.game.revealLeft -= dt;
      const curSec = Math.max(0, Math.ceil(M.game.revealLeft));
      if (curSec <= 0) {
        advanceRoundOrFinish();
      } else if (curSec !== prevSec) {
        io.emit('game:revealTimer', { revealLeft: curSec });
      }
    }
    return;
  }

  const botChanged = tickBots(M.game, now);
  if (botChanged) {
    if (Array.isArray(botChanged.playedSlots)) {
      for (const s of botChanged.playedSlots) {
        io.emit('game:actionAnim', { kind: 'play', slot: s.slot, cardCount: s.count });
      }
    }
    if (M.game.roundPhase === 'reveal') {
      emitReveal(M.game.lastRoundResults);
      return;
    }
    pushGameState();
  }

  if (M.game.roundStyle === 'simultaneous' && M.game.roundTimeSec > 0) {
    const prevSec = Math.ceil(M.game.timeLeft);
    M.game.timeLeft -= dt;
    const curSec = Math.max(0, Math.ceil(M.game.timeLeft));

    if (curSec <= 0) {
      const results = G.revealRound(M.game);
      emitReveal(results);
    } else if (curSec !== prevSec) {
      io.emit('game:timer', { timeLeft: curSec });
    }
  }
}, 250);

/* ---------------- การเชื่อมต่อ Socket.IO ---------------- */

io.on('connection', sock => {
  let me = null;
  let isHost = false;

  sock.join('players');
  sock.emit('hello', {
    rules: RULES,
    ccMeta: CC_META,
    actionMeta: ACTION_META,
    ccSvgs: CC_SVGS,
    characters: CHARACTERS,
    themes: THEMES,
    teamThemes: TEAM_THEMES,
    lobby: lobbyPayload(),
  });

  /* ----- นักเรียนเข้าร่วม ----- */
  sock.on('join', (d, ack) => {
    const name = String(d?.name || '').trim().slice(0, 24);
    if (!name) return ack?.({ ok: false, msg: 'กรุณาใส่ชื่อผู้เล่น' });

    const reqAvatar = CHARACTERS.some(c => c.id === d?.avatar) ? d.avatar : null;
    let token = typeof d?.token === 'string' ? d.token : '';
    let p = token && byToken(token);

    if (p && !p.isBot) {
      p.name = name;
      if (reqAvatar) p.avatar = reqAvatar;
    } else {
      const dup = playersArr().some(q => q.name === name && q.online);
      if (dup) return ack?.({ ok: false, msg: 'ชื่อนี้มีคนใช้แล้ว ลองเติมชื่อเล่นหรือเลขที่เพิ่ม' });
      token = crypto.randomUUID();
      const defaultAv = reqAvatar || CHARACTERS[M.players.size % CHARACTERS.length].id;
      p = newPlayer(token, name, { avatar: defaultAv });
      M.players.set(token, p);
    }

    p.online = true;
    p.sockets.add(sock.id);
    me = p;
    sock.data.token = token;

    const slot = M.slotOf.has(token) ? M.slotOf.get(token) : null;
    ack?.({ ok: true, token, name, slot, teamIndex: p.teamIndex, avatar: p.avatar });

    if (M.phase === 'playing' && M.game) {
      sock.emit('game:state', G.publicState(M.game, { includeSolution: false }));
      if (slot !== null) {
        const priv = G.seatPrivateState(M.game, slot);
        if (priv) sock.emit('game:hand', priv);
      }
    } else if (M.phase === 'finished' && M.finalStandings) {
      sock.emit('game:finish', { standings: M.finalStandings });
    }
    pushLobby();
  });

  sock.on('player:pickTeam', (d, ack) => {
    if (!me) return ack?.({ ok: false, msg: 'ยังไม่ได้เข้าร่วม' });
    if (M.phase !== 'lobby') return ack?.({ ok: false, msg: 'กำลังแข่งอยู่ เปลี่ยนทีมไม่ได้' });
    if (M.config.playMode !== 'team' || M.config.teamAssignMode !== 'manual') {
      return ack?.({ ok: false, msg: 'ครูไม่ได้เปิดให้เลือกทีมเอง' });
    }
    const ti = Number(d?.teamIndex);
    if (!Number.isInteger(ti) || ti < 0 || ti >= M.config.teamCount) {
      return ack?.({ ok: false, msg: 'หมายเลขทีมไม่ถูกต้อง' });
    }
    me.teamIndex = ti;
    ack?.({ ok: true, teamIndex: ti });
    pushLobby();
  });

  sock.on('player:pickAvatar', (d, ack) => {
    if (!me) return ack?.({ ok: false, msg: 'ยังไม่ได้เข้าร่วม' });
    if (M.phase !== 'lobby') return ack?.({ ok: false, msg: 'กำลังแข่งอยู่ เปลี่ยนตัวละครไม่ได้' });
    const av = String(d?.avatar || '');
    if (!CHARACTERS.some(c => c.id === av)) return ack?.({ ok: false, msg: 'ไม่พบตัวละครนี้' });
    me.avatar = av;
    ack?.({ ok: true, avatar: av });
    pushLobby();
  });

  /* ----- การเล่นการ์ด ----- */
  const mySlot = () => {
    if (!me || M.phase !== 'playing' || !M.game) return null;
    const s = M.slotOf.get(me.token);
    return s === undefined ? null : s;
  };

  sock.on('card:toggle', (d, ack) => {
    const slot = mySlot();
    if (slot === null) return ack?.({ ok: false, msg: 'คุณเป็นผู้ชมในรอบนี้' });
    const res = G.toggleCard(M.game, slot, String(d?.cardId || ''), me.name);
    if (!res.ok) return ack?.(res);
    pushSeatHand(slot);
    pushGameState();
    ack?.({ ok: true });
  });

  sock.on('card:clear', (_, ack) => {
    const slot = mySlot();
    if (slot === null) return ack?.({ ok: false });
    G.clearSelection(M.game, slot);
    pushSeatHand(slot);
    pushGameState();
    ack?.({ ok: true });
  });

  sock.on('card:wild', (d, ack) => {
    const slot = mySlot();
    if (slot === null) return ack?.({ ok: false });
    const res = G.setWildChoice(M.game, slot, String(d?.cardId || ''), String(d?.element || ''));
    if (res.ok) pushSeatHand(slot);
    ack?.(res);
  });

  sock.on('card:swap', (_, ack) => {
    const slot = mySlot();
    if (slot === null) return ack?.({ ok: false, msg: 'คุณไม่ได้อยู่ในสนาม' });
    const res = G.swapSelected(M.game, slot);
    if (!res.ok) return ack?.(res);
    pushSeatHand(slot);
    pushGameState();
    ack?.(res);
  });

  sock.on('card:action', (d, ack) => {
    const slot = mySlot();
    if (slot === null) return ack?.({ ok: false, msg: 'คุณไม่ได้อยู่ในสนาม' });
    const res = G.useInstantAction(M.game, slot, String(d?.cardId || ''));
    if (!res.ok) return ack?.(res);
    pushSeatHand(slot);
    pushGameState();
    io.to('host').emit('game:fx', { type: res.action, slot, name: M.game.seats[slot].name });
    ack?.(res);
  });

  sock.on('card:submit', (_, ack) => {
    const slot = mySlot();
    if (slot === null) return ack?.({ ok: false, msg: 'คุณไม่ได้อยู่ในสนาม' });
    const res = G.submitSeat(M.game, slot);
    if (!res.ok) return ack?.(res);

    io.emit('game:actionAnim', { kind: 'play', slot, cardCount: M.game.seats[slot]?.submitted?.cards?.length || 1 });
    if (res.revealed) {
      emitReveal(res.results);
    } else {
      pushSeatHand(slot);
      pushGameState();
    }
    ack?.({ ok: true, revealed: !!res.revealed });
  });

  sock.on('player:emote', (d, ack) => {
    const slot = mySlot();
    if (slot === null) return ack?.({ ok: false, msg: 'ยังไม่ได้ลงสนาม' });
    const emoteId = String(d?.emote || '');
    const em = EMOTES.find(e => e.id === emoteId);
    if (!em) return ack?.({ ok: false, msg: 'Emote ไม่ถูกต้อง' });
    io.emit('game:emote', { slot, emote: em.id, icon: em.icon, label: em.label, from: me.name });
    ack?.({ ok: true });
  });

  /* ----- ฝั่งครู / โฮสต์ ----- */
  sock.on('host:auth', (d, ack) => {
    if (String(d?.pin || '') !== HOST_PIN) return ack?.({ ok: false, msg: 'PIN ไม่ถูกต้อง' });
    isHost = true;
    sock.leave('players');
    sock.join('host');
    ack?.({
      ok: true,
      lobby: lobbyPayload(),
      game: M.game ? G.publicState(M.game, { includeSolution: true }) : null,
    });
  });

  const host = fn => (d, ack) => {
    if (!isHost) return ack?.({ ok: false, msg: 'ต้องใส่ PIN ของครูก่อน' });
    const msg = fn(d);
    ack?.(msg ? { ok: false, msg } : { ok: true });
  };

  sock.on(
    'host:config',
    host(d => {
      if (!d || typeof d !== 'object') return 'ข้อมูลตั้งค่าไม่ถูกต้อง';
      if (M.phase === 'playing' && (d.playMode || d.teamCount || d.roundStyle || d.arenaLimit !== undefined)) {
        return 'ไม่สามารถเปลี่ยนรูปแบบห้องหลักขณะกำลังแข่งได้ (กดกลับหน้าล็อบบี้ก่อน)';
      }

      if (d.playMode === 'solo' || d.playMode === 'team') M.config.playMode = d.playMode;
      if (d.teamAssignMode === 'manual' || d.teamAssignMode === 'random') {
        M.config.teamAssignMode = d.teamAssignMode;
      }
      if (d.roundStyle === 'simultaneous' || d.roundStyle === 'turn') {
        M.config.roundStyle = d.roundStyle;
        if (M.game) M.game.roundStyle = M.config.roundStyle;
      }
      if (d.teamCount !== undefined) {
        M.config.teamCount = Math.max(RULES.minTeams, Math.min(RULES.maxTeams, Number(d.teamCount) || 3));
        for (const p of playersArr()) {
          if (p.teamIndex >= M.config.teamCount) p.teamIndex = -1;
        }
      }
      if (d.arenaLimit !== undefined) {
        M.config.arenaLimit = Math.max(0, Math.min(40, Number(d.arenaLimit) || 0));
        M.heats = [];
      }
      if (d.totalRounds !== undefined) {
        M.config.totalRounds = Math.max(0, Math.min(SCENARIOS.length, Number(d.totalRounds) || 0));
      }
      if (d.roundTimeSec !== undefined) {
        M.config.roundTimeSec = Math.max(0, Math.min(180, Number(d.roundTimeSec) || 0));
      }
      if (d.autoNextSec !== undefined) {
        M.config.autoNextSec = Math.max(0, Math.min(30, Number(d.autoNextSec) || 0));
        if (M.game && M.game.roundPhase === 'reveal') {
          M.game.revealLeft = M.config.autoNextSec;
        }
      }
      if (d.specialCards !== undefined) M.config.specialCards = !!d.specialCards;
      if (d.showCardHint !== undefined) {
        M.config.showCardHint = !!d.showCardHint;
        if (M.game) {
          M.game.showCardHint = M.config.showCardHint;
          pushGameState();
        }
      }
      if (d.handSize !== undefined) {
        M.config.handSize = Math.max(RULES.minHandSize, Math.min(RULES.maxHandSize, Number(d.handSize) || 6));
      }
      if (['all', 'easy', 'medium', 'hard'].includes(d.difficulty)) {
        M.config.difficulty = d.difficulty;
      }
      if (d.theme && THEMES.some(t => t.id === d.theme)) {
        M.config.theme = d.theme;
        io.emit('game:theme', { theme: M.config.theme });
      }
      pushLobby();
    }),
  );

  sock.on(
    'host:randomizeTeams',
    host(() => {
      if (M.phase === 'playing') return 'กำลังแข่งอยู่';
      M.config.playMode = 'team';
      randomizeTeamsInternal();
      pushLobby();
    }),
  );

  sock.on(
    'host:assignTeam',
    host(d => {
      if (M.phase === 'playing') return 'กำลังแข่งอยู่';
      const p = byToken(String(d?.token || ''));
      if (!p) return 'ไม่พบผู้เล่น';
      const ti = Number(d?.teamIndex);
      if (!Number.isInteger(ti) || ti < -1 || ti >= M.config.teamCount) return 'ทีมไม่ถูกต้อง';
      p.teamIndex = ti;
      pushLobby();
    }),
  );

  sock.on(
    'host:bots',
    host(d => {
      if (M.phase === 'playing') return 'เพิ่มหรือลบบอทระหว่างแข่งไม่ได้';
      const count = Math.max(0, Math.min(BOT_PROFILES.length, Number(d?.count) || 0));
      for (const p of playersArr()) {
        if (p.isBot) M.players.delete(p.token);
      }
      const tc = M.config.teamCount;
      const humanCounts = Array(tc).fill(0);
      for (const p of playersArr()) {
        if (!p.isBot && p.online && p.teamIndex >= 0 && p.teamIndex < tc) humanCounts[p.teamIndex]++;
      }
      const emptyTeams = [];
      for (let t = 0; t < tc; t++) if (humanCounts[t] === 0) emptyTeams.push(t);

      for (let i = 0; i < count; i++) {
        const spec = BOT_PROFILES[i];
        const token = 'bot-' + (i + 1);
        const ti = emptyTeams.length ? emptyTeams[i % emptyTeams.length] : i % tc;
        M.players.set(token, newPlayer(token, spec.name, { isBot: true, skill: spec.skill, teamIndex: ti, avatar: spec.avatar }));
      }
      M.heats = [];
      M.heatIndex = -1;
      pushLobby();
    }),
  );

  sock.on(
    'host:heats',
    host(d => {
      if (M.phase === 'playing') return 'กำลังแข่งอยู่';
      const size = Math.max(0, Math.min(40, Number(d?.size ?? M.config.arenaLimit) || 0));
      M.config.arenaLimit = size;
      buildHeatsInternal(size);
      pushLobby();
    }),
  );

  sock.on(
    'host:start',
    host(d => {
      if (M.phase === 'playing') return 'กำลังแข่งอยู่';
      const heatIdx = Number.isInteger(d?.heat) ? d.heat : M.heatIndex + 1;
      return startMatch(heatIdx);
    }),
  );

  sock.on(
    'host:nextRound',
    host(() => {
      if (M.phase !== 'playing' || !M.game) return 'ยังไม่ได้เริ่มเกม';
      if (M.game.roundPhase === 'playing' && M.game.roundStyle === 'simultaneous') {
        const results = G.revealRound(M.game);
        emitReveal(results);
        return;
      }
      advanceRoundOrFinish();
    }),
  );

  sock.on(
    'host:reroll',
    host(() => {
      if (M.phase !== 'playing' || !M.game) return 'ยังไม่ได้เริ่มเกม';
      G.startRound(M.game, { reroll: true });
      io.emit('game:nextRound', { roundNo: M.game.roundNo, reroll: true });
      pushGameState();
    }),
  );

  sock.on(
    'host:revealNow',
    host(() => {
      if (M.phase !== 'playing' || !M.game) return 'ยังไม่ได้เริ่มเกม';
      if (M.game.roundPhase === 'reveal') return 'เฉลยรอบนี้ไปแล้ว';
      const results = G.revealRound(M.game);
      emitReveal(results);
    }),
  );

  sock.on(
    'host:endMatch',
    host(() => {
      if (M.phase !== 'playing' || !M.game) return 'ยังไม่ได้เริ่มเกม';
      finishMatch();
    }),
  );

  sock.on(
    'host:toLobby',
    host(() => {
      M.phase = 'lobby';
      M.game = null;
      M.slotOf.clear();
      M.finalStandings = null;
      io.emit('game:toLobby');
      pushLobby();
    }),
  );

  sock.on(
    'host:resetScores',
    host(() => {
      if (M.phase === 'playing') return 'กำลังแข่งอยู่';
      playersArr().forEach(p => {
        p.totalScore = 0;
        p.gamesPlayed = 0;
        p.wins = 0;
      });
      M.finalStandings = null;
      pushLobby();
    }),
  );

  sock.on(
    'host:kick',
    host(d => {
      const p = byToken(String(d?.token || ''));
      if (!p) return 'ไม่พบผู้เล่น';
      for (const sid of p.sockets) io.sockets.sockets.get(sid)?.disconnect(true);
      M.players.delete(p.token);
      M.heats = M.heats.map(h => h.filter(t => t !== p.token)).filter(h => h.length);
      pushLobby();
    }),
  );

  sock.on(
    'host:sweep',
    host(() => {
      let removed = 0;
      for (const p of playersArr()) {
        if (p.isBot || p.online || p.gamesPlayed > 0) continue;
        M.players.delete(p.token);
        removed++;
      }
      M.heats = M.heats.map(h => h.filter(t => M.players.has(t))).filter(h => h.length);
      pushLobby();
      if (!removed) return 'ไม่มีรายชื่อค้างให้ลบ';
    }),
  );

  sock.on('disconnect', () => {
    if (!me) return;
    me.sockets.delete(sock.id);
    if (!me.sockets.size) {
      me.online = false;
      me.offlineAt = Date.now();
      setTimeout(() => {
        if (!me.sockets.size) pushLobby();
      }, 1000);
    }
    pushLobby();
  });
});

/* ---------------- ตรวจหา IP LAN ที่ใช้ได้จริง ---------------- */

const VIRTUAL_RE = /virtualbox|vmware|hyper-v|vethernet|wsl|loopback|bluetooth|tailscale|zerotier|npcap|tap-|docker/i;

function lanIPs() {
  const out = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (!a || a.family !== 'IPv4' || a.internal) continue;
      if (a.address.startsWith('169.254.')) continue;
      let score = 0;
      if (VIRTUAL_RE.test(name)) score -= 10;
      if (a.address.startsWith('192.168.56.')) score -= 8;
      if (/wi-?fi|wireless|wlan/i.test(name)) score += 3;
      if (/ethernet|lan/i.test(name) && !VIRTUAL_RE.test(name)) score += 4;
      out.push({ ip: a.address, name, score });
    }
  }
  return out.sort((a, b) => b.score - a.score);
}

http.listen(PORT, () => {
  const all = lanIPs();
  const usable = all.filter(i => i.score >= 0);
  const best = usable[0] || all[0] || null;
  const others = all.filter(i => i !== best);
  const line = '='.repeat(60);

  console.log('\n' + line);
  console.log('  CC Card Battle — ศึกการ์ดสารวัตรลิขสิทธิ์ (LAN)');
  console.log(line);

  if (best) {
    console.log('\n  ให้นักเรียนเปิดเบราว์เซอร์แล้วพิมพ์ที่อยู่นี้:\n');
    console.log('      http://' + best.ip + ':' + PORT);
    console.log('\n  จอควบคุมของครู / โปรเจกเตอร์ (เปิดในเครื่องนี้):\n');
    console.log('      http://localhost:' + PORT + '/host.html');
    console.log('\n  PIN สำหรับจอครู:  ' + HOST_PIN);

    if (others.length) {
      console.log('\n  ' + '-'.repeat(56));
      console.log('  หากนักเรียนเข้าอันแรกไม่ได้ ลองอันอื่นในรายการนี้:');
      for (const o of others) {
        const tag = o.score < 0 ? '   (การ์ดเสมือน มักใช้ไม่ได้)' : '';
        console.log('      http://' + o.ip + ':' + PORT + '   [' + o.name + ']' + tag);
      }
    }
  } else {
    console.log('\n  ไม่พบเครือข่าย LAN/WiFi — ทดลองเล่นในเครื่องนี้ได้ที่:\n');
    console.log('      http://localhost:' + PORT);
    console.log('      http://localhost:' + PORT + '/host.html');
    console.log('\n  PIN สำหรับจอครู:  ' + HOST_PIN);
  }

  console.log('\n  *** อย่าปิดหน้าต่างนี้ระหว่างเล่น ***');
  console.log(line + '\n');
});
