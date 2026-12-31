/* ひろばの「みんなの部屋」：ここで集まって、ホストがゲームを選ぶと全員でそのゲームへ
 * 安定化版：合図サーバーからの切断→自動でつなぎ直し、画面に戻ったときの確認、
 * ハートビート（fuu-ping/fuu-pong）、止まった接続の作り直し、PeerJS標準のTURNを残す、など */
(function () {
  'use strict';
  var P = window.FuuParty, $ = function (id) { return document.getElementById(id); };
  var PREFIX = 'fuuhub-v1-', CH = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  var Q = new URLSearchParams(location.search);
  // PeerJS 1.5.x の標準設定には TURN（turn:*.turn.peerjs.com）が入っている。
  // config.iceServers を指定すると標準設定ごと置き換わり TURN が消えるので、?ice= 指定時だけ上書きする。
  var OPTS = { debug: 1 };
  if (Q.get('ice')) OPTS.config = { iceServers: Q.get('ice').split(',').map(function (u) { return { urls: u }; }) };
  if (Q.get('peerhost')) { OPTS.host = Q.get('peerhost'); OPTS.port = +(Q.get('peerport') || 9000); OPTS.path = Q.get('peerpath') || '/'; OPTS.secure = Q.get('peersecure') === '1'; }
  var peer = null, conns = [], hostConn = null, members = [], me = null, tries = 0;
  var left = false, moving = false, hostOpen = false, hostTries = 0, sigTries = 0;
  var dialing = false, dialAt = 0, guestOk = false, guestFails = 0, guestGoneSince = 0;
  var lastHostMsg = 0, lastPong = 0, helloOk = false, openedAt = 0, hbTimer = null, sigTimer = null, moveTimer = null;
  var HB_MS = 4000, DEAD_MS = 14000, DIAL_TIMEOUT = 12000;

  function esc(s) { return String(s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
  function gen() { var s = ''; for (var i = 0; i < 4; i++) s += CH[Math.floor(Math.random() * CH.length)]; return s; }
  function nameOf() { var n = $('prName').value.trim().slice(0, 8); if (!n) { alert('ニックネームを入れてね'); return null; } try { localStorage.setItem('fuu-name', n); } catch (e) {} return n; }
  function status(t) { $('prStatus').textContent = t || ''; }
  function now() { return Date.now(); }
  function render() {
    var on = !!me;
    $('prForm').style.display = on ? 'none' : '';
    $('prIn').style.display = on ? '' : 'none';
    document.body.classList.toggle('in-party', on);
    if (!on) return;
    $('prCode').textContent = me.code;
    $('prList').innerHTML = members.map(function (m) { return '<span class="pm">' + (m.host ? '👑' : '🙂') + esc(m.name) + '</span>'; }).join('');
    $('prHint').textContent = me.host ? '下の明るいカード（対応ゲーム）をタップすると、全員でそのゲームに移ります' : 'ホストがゲームを選ぶと自動で移動します';
  }
  function errText(t) {
    if (t === 'network' || t === 'server-error' || t === 'socket-error' || t === 'socket-closed') return 'つなぐためのサーバーに届きません。電波やWi-Fiを確かめて、少し待ってね';
    if (t === 'browser-incompatible') return 'このブラウザはオンライン対戦に対応していません。Chrome か Safari の新しい版で開いてね';
    if (t === 'unavailable-id') return '前の部屋の情報がまだ残っています。少し待ってからもう一度ためしてね';
    if (t === 'peer-unavailable') return '部屋が見つかりません';
    return '通信エラー：' + t;
  }
  function liveConns() { return conns.filter(function (c) { return c.open && c.pname; }); }
  function hostBroadcast() {
    members = [{ name: me.name, host: true }].concat(liveConns().map(function (c) { return { name: c.pname }; }));
    render();
    conns.forEach(function (c) { try { if (c.open) c.send({ t: 'members', list: members }); } catch (e) {} });
  }

  /* ---------- 合図サーバー（PeerJS Cloud）との接続を保つ ---------- */
  function ensureSignaling() {
    if (left || moving || !peer || peer.destroyed) return;
    if (peer.disconnected) {
      try { peer.reconnect(); } catch (e) {}
      if (me && me.host && !hostOpen) status('つなぎなおしています…');
    }
  }
  function watchPeer(p) {
    p.on('disconnected', function () {
      if (p !== peer || left || moving) return;
      // 既存の相手との通信は生きているが、新しい人は入れなくなる。すぐつなぎ直す
      setTimeout(ensureSignaling, 800);
    });
    p.on('close', function () { if (p === peer) peer = null; });
  }
  function startWatchers() {
    if (sigTimer) return;
    sigTimer = setInterval(ensureSignaling, 5000);
    hbTimer = setInterval(heartbeat, HB_MS);
    document.addEventListener('visibilitychange', function () { if (!document.hidden) onWake(); });
    window.addEventListener('pageshow', function (e) { if (e.persisted) onWake(); });
    window.addEventListener('online', function () { onWake(); });
    window.addEventListener('pagehide', function () { /* 戻ってきたとき onWake で確認する */ });
  }
  function onWake() {
    if (!me || left || moving) return;
    ensureSignaling();
    if (!me.host) {
      if (hostConn && hostConn.open && now() - lastHostMsg > DEAD_MS) { lastHostMsg = now(); try { hostConn.send({ t: 'fuu-ping', ts: now() }); } catch (e) {} }
      if (!(hostConn && hostConn.open)) guestRedial(true);
    } else {
      checkHostConns();
    }
  }

  /* ---------- ハートビート ---------- */
  function heartbeat() {
    if (!me || left || moving) return;
    if (me.host) {
      conns.forEach(function (c) { try { if (c.open) c.send({ t: 'fuu-ping', ts: now() }); } catch (e) {} });
      checkHostConns();
    } else {
      if (hostConn && hostConn.open) {
        try { hostConn.send({ t: 'fuu-ping', ts: now() }); } catch (e) {}
        // つながったのにメンバー一覧が届かない（helloが落ちた）ときは hello を送り直す
        if (!helloOk && now() - openedAt > 3000) sendHello(hostConn);
        if (now() - lastHostMsg > DEAD_MS) {
          // つながっているように見えて届いていない → 作り直す
          try { hostConn.close(); } catch (e) {}
          hostConn = null; guestRedial(true);
        }
      } else if (!dialing || now() - dialAt > DIAL_TIMEOUT) {
        guestRedial(false);
      }
    }
  }
  function checkHostConns() {
    var changed = false;
    conns = conns.filter(function (c) {
      var dead = !c.open;   // 返事がないだけでは切らない（画面が裏にある端末はタイマーが遅くなるため）
      if (dead) { changed = true; try { c.close(); } catch (e) {} }
      return !dead;
    });
    if (changed) hostBroadcast();
  }

  /* ---------- ホスト ---------- */
  // この端末の目印。再読み込みしても同じなので、ホストは古い接続を見分けて外せる
  var cid = (function () { try { var c = sessionStorage.getItem('fuu-party-cid'); if (!c) { c = Math.random().toString(36).slice(2, 10); sessionStorage.setItem('fuu-party-cid', c); } return c; } catch (e) { return Math.random().toString(36).slice(2, 10); } })();
  function remember() { try { sessionStorage.setItem('fuu-party', JSON.stringify({ code: me.code, name: me.name, host: !!me.host })); } catch (e) {} }
  function openHost(inf) {
    me = inf; left = false; remember(); render(); status('部屋を開いています…');
    startWatchers();
    var p = peer = new Peer(PREFIX + inf.code, OPTS);
    watchPeer(p);
    p.on('open', function () {
      if (p !== peer) return;
      var again = hostOpen;
      hostOpen = true; tries = 0; sigTries = 0;
      status('');
      if (!again) hostBroadcast(); else render();
    });
    p.on('connection', function (c) {
      c.lastSeen = now();
      c.on('open', function () { c.lastSeen = now(); });
      c.on('data', function (m) {
        if (!m || p !== peer) return;
        c.lastSeen = now();
        if (m.t === 'hello') {
          c.pname = String(m.name || 'ななし').slice(0, 8);
          c.cid = typeof m.cid === 'string' ? m.cid.slice(0, 20) : null;
          // 同じ人がつなぎ直したときは古い接続を外す
          conns = conns.filter(function (x) { if (x !== c && (x.peer === c.peer || (c.cid && x.cid === c.cid))) { try { x.close(); } catch (e) {} return false; } return true; });
          if (conns.indexOf(c) < 0) conns.push(c);
          hostBroadcast();
          if (moving && moving.game) { try { c.send({ t: 'fuu-goto', game: moving.game }); } catch (e) {} }
        } else if (m.t === 'fuu-ping') {
          c.pong = true;
          try { c.send({ t: 'fuu-pong', ts: m.ts }); } catch (e) {}
        } else if (m.t === 'fuu-pong') { c.pong = true; }
      });
      c.on('close', function () { conns = conns.filter(function (x) { return x !== c; }); if (p === peer && !left) hostBroadcast(); });
      c.on('error', function () { conns = conns.filter(function (x) { return x !== c; }); if (p === peer && !left) hostBroadcast(); });
    });
    p.on('error', function (e) {
      if (p !== peer || left) return;
      if (e.type === 'unavailable-id' && ++tries < 25) {
        try { p.destroy(); } catch (x) {} peer = null; hostOpen = false;
        status('部屋を開きなおしています…（' + tries + '）');
        setTimeout(function () { if (!left) openHost(inf); }, 2500);
      } else if (e.type === 'network' || e.type === 'server-error' || e.type === 'socket-error' || e.type === 'socket-closed') {
        // 合図サーバーに届かない：作り直して再挑戦
        if (++sigTries <= 20) {
          status(errText(e.type) + '（' + sigTries + '）');
          try { p.destroy(); } catch (x) {} peer = null; hostOpen = false;
          setTimeout(function () { if (!left) openHost(inf); }, Math.min(1500 * sigTries, 6000));
        } else status(errText(e.type));
      } else if (e.type !== 'peer-unavailable') status(errText(e.type));
    });
  }

  /* ---------- ゲスト ---------- */
  function openGuest(inf) {
    me = inf; left = false; remember(); render(); status('部屋 ' + inf.code + ' につないでいます…');
    startWatchers();
    makeGuestPeer(inf);
  }
  function makeGuestPeer(inf) {
    var p = peer = new Peer(OPTS);
    watchPeer(p);
    p.on('open', function () { if (p === peer) { sigTries = 0; guestDial(true); } });
    p.on('error', function (e) {
      if (p !== peer || left || moving) return;
      if (e.type === 'peer-unavailable') {
        dialing = false;
        if (guestOk) guestGone();
        if (++tries < 40) { status(guestOk ? 'ホストを待っています…（部屋 ' + inf.code + '）' : 'ホストを待っています…'); setTimeout(function () { guestDial(false); }, 1500); }
        else { status('部屋が見つかりません。ホストが部屋を開いているか確かめてね'); showRetry(); }
      } else if (e.type === 'network' || e.type === 'server-error' || e.type === 'socket-error' || e.type === 'socket-closed') {
        if (++sigTries <= 20) {
          status(errText(e.type) + '（' + sigTries + '）');
          try { p.destroy(); } catch (x) {} peer = null;
          setTimeout(function () { if (!left && !moving) makeGuestPeer(inf); }, Math.min(1500 * sigTries, 6000));
        } else status(errText(e.type));
      } else status(errText(e.type));
    });
  }
  function sendHello(c) { try { c.send({ t: 'hello', name: me.name, cid: cid }); } catch (e) {} }
  function guestDial(force) {
    if (!me || me.host || left || moving) return;
    if (!peer || peer.destroyed) { makeGuestPeer(me); return; }
    if (peer.disconnected) { ensureSignaling(); setTimeout(function () { guestDial(force); }, 1200); return; }
    if (!peer.open) return;
    if (hostConn && hostConn.open) return;
    if (dialing && !force && now() - dialAt < DIAL_TIMEOUT) return;
    if (dialing && now() - dialAt < 2500) return;
    dialing = true; dialAt = now();
    var old = hostConn; hostConn = null;
    if (old) { try { old.close(); } catch (e) {} }
    var c = peer.connect(PREFIX + me.code, { reliable: true });
    if (!c) { dialing = false; return; }
    hostConn = c;
    c.on('open', function () {
      if (c !== hostConn) return;
      dialing = false; tries = 0; guestFails = 0; guestOk = true; guestGoneSince = 0;
      lastHostMsg = now(); openedAt = now(); helloOk = false;
      status('');
      sendHello(c);
    });
    c.on('data', function (m) {
      if (!m || c !== hostConn) return;
      lastHostMsg = now();
      if (m.t === 'members') { members = m.list; helloOk = true; render(); }
      else if (m.t === 'fuu-ping') { try { c.send({ t: 'fuu-pong', ts: m.ts }); } catch (e) {} }
      else if (m.t === 'fuu-pong') { lastPong = now(); }
      else if (m.t === 'fuu-goto' && /^[a-z0-9-]+$/.test(m.game)) { moving = { game: m.game }; setTimeout(function () { P.go(m.game, me); }, P.guestDelay); }
    });
    c.on('close', function () {
      if (c !== hostConn || left || moving) return;
      hostConn = null; dialing = false;
      status('ホストとの接続が切れました。再接続中…');
      setTimeout(function () { guestDial(true); }, 1500);
    });
    c.on('error', function () {});
    // 一定時間たっても開かなければ、つながっていないとみなして作り直す
    setTimeout(function () {
      if (c !== hostConn || c.open || left || moving) return;
      dialing = false;
      if (++guestFails >= 2) status('つながりにくいようです。電波やWi-Fiを変えるとつながることがあります');
      guestDial(true);
    }, DIAL_TIMEOUT);
  }
  function guestRedial(force) { guestDial(force); }
  function guestGone() {
    if (!guestGoneSince) guestGoneSince = now();
  }
  function showRetry() {
    if ($('prRetry')) return;
    var b = document.createElement('button');
    b.id = 'prRetry'; b.className = 'sub'; b.textContent = 'もう一度つなぐ';
    b.style.marginLeft = '6px';
    b.onclick = function () { tries = 0; b.remove(); status('部屋 ' + me.code + ' につないでいます…'); guestDial(true); };
    $('prStatus').parentNode.insertBefore(b, $('prStatus').nextSibling);
  }

  function leave() { left = true; P.leave(); try { if (peer) peer.destroy(); } catch (e) {} location.href = location.pathname; }
  $('prName').value = (P.info && P.info.name) || localStorage.getItem('fuu-name') || '';
  $('prMake').onclick = function () { var n = nameOf(); if (n) openHost({ code: gen(), name: n, host: true }); };
  $('prJoin').onclick = function () { var n = nameOf(); if (!n) return; var c = P.norm($('prCodeIn').value); if (c.length !== 4) return alert('4文字の部屋コードを入れてね'); openGuest({ code: c, name: n, host: false }); };
  $('prLeave').onclick = leave;
  $('prShare').onclick = function () {
    var u = location.origin + location.pathname + '?join=' + me.code;
    if (navigator.share) navigator.share({ title: 'ふーさんのゲームひろば', text: 'みんなの部屋 ' + me.code + ' に来てね', url: u }).catch(function () {});
    else (navigator.clipboard ? navigator.clipboard.writeText(u) : Promise.reject()).then(function () { alert('コピーしました'); }, function () { prompt('このリンクを送ってね', u); });
  };
  if (Q.get('join')) { $('prCodeIn').value = P.norm(Q.get('join')); $('prBox').scrollIntoView(); }
  // ゲームのカードを押したとき：部屋にいるなら全員で移動
  $('grid').addEventListener('click', function (e) {
    var a = e.target.closest('a[data-game]'); if (!a || !me) return;
    e.preventDefault();
    var g = a.dataset.game;
    if (!me.host) return alert('ゲームはホストが選びます');
    if (P.ready.indexOf(g) < 0) return alert('このゲームはまだ「みんなの部屋」に対応していません（準備中）');
    P.next(g);
  }, true);
  P.init({ game: P.hub, isHost: function () { return false; }, broadcast: function () {} });
  // ひろばでは右下ボタンは不要（部屋パネルがある）
  var b = document.getElementById('fuuPartyBtn'); if (b) b.remove();
  P.init = function () {};
  var origNext = P.next;
  // 全員に移動を伝える。届かなかった人のために、移動するまで何度か送り直す
  P.next = function (g) {
    if (!me || !me.host || moving) return;
    moving = { game: g };
    var sendAll = function () { conns.forEach(function (c) { try { if (c.open) c.send({ t: 'fuu-goto', game: g }); } catch (e) {} }); };
    sendAll();
    var n = 0, iv = setInterval(function () { if (++n >= 4) clearInterval(iv); sendAll(); }, 500);
    // ゲストは受け取ってから guestDelay 後に移動するので、ホストはそれより少し後に移動する
    var wait = Math.max(900, (P.guestDelay || 1500) + 300);
    moveTimer = setTimeout(function () { clearInterval(iv); P.go(g, me); }, wait);
  };
  P.status = function () { return me && me.host ? { host: 1, n: liveConns().length } : { host: 0, joined: !!(hostConn && hostConn.open) }; };
  if (P.info) (P.info.host ? openHost : openGuest)(P.info);
})();
