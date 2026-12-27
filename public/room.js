// Логика комнаты: вход, синхронный плеер YouTube, чат, реакции, голосовой чат (WebRTC).
(function () {
  const $ = (id) => document.getElementById(id);
  const roomId = decodeURIComponent(location.pathname.split('/').filter(Boolean).pop() || '').toLowerCase();
  const initialVideo = parseYouTubeId(new URLSearchParams(location.search).get('v'));
  const roomUrl = location.origin + '/r/' + roomId;

  if (!/^[a-z0-9-]{3,40}$/.test(roomId)) { location.href = '/'; return; }

  $('room-code').textContent = 'Комната ' + roomId;
  $('room-link').innerHTML = icon('link') + escapeHtml(roomUrl.replace(/^https?:\/\//, ''));
  history.replaceState(null, '', '/r/' + roomId);

  let socket = null;
  let me = null;
  let users = [];
  let messageCount = 0;
  let serverOffset = 0; // serverNow - Date.now()

  // ===================== Плеер =====================
  // state — что сейчас должно идти у всех. time действителен на момент at (локальное время).
  const state = { videoId: null, playing: false, time: 0, rate: 1, at: Date.now() };
  let player = null;
  let playerReady = false;
  let ytLoaded = false;
  let suppressUntil = 0;    // пока применяем чужую команду — свои события не отправляем
  let lastSample = null;    // для распознавания перемотки
  let loadedVideoId = null;

  function targetTime() {
    return state.playing ? state.time + ((Date.now() - state.at) / 1000) * state.rate : state.time;
  }
  function suppress(ms) { suppressUntil = Math.max(suppressUntil, Date.now() + ms); }
  function suppressed() { return Date.now() < suppressUntil; }
  function cur() { try { return player.getCurrentTime() || 0; } catch (e) { return 0; } }
  function ps() { try { return player.getPlayerState(); } catch (e) { return -1; } }

  function setState(p, atLocal) {
    state.videoId = p.videoId ?? state.videoId;
    state.playing = !!p.playing;
    state.time = Number(p.time) || 0;
    state.rate = Number(p.rate) || 1;
    state.at = atLocal ?? Date.now();
    $('empty').hidden = !!state.videoId;
  }

  function loadYouTubeApi() {
    if (ytLoaded) return;
    ytLoaded = true;
    const s = document.createElement('script');
    s.src = 'https://www.youtube.com/iframe_api';
    document.head.appendChild(s);
  }

  window.onYouTubeIframeAPIReady = function () {
    player = new YT.Player('player', {
      width: '100%', height: '100%',
      playerVars: { playsinline: 1, rel: 0, modestbranding: 1, controls: 1, origin: location.origin },
      events: {
        onReady: () => { playerReady = true; applyState(); },
        onStateChange: onPlayerState,
        onPlaybackRateChange: (e) => {
          if (suppressed() || !state.videoId) return;
          setState({ ...state, time: cur(), rate: e.data });
          socket.emit('player:rate', { rate: e.data });
        },
        onAutoplayBlocked: () => { $('unblock').hidden = false; }
      }
    });
  };

  // Привести плеер к общему состоянию
  function applyState() {
    if (!playerReady || !state.videoId) return;
    suppress(1500);
    const t = targetTime();
    if (loadedVideoId !== state.videoId) {
      loadedVideoId = state.videoId;
      if (state.playing) player.loadVideoById({ videoId: state.videoId, startSeconds: t });
      else player.cueVideoById({ videoId: state.videoId, startSeconds: t });
      lastSample = null;
      return;
    }
    if (Math.abs(cur() - t) > 0.8) player.seekTo(t, true);
    try { if (player.getPlaybackRate() !== state.rate) player.setPlaybackRate(state.rate); } catch (e) {}
    if (state.playing && ps() !== YT.PlayerState.PLAYING) player.playVideo();
    if (!state.playing && ps() === YT.PlayerState.PLAYING) player.pauseVideo();
    lastSample = null;
  }

  function onPlayerState(e) {
    const S = YT.PlayerState;
    if (e.data === S.PLAYING) $('unblock').hidden = true;
    if (suppressed()) {
      // Видео само стартовало, хотя у всех пауза — останавливаем
      if (!state.playing && e.data === S.PLAYING) player.pauseVideo();
      return;
    }
    if (!state.videoId) return;
    const t = cur();
    if (e.data === S.PLAYING) {
      if (!state.playing || Math.abs(t - targetTime()) > 1.5) {
        setState({ ...state, playing: true, time: t });
        socket.emit('player:play', { time: t });
      }
    } else if (e.data === S.PAUSED || e.data === S.ENDED) {
      if (state.playing) {
        setState({ ...state, playing: false, time: t });
        socket.emit('player:pause', { time: t });
      }
    }
  }

  // Раз в секунду: ловим ручную перемотку и подтягиваем отставших
  setInterval(() => {
    if (!playerReady || !state.videoId || loadedVideoId !== state.videoId) return;
    const now = Date.now();
    const t = cur();
    const st = ps();
    if (suppressed()) { lastSample = { t, at: now }; return; }
    if (lastSample && (st === YT.PlayerState.PLAYING || st === YT.PlayerState.PAUSED)) {
      const moving = st === YT.PlayerState.PLAYING;
      const expected = lastSample.t + (moving ? ((now - lastSample.at) / 1000) * state.rate : 0);
      if (Math.abs(t - expected) > 2) {
        // Пользователь перемотал
        setState({ ...state, time: t, playing: moving });
        socket.emit('player:seek', { time: t });
        lastSample = { t, at: now };
        return;
      }
    }
    lastSample = { t, at: now };
    // Отстали или убежали вперёд больше чем на 1,5 с — догоняем
    if (state.playing && st === YT.PlayerState.PLAYING && Math.abs(t - targetTime()) > 1.5) {
      suppress(1500);
      player.seekTo(targetTime(), true);
    }
    // Видео у всех идёт, а у нас стоит (например, автозапуск заблокирован)
    if (state.playing && (st === YT.PlayerState.CUED || st === -1)) $('unblock').hidden = false;
  }, 1000);

  $('unblock-btn').addEventListener('click', () => {
    $('unblock').hidden = true;
    suppress(1500);
    player.seekTo(targetTime(), true);
    player.playVideo();
  });

  $('video-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const id = parseYouTubeId($('video-url').value);
    if (!id) { $('video-error').textContent = 'Не похоже на ссылку YouTube.'; return; }
    $('video-error').textContent = '';
    $('video-url').value = '';
    socket.emit('player:load', { videoId: id });
  });
  $('video-url').addEventListener('input', () => { $('video-error').textContent = ''; });

  // ===================== Вход =====================
  const savedName = localStorage.getItem('smotrim:name') || '';
  $('name-input').value = savedName;
  setTimeout(() => $('name-input').focus(), 50);

  $('join-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const name = $('name-input').value.trim();
    if (!name) { $('name-error').textContent = 'Введите имя.'; return; }
    try { localStorage.setItem('smotrim:name', name); } catch (err) {}
    $('join-modal').remove();
    connect(name);
    loadYouTubeApi();
  });
  $('name-input').addEventListener('input', () => { $('name-error').textContent = ''; });

  function connect(name) {
    socket = io({ transports: ['websocket', 'polling'] });
    let firstJoin = true;

    socket.on('connect', () => {
      socket.emit('join', { roomId, name }, (res) => {
        if (!res || res.error) { toast('Не удалось войти в комнату'); return; }
        me = res.me;
        serverOffset = res.serverNow - Date.now();
        users = res.users;
        if (firstJoin) {
          $('messages').innerHTML = '';
          messageCount = 0;
          res.history.forEach(addMessage);
        }
        setSync(true);
        renderPeople();
        if (res.player.videoId) {
          setState(res.player);
          applyState();
        } else if (firstJoin && initialVideo) {
          socket.emit('player:load', { videoId: initialVideo });
        }
        if (!firstJoin && voice.stream) rejoinVoice();
        firstJoin = false;
      });
    });

    socket.on('disconnect', () => setSync(false));
    socket.on('users', (list) => { users = list; renderPeople(); setSync(true); });
    socket.on('player', (p) => {
      setState(p, p.serverNow - serverOffset);
      applyState();
    });
    socket.on('chat', addMessage);
    socket.on('reaction', ({ id }) => burst(id));

    socket.on('signal', onSignal);
    socket.on('voice:left', ({ id }) => closePeer(id));
    socket.on('voice:speaking', ({ id, speaking }) => setTalking(id, speaking));
  }

  function setSync(ok) {
    const n = users.length;
    $('sync').classList.toggle('off', !ok);
    $('sync-text').textContent = ok ? `Синхронно · ${n} ${plural(n, 'зритель', 'зрителя', 'зрителей')}` : 'Нет связи, переподключаемся…';
  }

  function plural(n, one, few, many) {
    const a = n % 10, b = n % 100;
    if (a === 1 && b !== 11) return one;
    if (a >= 2 && a <= 4 && (b < 12 || b > 14)) return few;
    return many;
  }

  // ===================== Участники =====================
  const talking = new Set();

  function initials(name) { return (name || '?').trim().slice(0, 1).toUpperCase(); }

  function renderPeople() {
    const box = $('people');
    box.innerHTML = '';
    users.forEach((u) => {
      const isMe = me && u.id === me.id;
      const cls = ['av'];
      if (isMe) cls.push('me');
      if (!u.inVoice) cls.push('out');
      if (talking.has(u.id) && u.inVoice && !u.muted) cls.push('talking');
      const status = !u.inVoice ? 'не в голосовом чате' : u.muted ? 'микрофон выключен' : 'в голосовом чате';
      const el = document.createElement('div');
      el.className = 'person';
      el.innerHTML = `<span class="${cls.join(' ')}" style="background:${u.color}" title="${escapeHtml(u.name)}: ${status}">${escapeHtml(isMe ? 'Вы' : initials(u.name))}${u.inVoice && u.muted ? `<span class="mute-badge">${icon('micOff')}</span>` : ''}</span><small>${escapeHtml(isMe ? 'Вы' : u.name)}</small><span class="sr-only">${status}</span>`;
      box.appendChild(el);
    });
  }

  // ===================== Чат =====================
  function timeLabel(iso) {
    const d = new Date(iso);
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  }

  function addMessage(m) {
    const box = $('messages');
    const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
    const el = document.createElement('div');
    if (m.system) {
      el.className = 'msg system';
      el.textContent = m.text;
    } else {
      const isMe = me && m.from === me.id;
      const tg = m.sticker && typeof m.sticker === 'object' ? m.sticker : null;
      const st = m.sticker && !tg ? STICKERS.find((s) => s.id === m.sticker) : null;
      const body = tg
        ? `<span class="msg-tg" role="img" aria-label="Стикер"></span>`
        : st
        ? `<span class="msg-sticker" style="background:${st.bg}" role="img" aria-label="${escapeHtml(st.label)}"><svg class="i" viewBox="0 0 24 24" stroke="${st.ink}" aria-hidden="true"><path d="${ICONS[st.id]}"/></svg></span>`
        : `<span class="msg-text">${escapeHtml(m.text || '')}</span>`;
      el.className = 'msg';
      el.innerHTML = `<span class="av" style="background:${m.color}">${escapeHtml(isMe ? 'Вы' : initials(m.name))}</span><div class="msg-body"><b>${escapeHtml(isMe ? 'Вы' : m.name)}<time>${timeLabel(m.at)}</time></b>${body}</div>`;
      if (tg) {
        const pack = tgPacks.find((p) => p.name === tg.pack);
        const info = pack && pack.stickers.find((x) => x.id === tg.id);
        el.querySelector('.msg-tg').appendChild(tgSticker({ ...tg, thumb: info ? info.thumb : true, emoji: info ? info.emoji : '' }, 'chat'));
      }
      messageCount += 1;
      $('count').textContent = `${messageCount} ${plural(messageCount, 'сообщение', 'сообщения', 'сообщений')}`;
    }
    box.appendChild(el);
    while (box.children.length > 120) box.firstChild.remove();
    if (atBottom || (me && m.from === me.id)) box.scrollTop = box.scrollHeight;
  }

  $('chat-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const t = $('chat-input').value.trim();
    if (!t || !socket) return;
    socket.emit('chat', { text: t });
    $('chat-input').value = '';
  });

  REACTIONS.forEach((r) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.setAttribute('aria-label', r.label);
    b.innerHTML = `<svg class="i" viewBox="0 0 24 24" stroke="${r.bg}" style="stroke-width:2.2" aria-hidden="true"><path d="${ICONS[r.id]}"/></svg>`;
    b.addEventListener('click', () => socket && socket.emit('reaction', { id: r.id }));
    $('reacts').appendChild(b);
  });

  // ---------- Стикеры: паки из Telegram, если они настроены, иначе базовые ----------
  function renderBasicStickers() {
    $('stickers').classList.remove('tg');
    $('stickers').innerHTML = '';
    STICKERS.forEach((s) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.style.background = s.bg;
      b.setAttribute('aria-label', s.label);
      b.innerHTML = `<svg class="i" viewBox="0 0 24 24" stroke="${s.ink}" aria-hidden="true"><path d="${ICONS[s.id]}"/></svg>`;
      b.addEventListener('click', () => socket && socket.emit('sticker', { id: s.id }));
      $('stickers').appendChild(b);
    });
  }

  let tgPacks = [];
  let activePack = 0;
  const canWebm = !!document.createElement('video').canPlayType('video/webm; codecs="vp9"');
  let lottieLoading = null;

  function loadLottie() {
    if (window.lottie) return Promise.resolve(window.lottie);
    if (!lottieLoading) {
      lottieLoading = new Promise((resolve, reject) => {
        const sc = document.createElement('script');
        sc.src = '/vendor/lottie_light.min.js';
        sc.onload = () => resolve(window.lottie);
        sc.onerror = reject;
        document.head.appendChild(sc);
      });
    }
    return lottieLoading;
  }

  function stickerUrl(pack, id, thumb) {
    return `/sticker/${encodeURIComponent(pack)}/${encodeURIComponent(id)}${thumb ? '?thumb=1' : ''}`;
  }

  // Рисует стикер. mode: 'tray' — в панели (анимация только при наведении), 'chat' — в сообщении
  function tgSticker(st, mode) {
    const box = document.createElement('span');
    box.className = 'tg-st';
    const still = () => {
      const img = document.createElement('img');
      img.loading = 'lazy';
      img.alt = '';
      img.src = stickerUrl(st.pack, st.id, true);
      img.onerror = () => { img.remove(); box.textContent = st.emoji || '?'; };
      return img;
    };
    if (st.kind === 'webp') {
      const img = document.createElement('img');
      img.loading = 'lazy';
      img.alt = '';
      img.src = stickerUrl(st.pack, st.id);
      box.appendChild(img);
      return box;
    }
    if (st.kind === 'webm' && !canWebm) { box.appendChild(still()); return box; }
    if (mode === 'tray' && st.thumb) {
      // В панели — статичная картинка, анимация при наведении (меньше нагрузки на компьютер)
      box.appendChild(still());
      let anim = null;
      box.parentElementReady = (btn) => {
        btn.addEventListener('mouseenter', () => { if (!anim) anim = playInto(box, st, true); });
        btn.addEventListener('mouseleave', () => { if (anim) { anim.stop(); anim = null; box.innerHTML = ''; box.appendChild(still()); } });
      };
      return box;
    }
    playInto(box, st, mode !== 'chat');
    if (mode === 'chat') box.addEventListener('click', () => playInto(box, st, false));
    return box;
  }

  // Проигрывает анимированный (.tgs) или видео (.webm) стикер внутри box
  function playInto(box, st, loop) {
    box.innerHTML = '';
    if (st.kind === 'webm') {
      const v = document.createElement('video');
      v.src = stickerUrl(st.pack, st.id);
      v.muted = true; v.autoplay = true; v.playsInline = true; v.loop = loop;
      box.appendChild(v);
      v.play().catch(() => {});
      return { stop: () => { v.pause(); v.removeAttribute('src'); v.load(); } };
    }
    let a = null;
    let stopped = false;
    loadLottie().then((lottie) => {
      if (stopped) return;
      a = lottie.loadAnimation({ container: box, renderer: 'svg', loop: loop ? true : 2, autoplay: true, path: stickerUrl(st.pack, st.id) });
    }).catch(() => { box.textContent = st.emoji || '?'; });
    return { stop: () => { stopped = true; if (a) a.destroy(); } };
  }

  function renderTgTabs() {
    const tabs = $('sticker-tabs');
    tabs.hidden = false;
    tabs.innerHTML = '';
    tgPacks.forEach((p, i) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.setAttribute('role', 'tab');
      b.setAttribute('aria-selected', String(i === activePack));
      b.textContent = p.title;
      b.title = p.title;
      b.addEventListener('click', () => { activePack = i; renderTgTabs(); renderTgGrid(); });
      tabs.appendChild(b);
    });
  }

  function renderTgGrid() {
    const grid = $('stickers');
    grid.classList.add('tg');
    grid.innerHTML = '';
    const p = tgPacks[activePack];
    if (!p) return;
    p.stickers.forEach((s) => {
      const st = { ...s, pack: p.name };
      const b = document.createElement('button');
      b.type = 'button';
      b.setAttribute('aria-label', `Стикер ${s.emoji || ''}`.trim());
      const el = tgSticker(st, 'tray');
      b.appendChild(el);
      if (el.parentElementReady) el.parentElementReady(b);
      b.addEventListener('click', () => socket && socket.emit('sticker', { pack: p.name, id: s.id }));
      grid.appendChild(b);
    });
    grid.scrollTop = 0;
  }

  // Панель стикеров открывается кнопкой рядом с полем ввода
  function setStickerPanel(open) {
    $('sticker-panel').hidden = !open;
    $('sticker-toggle').setAttribute('aria-expanded', String(open));
    if (open) $('messages').scrollTop = $('messages').scrollHeight;
  }
  $('sticker-toggle').addEventListener('click', () => setStickerPanel($('sticker-panel').hidden));
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('sticker-panel').hidden) setStickerPanel(false); });

  renderBasicStickers();
  fetch('/stickers').then((r) => r.json()).then((list) => {
    if (!Array.isArray(list) || !list.length) return;
    tgPacks = list.filter((p) => p.stickers && p.stickers.length);
    if (!tgPacks.length) return;
    renderTgTabs();
    renderTgGrid();
  }).catch(() => {});

  function burst(id) {
    const r = REACTIONS.find((x) => x.id === id);
    if (!r) return;
    const s = document.createElement('span');
    s.style.background = r.bg;
    s.style.right = Math.round(Math.random() * 24) + 'px';
    s.innerHTML = `<svg viewBox="0 0 24 24" stroke="${r.ink}" aria-hidden="true"><path d="${ICONS[r.id]}"/></svg>`;
    $('fx').appendChild(s);
    setTimeout(() => s.remove(), 2700);
  }

  $('invite-btn').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(roomUrl);
      toast('Ссылка скопирована — отправьте её друзьям');
    } catch (e) {
      prompt('Скопируйте ссылку на комнату:', roomUrl);
    }
  });

  let toastTimer = null;
  function toast(text) {
    let t = document.querySelector('.toast');
    if (!t) { t = document.createElement('div'); t.className = 'toast'; t.setAttribute('role', 'status'); document.body.appendChild(t); }
    t.textContent = text;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.remove(), 3000);
  }

  // ===================== Голосовой чат =====================
  const voice = { stream: null, muted: false, peers: new Map(), iceServers: null, ctx: null, speaking: false };
  $('voice-join-ic').setAttribute('d', ICONS.headphones);
  $('mic-ic').setAttribute('d', ICONS.micOn);

  async function getIce() {
    if (voice.iceServers) return voice.iceServers;
    try { voice.iceServers = (await (await fetch('/config')).json()).iceServers; }
    catch (e) { voice.iceServers = [{ urls: 'stun:stun.l.google.com:19302' }]; }
    return voice.iceServers;
  }

  $('voice-join').addEventListener('click', async () => {
    if (!socket) return;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      toast('Браузер не даёт доступ к микрофону. Откройте сайт по https://');
      return;
    }
    try {
      voice.stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
      });
    } catch (e) {
      toast('Нет доступа к микрофону. Разрешите его в настройках браузера.');
      return;
    }
    await getIce();
    voice.muted = false;
    startLocalMeter();
    joinVoiceSignal();
    $('voice-join').hidden = true;
    $('mic-btn').hidden = false;
    $('voice-leave').hidden = false;
    updateMicBtn();
  });

  function joinVoiceSignal() {
    socket.emit('voice:join', null, ({ peers }) => {
      peers.forEach((id) => createPeer(id, true));
    });
  }

  function rejoinVoice() {
    [...voice.peers.keys()].forEach(closePeer);
    joinVoiceSignal();
    socket.emit('voice:mute', { muted: voice.muted });
  }

  function createPeer(id, initiator) {
    const pc = new RTCPeerConnection({ iceServers: voice.iceServers });
    const audio = new Audio();
    audio.autoplay = true;
    const peer = { pc, audio, initiator, makingOffer: false };
    voice.peers.set(id, peer);
    voice.stream.getTracks().forEach((t) => pc.addTrack(t, voice.stream));
    pc.onicecandidate = (e) => { if (e.candidate) socket.emit('signal', { to: id, data: { candidate: e.candidate } }); };
    pc.ontrack = (e) => { audio.srcObject = e.streams[0]; audio.play().catch(() => {}); };
    pc.onconnectionstatechange = () => { if (pc.connectionState === 'failed') pc.restartIce && pc.restartIce(); };
    if (initiator) {
      pc.onnegotiationneeded = async () => {
        try {
          peer.makingOffer = true;
          await pc.setLocalDescription(await pc.createOffer());
          socket.emit('signal', { to: id, data: { description: pc.localDescription } });
        } catch (e) { console.warn(e); } finally { peer.makingOffer = false; }
      };
    }
    return peer;
  }

  async function onSignal({ from, data }) {
    if (!voice.stream || !data) return;
    let peer = voice.peers.get(from);
    try {
      if (data.description) {
        if (data.description.type === 'offer') {
          if (peer) closePeer(from);
          peer = createPeer(from, false);
          await peer.pc.setRemoteDescription(data.description);
          await peer.pc.setLocalDescription(await peer.pc.createAnswer());
          socket.emit('signal', { to: from, data: { description: peer.pc.localDescription } });
          (peer.pending || []).forEach((c) => peer.pc.addIceCandidate(c).catch(() => {}));
        } else if (peer) {
          await peer.pc.setRemoteDescription(data.description);
        }
      } else if (data.candidate) {
        if (!peer) return;
        if (peer.pc.remoteDescription) await peer.pc.addIceCandidate(data.candidate);
        else (peer.pending = peer.pending || []).push(data.candidate);
      }
    } catch (e) { console.warn('signal error', e); }
  }

  function closePeer(id) {
    const p = voice.peers.get(id);
    if (!p) return;
    try { p.pc.close(); } catch (e) {}
    p.audio.srcObject = null;
    voice.peers.delete(id);
    setTalking(id, false);
  }

  $('mic-btn').addEventListener('click', () => {
    voice.muted = !voice.muted;
    voice.stream.getAudioTracks().forEach((t) => { t.enabled = !voice.muted; });
    socket.emit('voice:mute', { muted: voice.muted });
    if (voice.muted && voice.speaking) { voice.speaking = false; socket.emit('voice:speaking', { speaking: false }); setTalking(me.id, false); }
    updateMicBtn();
  });

  function updateMicBtn() {
    $('mic-btn').classList.toggle('off', voice.muted);
    $('mic-btn').setAttribute('aria-label', voice.muted ? 'Включить микрофон' : 'Выключить микрофон');
    $('mic-ic').setAttribute('d', voice.muted ? ICONS.micOff : ICONS.micOn);
  }

  $('voice-leave').addEventListener('click', () => {
    [...voice.peers.keys()].forEach(closePeer);
    if (voice.stream) voice.stream.getTracks().forEach((t) => t.stop());
    voice.stream = null;
    if (voice.ctx) { voice.ctx.close(); voice.ctx = null; }
    socket.emit('voice:leave');
    setTalking(me.id, false);
    $('voice-join').hidden = false;
    $('mic-btn').hidden = true;
    $('voice-leave').hidden = true;
  });

  // Определяем, когда вы говорите, и сообщаем остальным (для подсветки и приглушения фильма)
  function startLocalMeter() {
    try {
      voice.ctx = new (window.AudioContext || window.webkitAudioContext)();
      const src = voice.ctx.createMediaStreamSource(voice.stream);
      const an = voice.ctx.createAnalyser();
      an.fftSize = 512;
      src.connect(an);
      const buf = new Uint8Array(an.fftSize);
      let loud = 0, quiet = 0;
      const tick = () => {
        if (!voice.ctx) return;
        an.getByteTimeDomainData(buf);
        let sum = 0;
        for (let i = 0; i < buf.length; i++) { const v = (buf[i] - 128) / 128; sum += v * v; }
        const rms = Math.sqrt(sum / buf.length);
        if (rms > 0.04 && !voice.muted) { loud++; quiet = 0; } else { quiet++; loud = 0; }
        if (!voice.speaking && loud > 3) { voice.speaking = true; socket.emit('voice:speaking', { speaking: true }); setTalking(me.id, true); }
        if (voice.speaking && quiet > 25) { voice.speaking = false; socket.emit('voice:speaking', { speaking: false }); setTalking(me.id, false); }
        setTimeout(tick, 50);
      };
      tick();
    } catch (e) { console.warn('meter', e); }
  }

  // Приглушение фильма, пока кто-то другой говорит
  let ducked = false, savedVolume = 100, unduckTimer = null;
  function setTalking(id, on) {
    if (on) talking.add(id); else talking.delete(id);
    renderPeople();
    const others = [...talking].some((x) => !me || x !== me.id);
    if (!playerReady) return;
    if (others && $('duck').checked) {
      clearTimeout(unduckTimer);
      if (!ducked) {
        try { savedVolume = player.getVolume(); player.setVolume(Math.round(savedVolume * 0.35)); ducked = true; } catch (e) {}
      }
    } else if (ducked) {
      clearTimeout(unduckTimer);
      unduckTimer = setTimeout(() => { try { player.setVolume(savedVolume); } catch (e) {} ducked = false; }, 600);
    }
  }
  $('duck').addEventListener('change', () => { if (!$('duck').checked && ducked) { player.setVolume(savedVolume); ducked = false; } });
})();
