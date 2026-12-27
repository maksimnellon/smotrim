// Сервер комнат: синхронизация плеера, чат, реакции и сигналинг для голосового чата.
const path = require('path');
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');
const stickers = require('./stickers');

const PORT = process.env.PORT || 3000;
const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 64 * 1024 });

app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));

// Комната открывается по адресу /r/<код>
app.get('/r/:roomId', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'room.html'));
});

// Настройки для WebRTC. TURN-сервер можно задать переменными окружения.
app.get('/config', (req, res) => {
  const iceServers = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }];
  if (process.env.TURN_URL) {
    iceServers.push({
      urls: process.env.TURN_URL.split(',').map((s) => s.trim()),
      username: process.env.TURN_USERNAME || '',
      credential: process.env.TURN_CREDENTIAL || ''
    });
  }
  res.json({ iceServers });
});

app.get('/healthz', (req, res) => res.send('ok'));

// Стикерпаки из Telegram (если задан TELEGRAM_BOT_TOKEN)
stickers.mount(app);

// ---- Состояние комнат (в памяти) ----
const rooms = new Map();
const ROOM_ID_RE = /^[a-z0-9-]{3,40}$/i;
const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const REACTIONS = ['heart', 'laugh', 'fire', 'wow', 'star'];
const STICKERS = ['laugh', 'sad', 'heart', 'cool', 'fire'];
const COLORS = ['#FF5C4D', '#8B7CFF', '#3DDC97', '#FFC24A', '#8FB4FF', '#FF8A3D', '#F07BD8', '#5FD4E8'];

function getRoom(id) {
  if (!rooms.has(id)) {
    rooms.set(id, {
      id,
      users: new Map(),
      history: [],
      player: { videoId: null, playing: false, time: 0, rate: 1, updatedAt: Date.now() }
    });
  }
  return rooms.get(id);
}

// Текущая позиция видео с учётом времени, прошедшего с последнего обновления
function currentTime(p) {
  if (!p.playing) return p.time;
  return p.time + ((Date.now() - p.updatedAt) / 1000) * p.rate;
}

function publicUsers(room) {
  return [...room.users.values()].map((u) => ({
    id: u.id, name: u.name, color: u.color, inVoice: u.inVoice, muted: u.muted
  }));
}

function clean(text, max) {
  return String(text ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);
}

function nowLabel() {
  return new Date().toISOString();
}

// Простейшая защита от флуда: не больше N событий за окно времени
function limiter(max, windowMs) {
  let count = 0;
  let start = Date.now();
  return () => {
    const t = Date.now();
    if (t - start > windowMs) { start = t; count = 0; }
    count += 1;
    return count <= max;
  };
}

