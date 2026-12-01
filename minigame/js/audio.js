/* =========================================================================
 * ClawAudio · 东北地摊音效引擎（纯 WebAudio 合成，零文件零版权）
 *
 * 职责边界：只负责「声音」，不碰玩法、不碰画。
 * 双端复用：微信小游戏传 wx.createWebAudioContext()，浏览器传 AudioContext。
 * 对外五个能力：
 *   startBgm() / stopBgm() / setDucking(on) / drum(variant) / tick()
 *
 * 设计约束：
 *   1. 不创建 AudioBuffer（小游戏端部分机型 getChannelData 不稳），
 *      所有鼓/镲用振荡器 + 频率下扫 + 极短包络合成。
 *   2. BGM 用 lookahead 调度，由外部 rAF 每帧 tick() 驱动；
 *      切后台回来会落后，做追赶保护，不会一口气补几十个音符。
 *   3. 任何 WebAudio 异常都吞掉，音频不可用绝不影响玩法。
 * ========================================================================= */
(function () {
  'use strict';
  var R = (typeof globalThis !== 'undefined') ? globalThis
    : (typeof window !== 'undefined' ? window
      : (typeof GameGlobal !== 'undefined' ? GameGlobal : this));

  var BPM = 132;
  var STEP = 60 / BPM / 2;          // 一个八分音符
  var LOOKAHEAD = 0.25;             // 提前调度窗口（秒）
  var STEPS = 16;                   // 两小节循环

  // C 大调五声音阶：宫商角徵羽，明亮不 needle 的秧歌调
  // 0=休止；数字为 MIDI 音高
  var MELODY = [
    76, 74, 72, 74, 76, 76, 74, 0,
    72, 69, 72, 74, 72, 69, 67, 0
  ];
  var BASS = [
    48, 0, 55, 0, 48, 0, 55, 0,
    48, 0, 55, 0, 50, 0, 55, 0
  ];
  // 鼓点：d=低鼓(咚) c=镲(锵) 0=空
  var PERC = [
    'd', 'c', 'd', 'c', 'd', 'c', 'd', 'c',
    'd', 'c', 'd', 'c', 'd', 'c', 'd', 'c'
  ];

  function midi(n) { return 440 * Math.pow(2, (n - 69) / 12); }

  function create(ctx) {
    if (!ctx) return null;
    var master = null, musicBus = null, sfxBus = null;
    var playing = false, nextTime = 0, step = 0;
    var duckT = 0;                  // ducking 结束的 currentTime
    var ok = true;

    function init() {
      try {
        master = ctx.createGain(); master.gain.value = 0.9;
        if (master.connect) master.connect(ctx.destination);
        musicBus = ctx.createGain(); musicBus.gain.value = 0.16;
        if (musicBus.connect) musicBus.connect(master);
        sfxBus = ctx.createGain(); sfxBus.gain.value = 0.5;
        if (sfxBus.connect) sfxBus.connect(master);
        return true;
      } catch (e) { ok = false; return false; }
    }
    init();

    /* ---------- 基础发声单元 ---------- */
    function tone(freq, at, dur, opt) {
      opt = opt || {};
      if (!ok) return;
      try {
        var o = ctx.createOscillator(), g = ctx.createGain();
        o.type = opt.type || 'triangle';
        o.frequency.setValueAtTime(Math.max(20, freq), at);
        if (opt.to) o.frequency.exponentialRampToValueAtTime(Math.max(20, opt.to), at + dur * (opt.sweep || 1));
        var peak = opt.gain == null ? 0.2 : opt.gain;
        g.gain.setValueAtTime(0.0001, at);
        g.gain.linearRampToValueAtTime(peak, at + Math.min(0.012, dur * 0.2));
        g.gain.exponentialRampToValueAtTime(0.0001, at + dur);
        var node = o;
        if (opt.filter && ctx.createBiquadFilter) {
          var f = ctx.createBiquadFilter();
          f.type = 'lowpass'; f.frequency.value = opt.filter;
          node.connect(f); node = f;
        }
        node.connect(g); g.connect(opt.bus || musicBus);
        o.start(at); o.stop(at + dur + 0.02);
      } catch (e) { /* 静默 */ }
    }

    // 咚：低频正弦快速下扫 + 短包络
    function drumLow(at, gain) {
      tone(150, at, 0.20, { to: 48, sweep: 0.7, type: 'sine', gain: gain == null ? 0.55 : gain, bus: sfxBus });
    }
    // 锵：高频方波 + 极短包络 + 带通感（用 lowpass 7000 近似金属镲）
    function cymbal(at, gain) {
      tone(2400, at, 0.09, { to: 900, type: 'square', filter: 7000,
        gain: gain == null ? 0.10 : gain, bus: sfxBus });
    }
    // 锣：中频方波下扫 + 稍长包络，用于「登登锵」的收尾
    function gong(at, gain) {
      tone(620, at, 0.42, { to: 170, type: 'square', filter: 3200,
        gain: gain == null ? 0.16 : gain, bus: sfxBus });
    }

    /* ---------- 锣鼓点：夹住 / 滑落 / 出货，每种带随机变体 ---------- */
    function drum(variant) {
      if (!ok) return;
      try {
        if (ctx.state === 'suspended' && ctx.resume) ctx.resume();
      } catch (e) {}
      var t = ctx.currentTime + 0.005;
      var v = String(variant || 'clamp');
      if (v === 'slip') {
        // 泄气：两下短鼓 + 一个滑音，像「啪叽」
        drumLow(t, 0.35);
        drumLow(t + 0.10, 0.28);
        tone(420, t + 0.18, 0.18, { to: 120, type: 'triangle', gain: 0.12, bus: sfxBus });
      } else if (v === 'win') {
        // 出货：登登锵 + 一记亮堂的锣
        drumLow(t, 0.55); drumLow(t + 0.11, 0.45);
        gong(t + 0.22, 0.18);
        tone(midi(79), t + 0.30, 0.26, { type: 'square', filter: 4000, gain: 0.09, bus: sfxBus });
      } else {
        // 夹住：招牌「登登锵」，三种随机变体，连点也不重样
        var r = Math.random();
        if (r < 0.34) {
          drumLow(t, 0.5); drumLow(t + 0.10, 0.42); gong(t + 0.20, 0.16);
        } else if (r < 0.67) {
          cymbal(t, 0.12); drumLow(t + 0.07, 0.55); gong(t + 0.19, 0.15);
        } else {
          drumLow(t, 0.45); cymbal(t + 0.08, 0.13); drumLow(t + 0.15, 0.5); gong(t + 0.25, 0.14);
        }
      }
    }

    /* ---------- BGM 调度 ---------- */
    function noteAt(i, at) {
      var m = MELODY[i];
      if (m) {
        // 唢呐近似：方波 + lowpass + 轻微音量起伏，五声音阶跳跃
        tone(midi(m), at, STEP * 0.86, {
          type: 'square', filter: 2600, gain: 0.075, bus: musicBus
        });
      }
      var b = BASS[i];
      if (b) tone(midi(b), at, STEP * 0.72, { type: 'triangle', gain: 0.13, bus: musicBus });
      var p = PERC[i];
      if (p === 'd') tone(140, at, 0.09, { to: 60, type: 'sine', gain: 0.18, bus: musicBus });
      if (p === 'c') cymbalMusic(at);
    }
    function cymbalMusic(at) {
      tone(2600, at, 0.04, { to: 1200, type: 'square', filter: 6000, gain: 0.028, bus: musicBus });
    }

    function tick() {
      if (!playing || !ok) return;
      try {
        var now = ctx.currentTime;
        // 切后台很久回来：直接把时间轴拉回，不补音符
        if (nextTime < now - 0.5) { nextTime = now + 0.03; }
        while (nextTime < now + LOOKAHEAD) {
          noteAt(step, nextTime);
          nextTime += STEP;
          step = (step + 1) % STEPS;
        }
        // 语音播放时把音乐压下去，说完自动回来
        if (duckT && musicBus) {
          musicBus.gain.setTargetAtTime(now < duckT ? 0.045 : 0.16, now, 0.08);
          if (now >= duckT) duckT = 0;
        }
      } catch (e) { /* 静默 */ }
    }

    function startBgm() {
      if (!ok || playing) return;
      try {
        if (ctx.state === 'suspended' && ctx.resume) ctx.resume();
        playing = true; step = 0; nextTime = ctx.currentTime + 0.06;
        if (musicBus) musicBus.gain.setValueAtTime(0.16, ctx.currentTime);
      } catch (e) { playing = false; }
    }
    function stopBgm() {
      if (!playing) return;
      playing = false; duckT = 0;
      try { if (musicBus) musicBus.gain.setTargetAtTime(0.0001, ctx.currentTime, 0.05); } catch (e) {}
    }
    // 语音/短喊播放时调用：压低 BGM 0.8 秒
    function setDucking() {
      if (!ok || !playing) return;
      try { duckT = ctx.currentTime + 0.8; } catch (e) {}
    }
    function destroy() {
      stopBgm();
      try { if (master) master.disconnect(); } catch (e) {}
      ok = false;
    }

    return {
      startBgm: startBgm, stopBgm: stopBgm, setDucking: setDucking,
      drum: drum, tick: tick, destroy: destroy,
      get playing() { return playing; }
    };
  }

  R.ClawAudio = { create: create, BPM: BPM };
})();