io.on('connection', (socket) => {
  let room = null;
  let user = null;
  const allowChat = limiter(8, 5000);
  const allowReact = limiter(20, 5000);
  const allowPlayer = limiter(20, 5000);

  socket.on('join', ({ roomId, name } = {}, ack) => {
    if (room || typeof roomId !== 'string' || !ROOM_ID_RE.test(roomId)) {
      if (typeof ack === 'function') ack({ error: 'bad_room' });
      return;
    }
    room = getRoom(roomId.toLowerCase());
    user = {
      id: socket.id,
      name: clean(name, 24) || 'Гость',
      color: COLORS[room.users.size % COLORS.length],
      inVoice: false,
      muted: false
    };
    room.users.set(socket.id, user);
    socket.join(room.id);

    const p = room.player;
    if (typeof ack === 'function') {
      ack({
        me: user,
        users: publicUsers(room),
        history: room.history,
        player: { videoId: p.videoId, playing: p.playing, time: currentTime(p), rate: p.rate },
        serverNow: Date.now()
      });
    }
    socket.to(room.id).emit('users', publicUsers(room));
    systemMessage(`${user.name} заходит в комнату`);
  });

  function systemMessage(text) {
    if (!room) return;
    const msg = { system: true, text, at: nowLabel() };
    pushHistory(msg);
    io.to(room.id).emit('chat', msg);
  }

  function pushHistory(msg) {
    room.history.push(msg);
    if (room.history.length > 60) room.history.shift();
  }

  // ---- Плеер ----
  function updatePlayer(patch, by) {
    const p = room.player;
    const time = typeof patch.time === 'number' && isFinite(patch.time) && patch.time >= 0 ? patch.time : currentTime(p);
    Object.assign(p, patch, { time, updatedAt: Date.now() });
    socket.to(room.id).emit('player', {
      videoId: p.videoId, playing: p.playing, time: p.time, rate: p.rate, by, serverNow: Date.now()
    });
  }

  socket.on('player:load', ({ videoId } = {}) => {
    if (!room || !allowPlayer() || !VIDEO_ID_RE.test(String(videoId))) return;
    room.player.videoId = videoId;
    updatePlayer({ videoId, playing: true, time: 0 }, user.name);
    // Отправителю тоже, чтобы все стартовали одинаково
    socket.emit('player', { ...room.player, by: user.name, serverNow: Date.now() });
    systemMessage(`${user.name} включает новое видео`);
  });

  socket.on('player:play', ({ time } = {}) => {
    if (!room || !allowPlayer()) return;
    updatePlayer({ playing: true, time: Number(time) }, user.name);
  });

  socket.on('player:pause', ({ time } = {}) => {
    if (!room || !allowPlayer()) return;
    updatePlayer({ playing: false, time: Number(time) }, user.name);
  });

  socket.on('player:seek', ({ time } = {}) => {
    if (!room || !allowPlayer()) return;
    updatePlayer({ time: Number(time) }, user.name);
  });

  socket.on('player:rate', ({ rate } = {}) => {
    const r = Number(rate);
    if (!room || !allowPlayer() || !(r >= 0.25 && r <= 2)) return;
    updatePlayer({ rate: r }, user.name);
  });

  // ---- Чат, стикеры, реакции ----
  socket.on('chat', ({ text } = {}) => {
    if (!room || !allowChat()) return;
    const t = clean(text, 500);
    if (!t) return;
    const msg = { from: user.id, name: user.name, color: user.color, text: t, at: nowLabel() };
    pushHistory(msg);
    io.to(room.id).emit('chat', msg);
  });

  socket.on('sticker', ({ id, pack } = {}) => {
    if (!room || !allowChat()) return;
    let sticker;
    if (pack) {
      // Стикер из Telegram-пака
      if (typeof pack !== 'string' || typeof id !== 'string' || !stickers.has(pack, id)) return;
      sticker = { pack, id, kind: stickers.kindOf(pack, id) };
    } else {
      if (!STICKERS.includes(id)) return;
      sticker = id;
    }
    const msg = { from: user.id, name: user.name, color: user.color, sticker, at: nowLabel() };
    pushHistory(msg);
    io.to(room.id).emit('chat', msg);
  });

  socket.on('reaction', ({ id } = {}) => {
    if (!room || !allowReact() || !REACTIONS.includes(id)) return;
    io.to(room.id).emit('reaction', { id, name: user.name });
  });

  // ---- Голосовой чат: сервер только передаёт сигналы WebRTC между участниками ----
  socket.on('voice:join', (_, ack) => {
    if (!room) return;
    const peers = [...room.users.values()].filter((u) => u.inVoice && u.id !== user.id).map((u) => u.id);
    user.inVoice = true;
    user.muted = false;
    if (typeof ack === 'function') ack({ peers });
    io.to(room.id).emit('users', publicUsers(room));
  });

  socket.on('voice:leave', () => {
    if (!room || !user.inVoice) return;
    user.inVoice = false;
    socket.to(room.id).emit('voice:left', { id: user.id });
    io.to(room.id).emit('users', publicUsers(room));
  });

  socket.on('voice:mute', ({ muted } = {}) => {
    if (!room) return;
    user.muted = !!muted;
    io.to(room.id).emit('users', publicUsers(room));
  });

  socket.on('voice:speaking', ({ speaking } = {}) => {
    if (!room || !user.inVoice) return;
    socket.to(room.id).emit('voice:speaking', { id: user.id, speaking: !!speaking });
  });

  socket.on('signal', ({ to, data } = {}) => {
    if (!room || typeof to !== 'string' || !room.users.has(to)) return;
    io.to(to).emit('signal', { from: user.id, data });
  });

  socket.on('disconnect', () => {
    if (!room) return;
    room.users.delete(socket.id);
    if (user.inVoice) socket.to(room.id).emit('voice:left', { id: user.id });
    if (room.users.size === 0) {
      // Пустую комнату удаляем через 10 минут, если никто не вернулся
      const id = room.id;
      setTimeout(() => {
        const r = rooms.get(id);
        if (r && r.users.size === 0) rooms.delete(id);
      }, 10 * 60 * 1000);
    } else {
      // Если все были на паузе — состояние сохраняется, иначе видео идёт дальше
      io.to(room.id).emit('users', publicUsers(room));
      systemMessage(`${user.name} выходит из комнаты`);
    }
  });
});

server.listen(PORT, () => {
  console.log(`Сервер запущен: http://localhost:${PORT}`);
});
