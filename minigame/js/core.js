/* =========================================================================
 * 地摊抓娃娃 · 竖屏极简版 核心层（唯一真源）
 * -------------------------------------------------------------------------
 * 纯逻辑 + 纯 Canvas 2D 绘制，不引用 document / window / wx / localStorage。
 * 浏览器预览版与微信小游戏版共用本文件，两端只负责：画布、触摸、音频、存档。
 *
 * 设计原则（相对 v0.1–v0.9 的「后端化」反向收敛）：
 *   1. 一个动作：点娃娃 = 移爪 + 下爪，没有甩爪 / 节拍 / 连点 / 校准 / 阶梯
 *   2. 参数全是常量，界面上不暴露任何调参面板
 *   3. 玩家只看得到：币、保底进度、图鉴、老板说啥
 *   4. 广告换币：开局领 20 → 用完看激励视频再领 10–30；看完才发币，
 *      中途关闭不发；并保留「免费领 10–30 币」通道，广告不是唯一续玩方式。
 *      core 只负责弹层/发币/存档，广告组件由壳层注入（opts.ads）。
 *   5. v2.6 典藏全息卡：每次出货现场判档（五档稀有度），给玩家一张可下载/分享
 *      的暖色全息典藏卡；出货后先翻牌揭示，再进图鉴。卡面绘制与判档真源在
 *      core（纯 Canvas 2D），稀有度/文案配置在 js/cards.js。
 *      下载与分享由壳层注入 opts.exportCard(card, kind) 实现，core 只出卡面数据。
 * ========================================================================= */
(function (root) {
  'use strict';

  /* 卡片配置层：优先取注入的 ClawCards（三端都 require 了 cards.js），
   * 找不到时用内联兜底，保证 core.js 单独被旧脚本引用也不崩。 */
  var CARDS = (root.ClawCards && root.ClawCards.RARITY) ? root.ClawCards : null;

  var W = 390, H = 720;
  var OUT_X = 318, TOP_Y = 214, PILE_BOTTOM = 512;
  var CLAW_HOME = 195;
  /* 柜体坐标提到文件头：draw() 与预渲染渐变共用同一份真源，
   * 避免每帧新建 createLinearGradient（小游戏基础库上这是主要 GC 来源）。 */
  var CAB = { FX0: 24, FX1: W - 24, FY0: 202, FY1: 536,
              BX0: 64, BX1: W - 64, BY0: 224, BY1: 424 };

  /* ---------- 唯一的平衡配置：只有 8 个字段，改数值就改这里 ---------- */
  var BALANCE = {
    version: '2.7-card-ux',
    cost: 2,            // 每把消耗圈币
    welcomeCoins: 20,   // 开局领 20 币
    adCoinsMin: 10,     // 看完激励视频随机领币下限（含）
    adCoinsMax: 30,     // 看完激励视频随机领币上限（含）
    freeCoinsMin: 10,   // 免费领币下限（含），与广告同区间
    freeCoinsMax: 30,   // 免费领币上限（含），与广告同区间
    strongRate: 0.18,   // 强爪基础概率（明示在规则页）
    pity: 8,            // 连续未出货满 N 把，下把必出（明示）
    hitRadius: 34,      // 点到娃娃多少像素内算对准
    slipStart: 0.60,    // 弱爪最早滑落高度
    slipEnd: 0.95       // 弱爪最晚滑落高度
  };

  /* ---------- 演出节拍（秒）：一点击到可再点，总共约 2.3s ----------
   * 竖屏极简版要「点了就动」，整体按 0.62 倍压缩；弱爪滑落判定用的是
   * 相对 lift 进度的比例（slipStart/slipEnd），缩短时长不影响概率。
   * v2.2：六段数值一个不动，只把每段的插值由线性换成 EASE 曲线。 */
  var TIMING = {
    drop: 0.38, grip: 0.16, lift: 0.62,
    carry: 0.55, release: 0.32, back: 0.25,
    respawn: 220
  };

  /* ---------- 缓动表（v2.2）：把参考站的三次曲线转译成纯函数 ----------
   * out    = 1-(1-p)^3                 快出慢收 → grip / lift / back
   * inOut  = p<.5 ? 4p³ : 1-(-2p+2)³/2 两端慢中间快 → drop / carry
   * in     = p³                        慢起快收 → 只给游戏世界的自由落体
   *                                    （release 落洞 / falling 滑落）用，
   *                                    UI 层禁用；理由是重力本就该加速。
   * outBack= 1+c3(p-1)³+c1(p-1)²       c1=1.5，落位轻微过冲 → 补位小跳
   * 全部先 clamp 到 [0,1]，dt 抖动时不会外插出 NaN 或越位。 */
  var EASE = {
    out: function (p) { p = clamp(p, 0, 1); return 1 - Math.pow(1 - p, 3); },
    in: function (p) { p = clamp(p, 0, 1); return p * p * p; },
    inOut: function (p) {
      p = clamp(p, 0, 1);
      return p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2;
    },
    outBack: function (p) {
      p = clamp(p, 0, 1);
      var c1 = 1.5, c3 = c1 + 1, q = p - 1;
      return 1 + c3 * q * q * q + c1 * q * q;
    }
  };

  /* ---------- 动效幅度表（v2.2）：所有「质感」数值集中在这里 ----------
   * 以 390×720 逻辑像素为基准；reducedMotion 开启时 secondary=0，
   * 只关次级运动（呼吸/摆动/挤压/回弹/强调线/小跳），
   * 核心位移、六段缓动、人爪硬同步、双阴影与点击反馈全部保留。 */
  var MOTION = {
    clawScale: 0.12,        // 爪头随下降放大 1.00→1.12（clawK 的 2D 转译）
    ropeBase: 2.6,          // 缆绳基础线宽
    ropeGain: 1.8,          // 缆绳随 clawK 变粗的增量
    prepMs: 100,            // 点击后预备位移窗口（≤160ms 反馈）
    prepShift: 0.05,        // 预备期横向位移占全程比例
    prepDrop: 3,            // 预备期下沉像素
    rotDecay: 0.88,         // 挂接姿态收敛：每帧 rot *= 0.88
    rotSeed: 0.14,          // 夹住瞬间的初始倾斜（rad）
    squash: 1.08,           // 起吊挤压 scaleY，逐帧收敛到 1.00
    squashDecay: 0.88,      // 挤压收敛系数
    swingAmp: 0.03,         // 次级摆动幅度（rad）：sin(t*1.5+0.6)
    swingFreq: 1.5,
    swingPhase: 0.6,
    swingMaxShift: 3,       // 摆动末端位移上限（px）
    heldZoom: 1.06,         // 被吊娃娃适度放大
    contactAlpha: 0.34,     // 接触阴影基础不透明度
    contactSpread: 0.12,    // 阴影随离地放大系数
    liftRef: 220,           // 阴影淡出的离地参考高度（px）
    silhouette: 3,          // 后壁剪影层数（模拟模糊）
    silhouetteAlpha: 0.06,  // 每层剪影基础透明度
    fallRestitution: 0.28,  // 触地回弹系数
    fallMaxBounce: 2,       // 最多回弹次数
    fallXFollow: 0.3,       // 每帧向坑位收敛比例（60fps 基准）
    hopMs: 450,             // 补位小跳时长
    hopLift: 9,             // 补位小跳最高像素
    breathAmp: 0.012,       // idle 呼吸缩放幅度
    breathFreq: 1.4,
    flashMs: 120            // 抓中强调线淡出时长
  };

  /* ---------- 8 款原创 meme 娃娃（网梗二创，无知名 IP）
   * face: 眼神表情；prop: 随身小道具；meme: 抓到时飘出的梗标签 */
  var PLUSH = [
    { id: 'tang',  name: '躺平猫', meme: '本喵只想躺着',   body: '#9CA6AF', dark: '#737D87', belly: '#E8EDF0', ear: 'round', blush: '#C2CAD2', face: 'droopy', prop: 'none' },
    { id: 'gan',   name: '干饭狗', meme: '干饭才是头等大事', body: '#E9C58F', dark: '#B98544', belly: '#FFF3DC', ear: 'flop',  blush: '#E8A06A', face: 'happy',  prop: 'bowl' },
    { id: 'ning',  name: '柠檬猫', meme: '我酸了酸了',     body: '#D6DE83', dark: '#9CB03C', belly: '#F4F8D0', ear: 'round', blush: '#E4E98F', face: 'sour',   prop: 'lemon' },
    { id: 'zao',   name: '暴躁狗', meme: '再碰我试试？',   body: '#BCA48E', dark: '#84685A', belly: '#E5D7C5', ear: 'sharp', blush: '#D9A08A', face: 'angry',  prop: 'none' },
    { id: 'lan',   name: '摆烂蛙', meme: '努力是不可能努力的', body: '#8FBF6A', dark: '#5E8B3C', belly: '#D9EDB8', ear: 'none', blush: '#A8CC8C', face: 'dead',   prop: 'none' },
    { id: 'juan',  name: '卷王鼠', meme: '你卷不过我的',   body: '#E3C7B4', dark: '#B3866C', belly: '#F7EBDD', ear: 'round', blush: '#E2B29B', face: 'smug',   prop: 'curl' },
    { id: 'emo',   name: 'emo企鹅', meme: '网抑云时间到',  body: '#5E6C7A', dark: '#39424C', belly: '#EAEFF4', ear: 'none', blush: '#8A97A4', face: 'droopy', prop: 'none', beak: true },
    { id: 'bao',   name: '暴富猫', meme: '今日宜暴富',     body: '#F5C542', dark: '#C79718', belly: '#FFE9A0', ear: 'round', blush: '#EFC25C', face: 'happy',  prop: 'coin' }
  ];

  /* ---------- 卡片配置兜底：cards.js 未加载时也能出货，绝不黑屏 ----------
   * 正常三端都会 require cards.js 注入真源；这里只是一份等价备份。 */
  var CARD_FALLBACK = {
    RARITY: [
      { key: 'common', label: '普通', mark: '◆', rank: 1, pct: 58, a: '#E8C9A0', b: '#C9A87A', gem: '#8A8172', glow: 'rgba(138,129,114,.35)' },
      { key: 'rare',   label: '稀有', mark: '◆◆', rank: 2, pct: 26, a: '#7C6BFF', b: '#A99BFF', gem: '#6C5CE7', glow: 'rgba(124,107,255,.45)' },
      { key: 'holo',   label: '全息', mark: '◆◆◆', rank: 3, pct: 11, a: '#3AD8FF', b: '#7FE9FF', gem: '#1FA8C9', glow: 'rgba(58,216,255,.5)' },
      { key: 'ultra',  label: '超稀', mark: '★★★', rank: 4, pct: 4, a: '#FFBE2E', b: '#FFE08A', gem: '#D18B00', glow: 'rgba(255,190,46,.55)' },
      { key: 'secret', label: '隐藏', mark: '✦✦✦', rank: 5, pct: 1, a: '#FF5CD6', b: '#FFA6EA', gem: '#D62BA8', glow: 'rgba(255,92,214,.6)' }
    ],
    FOILS: [
      { key: 'prism', label: '棱镜', angle: 112 },
      { key: 'aurora', label: '极光', angle: 135 },
      { key: 'sunset', label: '落日', angle: 75 }
    ],
    CARD_INFO: {
      tang: { no: '001', title: '躺平猫', tag: '摆烂系', trait: '本喵只想躺着，别喊我起来' },
      gan:  { no: '002', title: '干饭狗', tag: '吃货系', trait: '干饭才是头等大事' },
      ning: { no: '003', title: '柠檬猫', tag: '酸系',   trait: '我酸了酸了，柠檬精本精' },
      zao:  { no: '004', title: '暴躁狗', tag: '暴躁系', trait: '再碰我试试？脾气不太好' },
      lan:  { no: '005', title: '摆烂蛙', tag: '佛系',   trait: '努力是不可能努力的' },
      juan: { no: '006', title: '卷王鼠', tag: '内卷系', trait: '你卷不过我的，别挣扎了' },
      emo:  { no: '007', title: 'emo企鹅', tag: '深夜系', trait: '网抑云时间到，先哭为敬' },
      bao:  { no: '008', title: '暴富猫', tag: '财运系', trait: '今日宜暴富，财神是我亲戚' }
    }
  };
  function cardCfg() { return CARDS || CARD_FALLBACK; }
  /* 判档：优先用 cards.js 的真源，未加载时用内联等价实现（累计 58/84/95/99/100） */
  function rollRarityOf(cfg, rnd) {
    if (cfg.rollRarity) return cfg.rollRarity(rnd);
    var x = rnd(); if (x < 0) x = 0; else if (x >= 1) x = 0.999999;
    var acc = 0;
    for (var i = 0; i < cfg.RARITY.length; i++) {
      acc += cfg.RARITY[i].pct / 100;
      if (x < acc + 1e-9) return cfg.RARITY[i];
    }
    return cfg.RARITY[cfg.RARITY.length - 1];
  }
  function rollFoilOf(cfg, rnd) {
    if (cfg.rollFoil) return cfg.rollFoil(rnd);
    return rnd() < 0.22 ? cfg.FOILS[Math.floor(rnd() * cfg.FOILS.length) % cfg.FOILS.length] : null;
  }

  /* ---------- 台词：与 tools/gen_voice.py 一一对应 ----------
   * 运行时优先读 globalThis.ClawLines.lines（语音包生成脚本产出的真源）；
   * 找不到时用下面这份纯字幕兜底，保证单独打开也不黑屏。 */
  var FALLBACK = [
    { id: 'v01', key: 'greet',       mood: '招呼', text: '来啦老弟！两币一把，抓着算你本事！' },
    { id: 'v02', key: 'idle',        mood: '招揽', text: '随便瞅，随便挑，别光看不伸手啊！' },
    { id: 'v03', key: 'grab',        mood: '招呼', text: '诶，就它了？行，姐给你下爪！' },
    { id: 'v04', key: 'miss',        mood: '嘲讽', text: '哎呀妈呀，这都能抓空？你瞅哪儿呢！' },
    { id: 'v05', key: 'missStreak',  mood: '调侃', text: '三把了吧？要不先歇会儿，喝口水再整！' },
    { id: 'v06', key: 'slipEarly',   mood: '暗爽', text: '哎哟我天，爪子松得跟没吃饭似的～' },
    { id: 'v07', key: 'slipMid',     mood: '暗爽', text: '哎呀妈呀！就差一丢丢，急人不！' },
    { id: 'v08', key: 'slipLate',    mood: '暗爽', text: '到顶了都！我这心都提到嗓子眼儿了！' },
    { id: 'v09', key: 'win',         mood: '懊恼', text: '行吧行吧，拿走拿走，别搁这儿显摆了！' },
    { id: 'v10', key: 'winFirst',    mood: '懊恼', text: '头一把就中了？你是不是练过啊！' },
    { id: 'v11', key: 'winStreak',   mood: '心疼', text: '我滴妈呀，又来？我这摊子快让你搬空了！' },
    { id: 'v12', key: 'winPity',     mood: '认栽', text: '得得得，算你赢，下回可不带你这样的了！' },
    { id: 'v13', key: 'pityNear',    mood: '心虚', text: '哎哎哎，快到底儿了啊，可别赖我！' },
    { id: 'v14', key: 'nocoins',     mood: '招揽', text: '没币啦？姐给你添点儿，接着整！' },
    { id: 'v15', key: 'collection',  mood: '心疼', text: '好家伙，都收集这么些了，你是来进货的吧！' },
    { id: 'v16', key: 'clear',       mood: '认栽', text: '完犊子，全让你抱走了，明儿我改卖烤冷面得了！' },
    { id: 'v17', key: 'welcome',     mood: '招呼', text: '头回来吧？姐先给你二十个币，可劲儿造！' },
    { id: 'v18', key: 'adReward',    mood: '招揽', text: '看完啦？行，这些币拿去，悠着点儿花啊！' },
    { id: 'v19', key: 'adSkip',      mood: '嘲讽', text: '这广告没瞅完就关了，可不能给你币啊！' },
    { id: 'v20', key: 'adFail',      mood: '招揽', text: '广告没加载出来，姐先给你俩币垫着！' }
  ];

  var RULES = [
    '玩法：点机柜里任意一只娃娃，爪子就过去下爪。',
    '一次消耗 2 枚圈币，点空了算夹空，不扣保底。',
    '强爪（能出货）概率 18%，连续 8 把没出货，',
    '下一把必出，进度条实时可见。',
    '点得越准，弱爪滑落得越晚，越接近洞口。',
    '开局领 20 币；看完广告随机领 10–30 币，看完才发。',
    '广告须完整看完才发币，中途关闭不发。',
    '不想看也能免费领 10–30 币，不看广告照样能玩。',
    '圈币与奖品均为虚拟道具，不充值、不兑换实物，',
    '不涉真实货币交易；梗娃造型均为原创手绘，',
    '仅玩梗、不涉任何知名 IP 形象。',
    '点任意处关闭本页。'
  ];

  function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }
  function lerp(a, b, t) { return a + (b - a) * clamp(t, 0, 1); }

  function roundRect(ctx, x, y, w, h, r) {
    r = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + w - r, y); ctx.quadraticCurveTo(x + w, y, x + w, y + r);
    ctx.lineTo(x + w, y + h - r); ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    ctx.lineTo(x + r, y + h); ctx.quadraticCurveTo(x, y + h, x, y + h - r);
    ctx.lineTo(x, y + r); ctx.quadraticCurveTo(x, y, x + r, y);
    ctx.closePath();
  }

  function wrap(ctx, text, x, y, maxW, lh, maxLines) {
    var line = '', lines = [];
    for (var i = 0; i < text.length; i++) {
      var test = line + text[i];
      if (ctx.measureText(test).width > maxW && line) { lines.push(line); line = text[i]; }
      else line = test;
    }
    if (line) lines.push(line);
    if (maxLines) lines = lines.slice(0, maxLines);
    for (var j = 0; j < lines.length; j++) ctx.fillText(lines[j], x, y + j * lh);
    return lines.length;
  }

  function createGame(opts) {
    opts = opts || {};
    var R = opts.random || Math.random;
    // 统一的随机领币函数：广告与免费通道共用同一套闭区间整数逻辑
    function randCoins(lo, hi) { return lo + Math.floor(R() * (hi - lo + 1)); }
    var voice = opts.voice || function () {};
    // sfx 是「音效总闸」：关掉音效后，所有短喊/锣鼓/beep 一起静音。
    // 用包装函数统一拦截，避免在每个触发点各写一遍判断。
    var sfxRaw = opts.sfx || function () {};
    var sfx = function (name) { if (!G || G.sfxOn !== false) sfxRaw(name); };
    // 东北话短喊：与长台词分属两个通道。短喊归「音效」开关管，长台词归「老板说话」。
    var shoutRaw = opts.shout || function () {};
    var shout = function (group) { if (!G || G.sfxOn !== false) shoutRaw(group); };
    // 新一把开始时清空上一把没说完的语音，杜绝「翻旧账」（壳层注入）
    var resetVoiceRaw = opts.resetVoice || function () {};
    var resetVoice = function () { resetVoiceRaw(); };
    var store = opts.storage || { get: function () { return null; }, set: function () {} };
    var ads = opts.ads || null;   // 壳层注入：{ available, show(done) }
    // v2.6 典藏卡导出：壳层注入 exportCard(card, kind)。
    // kind='reveal' 通知翻牌；'download' 下载 PNG；'share' 转发分享。core 不碰平台 API。
    var exportCardRaw = opts.exportCard || function () {};

    // 减弱动效：壳层从 storage（小游戏）或 matchMedia（浏览器）读好后注入；
    // core 只读布尔值，不碰 window / matchMedia，保持双入口共用。
    var reduceMotion = !!opts.reduceMotion;
    function amp() { return reduceMotion ? 0 : 1; }

    var LINE_MAP = {};
    var src = (root.ClawLines && root.ClawLines.lines) || FALLBACK;
    for (var i = 0; i < src.length; i++) LINE_MAP[src[i].key] = src[i];

    var G = {
      W: W, H: H, BALANCE: BALANCE, PLUSH: PLUSH, RULES: RULES,
      state: 'idle', t: 0, dt: 0, time: 0,
      coins: 0, pity: 0, plays: 0, wins: 0,
      misses: 0, slips: 0, pityHits: 0, streak: 0, combo: 0,
      got: {}, voiceOn: true, showRules: false,
      sfxOn: true, bgmOn: true,
      reduceMotion: reduceMotion,
      // 广告换币
      welcomed: false, panel: null, adBusy: false, adToken: 0,
      adResult: '', adCount: 0, freeCount: 0, lastAdCoins: 0, lastFreeCoins: 0,
      dolls: [], fx: [], bubble: null, face: 'happy', bubbleT: 0,
      claw: { x: CLAW_HOME, y: TOP_Y, fromX: CLAW_HOME, toX: CLAW_HOME, open: 1, targetY: TOP_Y, k: 1 },
      mode: 'weak', miss: false, slipAt: 0.8, target: null, held: null,
      holdRot: 0, squash: 1, flash: 0,
      lastKey: '', lastWinFirst: false, roundWins: 0,
      banner: '', bannerT: 0,
      // v2.6 典藏卡：collection[plushId] = 该款最好一张卡；cards 是全部获得记录
      collection: {}, cards: [], cardSeq: 0,
      revealT: 0, revealCard: null,   // 翻牌演出（复用 panel='reveal'）
      binderSel: -1, binderPage: 0    // 图鉴选中格 / 翻页
    };

    /* ---------------- 存档 ---------------- */
    function save() {
      store.set({
        coins: G.coins, pity: G.pity, got: G.got, plays: G.plays, wins: G.wins,
        welcomed: G.welcomed, adCount: G.adCount, freeCount: G.freeCount,
        reduceMotion: reduceMotion,
        sfxOn: G.sfxOn, bgmOn: G.bgmOn,
        // v2.6 典藏卡：只存必要字段，控制存档体积
        collection: G.collection, cards: G.cards, cardSeq: G.cardSeq
      });
    }
    function load() {
      var s = store.get();
      if (!s) return;
      G.coins = typeof s.coins === 'number' ? s.coins : 0;
      G.pity = s.pity || 0; G.got = s.got || {};
      G.plays = s.plays || 0; G.wins = s.wins || 0;
      G.welcomed = !!s.welcomed;
      G.adCount = s.adCount || 0; G.freeCount = s.freeCount || 0;
      // v2.6 典藏卡：兼容老存档（无字段则空）
      G.collection = s.collection || {};
      G.cards = Array.isArray(s.cards) ? s.cards : [];
      G.cardSeq = s.cardSeq || G.cards.length || 0;
      // 三条声音开关各自独立，缺省（老存档）一律为开
      if (typeof s.sfxOn === 'boolean') G.sfxOn = s.sfxOn;
      if (typeof s.bgmOn === 'boolean') G.bgmOn = s.bgmOn;
      // 存档里的动效偏好：壳层未显式注入时才采纳，避免覆盖系统偏好
      if (!opts.reduceMotion && typeof s.reduceMotion === 'boolean') {
        reduceMotion = s.reduceMotion; G.reduceMotion = reduceMotion;
      }
    }

    /* ---------------- 预渲染渐变缓存 ----------------
     * 柜体有 7 处渐变，坐标全是常量。首次绘制时建一次，之后每帧复用：
     * 避免每帧 createLinearGradient 带来的 GC 抖动（ui-design-library 的
     * review-animations：渐变/贴图必须缓存，禁止帧内新建）。 */
    var grads = null;
    function getGrads(ctx) {
      if (grads) return grads;
      function L(x0, y0, x1, y1, stops) {
        var g = ctx.createLinearGradient(x0, y0, x1, y1);
        for (var i = 0; i < stops.length; i++) g.addColorStop(stops[i][0], stops[i][1]);
        return g;
      }
      grads = {
        shell: L(12, 0, W - 12, 0, [[0, '#E7DFC9'], [0.07, '#FFFFFF'], [0.93, '#FFFFFF'], [1, '#D5CCB4']]),
        marq: L(0, 172, 0, 202, [[0, '#D8462E'], [1, '#B23122']]),
        cav: L(0, CAB.BY0, 0, CAB.BY1, [[0, '#F8FBFD'], [0.6, '#DFE9EE'], [1, '#C1CFD8']]),
        ceil: L(0, CAB.FY0, 0, CAB.BY0, [[0, '#A9B8C3'], [1, '#DEE8ED']]),
        fl: L(0, CAB.BY1, 0, CAB.FY1, [[0, '#DDC39E'], [1, '#B18B5B']]),
        hole: L(0, 478, 0, 526, [[0, 'rgba(255,255,255,.16)'], [1, 'rgba(0,0,0,.5)']]),
        glass: L(0, CAB.FY0, 0, CAB.FY0 + 34, [[0, 'rgba(255,255,255,.16)'], [1, 'rgba(255,255,255,0)']]),
        wall: L(CAB.BX0, 0, CAB.BX1, 0, [[0, 'rgba(255,248,228,.20)'], [0.5, 'rgba(255,255,255,0)'], [1, 'rgba(40,60,80,.10)']])
      };
      return grads;
    }

    /* ---------------- 娃娃堆 ----------------
     * 三行深度：后排小、前排大，营造柜内纵深 */
    function slots() {
      return [
        { x: 92, y: 432, s: 0.84 }, { x: 168, y: 428, s: 0.84 }, { x: 244, y: 432, s: 0.84 },
        { x: 88, y: 480, s: 0.96 }, { x: 168, y: 478, s: 0.96 }, { x: 248, y: 480, s: 0.96 },
        { x: 126, y: 514, s: 1.08 }, { x: 208, y: 516, s: 1.08 }
      ];
    }
    function makePile() {
      G.dolls = [];
      var s = slots();
      for (var i = 0; i < s.length; i++) {
        G.dolls.push({
          type: PLUSH[i % PLUSH.length], x: s[i].x, y: s[i].y, s: s[i].s,
          homeX: s[i].x, homeY: s[i].y, state: 'pile',
          vx: 0, vy: 0, rot: (R() - 0.5) * 0.18, alpha: 1, bounce: 0
        });
      }
    }
    function respawn(old) {
      // 出货后按原坑位补一只全新梗娃，保持摊子不空（v2 修复：不再复用已有对象导致重复入列）
      var s = (old && old.homeX != null) ? { x: old.homeX, y: old.homeY, s: old.s || 1 } : slots()[Math.floor(R() * 8)];
      G.dolls.push({
        type: PLUSH[Math.floor(R() * PLUSH.length)],
        x: s.x, y: s.y, s: s.s, homeX: s.x, homeY: s.y, state: 'pile',
        vx: 0, vy: 0, rot: (R() - 0.5) * 0.18, alpha: 1, bounce: 0,
        hop: MOTION.hopMs / 1000 * amp()   // 补位小跳：450ms 淡出，reduced-motion 关
      });
    }
    function nearest(x, y) {
      var best = null, bd = 1e9;
      for (var i = 0; i < G.dolls.length; i++) {
        var d = G.dolls[i];
        if (d.state !== 'pile') continue;
        var dx = d.x - x, dy = (d.y - 12) - y;
        var dist = Math.sqrt(dx * dx + dy * dy * 0.55);
        if (dist < bd) { bd = dist; best = d; }
      }
      return { doll: best, dist: bd };
    }

    /* ---------------- 老板说话 ---------------- */
    function say(key, opt) {
      var line = LINE_MAP[key];
      if (!line) return;
      opt = opt || {};
      G.bubble = { text: line.text, mood: line.mood || '', key: key, t: 0, dur: opt.dur || 2.8 };
      G.face = faceOf(line.mood);
      G.bubbleT = 0;
      // 同一句连着触发时只换字幕、不重复播语音，避免复读机
      var again = (G.lastKey === key);
      G.lastKey = key;
      if (!again && G.voiceOn) voice(line.id, line.text, line.mood);
      if (!again) sfx(moodSfx(line.mood));
    }
    function moodSfx(m) {
      if (m === '懊恼' || m === '认栽' || m === '心疼') return 'sigh';
      if (m === '嘲讽' || m === '暗爽' || m === '调侃') return 'laugh';
      return 'blip';
    }
    function faceOf(m) {
      if (m === '懊恼' || m === '认栽') return 'pain';
      if (m === '心疼') return 'weep';
      if (m === '心虚') return 'sweat';
      if (m === '嘲讽' || m === '暗爽' || m === '调侃') return 'smug';
      return 'happy';
    }
    function pop(text, x, y, color, size) {
      G.fx.push({ text: text, x: x, y: y, color: color || '#C6322B', size: size || 20, life: 1.3, max: 1.3 });
    }

    /* ---------------- 广告换币 ----------------
     * 合规要点（微信小游戏流量主运营规范）：
     *   - 只在玩家主动点「看广告」时拉起，绝不自动播放；
     *   - 入口文案写明「看一段广告 / 看完随机领 10–30 币」；
     *   - 完整看完才发币，中途关闭不发；播完必发；
     *   - 广告不是唯一出口：面板可关闭，且常驻「免费领 10–30 币」通道；
     *   - 单屏只有一个广告入口，不诱导、不刷量。
     * 壳层 ads.show(done) 只需回调 {status:'ok',ended:true/false} 或 {status:'error'}。 */
    function openNoCoins() {
      if (G.panel === 'welcome' || G.adBusy) return;
      G.panel = 'nocoins';
      say('nocoins', { dur: 2.4 });
    }
    function claimWelcome() {
      if (G.panel !== 'welcome') return 'none';
      if (G.welcomed) { G.panel = null; return 'welcomeAgain'; }  // 防止重复领开局币
      G.coins += BALANCE.welcomeCoins;
      G.welcomed = true; G.panel = null;
      sfx('coin'); say('welcome', { dur: 3.0 }); save();
      return 'welcome';
    }
    function claimFree() {
      var reward = randCoins(BALANCE.freeCoinsMin, BALANCE.freeCoinsMax);
      G.coins += reward; G.freeCount++; G.lastFreeCoins = reward;
      G.panel = null; sfx('coin');
      pop('+' + reward + ' 币', W / 2, 300, '#B07A1B', 26);
      say('adFail', { dur: 1.8 }); save();
      return 'free';
    }
    function requestAd() {
      if (G.adBusy) return 'adBusy';
      // 未配置广告位 / 未开通流量主 / 测试号：直接走免费通道，绝不卡住玩家
      if (!ads || ads.available === false) {
        var reward = randCoins(BALANCE.freeCoinsMin, BALANCE.freeCoinsMax);
        G.panel = 'adResult';
        G.adResult = '广告位还没接上，先随机送你 ' + reward + ' 币垫着';
        G.coins += reward; G.freeCount++; G.lastFreeCoins = reward;
        sfx('coin'); pop('+' + reward + ' 币', W / 2, 300, '#B07A1B', 26);
        say('adFail'); save();
        return 'adFallback';
      }
      G.adBusy = true; G.adToken++;
      var tk = G.adToken;
      G.panel = null; G.adResult = '';
      try {
        ads.show(function (res) { settleAd(tk, res); });
      } catch (e) {
        settleAd(tk, { status: 'error' });
      }
      return 'adShow';
    }
    function settleAd(tk, res) {
      if (tk !== G.adToken || !G.adBusy) return false;  // 一次广告只结算一次
      G.adBusy = false;
      res = res || {};
      if (res.status === 'ok' && res.ended === true) {
        // 随机奖励：广告与免费通道共用 randCoins 同一套闭区间整数逻辑
        var reward = randCoins(BALANCE.adCoinsMin, BALANCE.adCoinsMax);
        G.coins += reward; G.adCount++; G.lastAdCoins = reward;
        G.panel = null; sfx('coin');
        pop('+' + reward + ' 币', W / 2, 300, '#B07A1B', 26);
        say('adReward', { dur: 2.8 });
      } else if (res.status === 'ok') {
        // 中途关闭：不发奖励，也不惩罚玩家，可随时重试
        G.panel = 'adResult'; G.adResult = '没看完，这份币可不能给～';
        say('adSkip', { dur: 2.4 });
      } else {
        // 无填充 / 加载失败 / 基础库不支持：随机送 10–30 币降级，保证游戏能继续
        var reward = randCoins(BALANCE.freeCoinsMin, BALANCE.freeCoinsMax);
        G.panel = 'adResult'; G.adResult = '广告没加载出来，先随机送你 ' + reward + ' 币垫着';
        G.coins += reward; G.freeCount++; G.lastFreeCoins = reward;
        sfx('coin'); pop('+' + reward + ' 币', W / 2, 300, '#B07A1B', 26);
        say('adFail', { dur: 2.4 });
      }
      save();
      return true;
    }

    /* ---------------- 主操作：点娃娃 = 下爪 ---------------- */
    function startGrab(tx, ty) {
      if (G.state !== 'idle') return false;
      if (G.coins < BALANCE.cost) { openNoCoins(); return false; }

      G.coins -= BALANCE.cost; G.plays++;
      sfx('coin');
      // 新一把开始：清掉上一把残留的排队台词与字幕气泡，老板只说当前正在发生的事
      resetVoice();
      G.bubble = null; G.face = 'happy'; G.bubbleT = 0;
      var n = nearest(tx, ty);
      var hit = n.doll && n.dist <= BALANCE.hitRadius;
      G.miss = !hit;
      G.target = hit ? n.doll : null;
      G.claw.fromX = G.claw.x;
      G.claw.toX = clamp(tx, 44, 300);
      G.claw.targetY = hit ? (n.doll.y - 14) : PILE_BOTTOM - 10;
      G.claw.open = 1;
      G.held = null;
      G.state = 'drop'; G.t = 0;

      if (hit) {
        var align = 1 - clamp(n.dist / BALANCE.hitRadius, 0, 1);
        var forced = (G.pity + 1 >= BALANCE.pity);
        G.mode = (forced || R() < BALANCE.strongRate) ? 'strong' : 'weak';
        G.pityReason = forced ? 'pity' : 'roll';
        G.slipAt = clamp(
          BALANCE.slipStart + (BALANCE.slipEnd - BALANCE.slipStart) * (0.25 + align * 0.7) + (R() - 0.5) * 0.05,
          BALANCE.slipStart, BALANCE.slipEnd
        );
        if (forced) G.pityHits++;
        // 下爪不再预告台词：0.54 秒就说不完的话，会被夹住短喊打断成半句。
        // 老板在「结果出来后」才说话，句句都对应刚发生的事。
      } else {
        G.mode = 'weak'; G.pityReason = 'miss';
      }
      save();
      return true;
    }

    function beginSlip() {
      var h = G.held;
      if (!h) return;
      h.state = 'falling';
      h.vx = (R() - 0.5) * 50; h.vy = -40; h.bounce = MOTION.fallMaxBounce;
      h.x = G.claw.x; h.y = G.claw.y + 16;
      G.dolls.push(h);
      G.held = null; G.slips++; G.streak++; G.combo = 0; G.pity++;
      var p = (TOP_Y - G.claw.y) / (TOP_Y - G.claw.targetY);
      var key = p > 0.90 ? 'slipLate' : (p > 0.75 ? 'slipMid' : 'slipEarly');
      pop('差一点！', G.claw.x, G.claw.y - 26, '#C6322B', 21);
      sfx('slip');
      // 一次滑落只说一句：连败吐槽优先，否则按滑落高度分级。不再叠加短喊。
      if (G.streak >= 3) say('missStreak'); else say(key);
      // 保底临近只上画面提示，不再多说一句，避免一次结果连说两句
      if (G.pity >= BALANCE.pity - 2) pop('保底将近', G.claw.x, G.claw.y - 48, '#B07A1B', 15);
      save();
    }

    /* ---------------- v2.6 典藏卡：铸造 / 判档 / 收藏 ----------------
     * 每次出货现场判档（注入随机源 R，可复现测试）。同一只娃娃也能出不同档，
     * 重复抓同一只仍有惊喜。collection 按娃娃存「最好一张」，cards 存全部记录。
     * 只有 rank 更高时才升级 collection，避免低档覆盖高档。 */
    function mintCard(dollType) {
      var cfg = cardCfg();
      var rar = rollRarityOf(cfg, R);
      var foil = rollFoilOf(cfg, R);
      var info = (cfg.CARD_INFO && cfg.CARD_INFO[dollType.id]) || { no: '???', title: dollType.name, tag: '梗娃', trait: dollType.meme };
      G.cardSeq++;
      var card = {
        seq: G.cardSeq,
        no: ('0000' + G.cardSeq).slice(-4),         // 唯一编号 No.0001
        code: info.no || '000',                     // 图鉴编号 001–008
        dollId: dollType.id,
        name: info.title || dollType.name,
        tag: info.tag || '梗娃',
        trait: info.trait || dollType.meme,
        rarity: rar.key,
        rank: rar.rank,
        label: rar.label,
        mark: rar.mark,
        foil: foil ? foil.key : null,
        foilLabel: foil ? foil.label : '',
        at: Date.now()
      };
      G.cards.push(card);
      if (G.cards.length > 60) G.cards = G.cards.slice(-60);   // 存档体积上限
      var prev = G.collection[card.dollId];
      if (!prev || card.rank > prev.rank) G.collection[card.dollId] = card;
      return card;
    }

    function win() {
      var h = G.held;
      if (!h) return;
      h.state = 'gone'; h.alpha = 1;
      // 放回娃娃堆，让它在出货口按 alpha 渐隐「落进洞里」，而不是瞬间凭空消失
      G.dolls.push(h);
      G.got[h.type.id] = (G.got[h.type.id] || 0) + 1;
      G.wins++; G.roundWins++; G.combo++; G.streak = 0;
      var wasPity = G.pityReason === 'pity';
      G.pity = 0; G.held = null;
      sfx('win');
      // 出货只说一句老板吐槽（下面 if-else 单选），不再叠加短喊抢话
      pop('出货啦！', OUT_X - 8, 466, '#3B6D11', 22);
      G.fx.push({ text: h.type.name + '到手 · ' + h.type.meme, x: W / 2, y: 264, color: '#C6322B', size: 18, life: 2.0, max: 2.0 });
      G.fx.push({ text: '+1 图鉴', x: OUT_X - 6, y: 492, color: '#3B6D11', size: 15, life: 1.4, max: 1.4 });
      var kinds = Object.keys(G.got).length;
      if (G.roundWins === 1) say('winFirst');
      else if (wasPity) say('winPity');
      else if (G.combo >= 2) say('winStreak');
      else if (kinds >= PLUSH.length) say('clear');
      else if (kinds >= 4) say('collection');
      else say('win');
      // v2.6：铸造典藏卡，出货飘字走完后再翻牌揭示（不打断落洞演出）
      var card = mintCard(h.type);
      setTimeoutSafe(function () {
        G.revealCard = card; G.revealT = 0; G.panel = 'reveal';
        if (exportCardRaw) exportCardRaw(card, 'reveal');   // 通知壳层播翻牌音
      }, 0.85);
      save();
      var wonDoll = h;
      setTimeoutSafe(function () { respawn(wonDoll); }, TIMING.respawn);
    }

    // 小游戏与浏览器都可能没有 setTimeout；由壳端注入，缺省走 update 里的延时队列
    var timers = [];
    function setTimeoutSafe(fn, ms) { timers.push({ fn: fn, t: ms / 1000 }); }

    /* ---------------- 状态机 ---------------- */
    function update(dt) {
      dt = clamp(dt, 0, 0.05);
      G.dt = dt; G.time += dt; G.t += dt;
      for (var i = timers.length - 1; i >= 0; i--) {
        timers[i].t -= dt;
        if (timers[i].t <= 0) { var f = timers[i].fn; timers.splice(i, 1); f(); }
      }
      for (var j = G.fx.length - 1; j >= 0; j--) {
        G.fx[j].life -= dt; G.fx[j].y -= 22 * dt;
        if (G.fx[j].life <= 0) G.fx.splice(j, 1);
      }
      if (G.bubble) {
        G.bubble.t += dt; G.bubbleT += dt;
        if (G.bubble.t > G.bubble.dur) { G.bubble = null; G.face = 'happy'; }
      }
      if (G.bannerT > 0) G.bannerT -= dt;
      // v2.6 翻牌演出计时：仅在 reveal 面板打开时推进（受 reduced-motion 影响）
      if (G.panel === 'reveal') G.revealT += dt * (reduceMotion ? 1.6 : 1);

      var c = G.claw;
      var a2 = amp();   // 次级运动幅度：reduced-motion 时为 0
      if (G.flash > 0) G.flash = Math.max(0, G.flash - dt);

      /* 六段曲线：只换插值不换时长（TIMING 数值一个没动）。
       * drop inOut / grip out / lift out / carry inOut / release in / back out。
       * release 的 in 是唯一「自由落体」例外：娃娃脱手后本就该加速下坠，
       * UI 层（按钮/面板）永不使用 in。 */
      switch (G.state) {
        case 'drop': {
          var dp = clamp(G.t / TIMING.drop, 0, 1), de = EASE.inOut(dp);
          // 预备位移（anticipation）：前 100ms 先往反方向偏一点点再冲出去，
          // sin 半波保证 t=prepMs 时精确归零，不影响落点对准。
          var prepT = MOTION.prepMs / 1000;
          var prep = dp * TIMING.drop < prepT && a2
            ? Math.sin(Math.PI * dp * TIMING.drop / prepT) : 0;
          c.x = lerp(c.fromX, c.toX, de) - (c.toX - c.fromX) * MOTION.prepShift * prep;
          c.y = lerp(TOP_Y, c.targetY, de) - MOTION.prepDrop * prep;
          // clawK：靠近目标时爪头从 1.00 放大到 1.12（伪透视）
          c.k = 1 + MOTION.clawScale * de;
          if (G.t >= TIMING.drop) { G.state = 'grip'; G.t = 0; }
          break;
        }
        case 'grip': {
          c.open = lerp(1, G.held ? 0.18 : 0.34, EASE.out(G.t / TIMING.grip));
          if (G.t >= TIMING.grip) {
            if (!G.miss && G.target) {
              G.target.state = 'held'; G.held = G.target;
              var idx = G.dolls.indexOf(G.target);
              if (idx >= 0) G.dolls.splice(idx, 1);
              // 硬同步：夹住瞬间娃娃就到爪下，x/y 偏差必须为 0。
              // 姿态收敛只作用于 rot / squash / 绘制 scale，绝不拆开坐标。
              G.held.x = c.x; G.held.y = c.y + 16;
              G.holdRot = MOTION.rotSeed * a2;
              G.squash = 1 + (MOTION.squash - 1) * a2;
              G.flash = MOTION.flashMs / 1000 * a2;
              // 招牌音效：夹住瞬间「登登锵」+ 随机东北短喊，两者叠加
              sfx('clamp'); shout('clamp');
            } else {
              G.misses++;
              pop('夹空了', c.x, c.targetY - 24, '#8A8172', 18);
              sfx('miss');
              if (G.streak >= 2) say('missStreak'); else say('miss');
            }
            G.state = 'lift'; G.t = 0;
          }
          break;
        }
        case 'lift': {
          // 爪子与娃娃同一帧同步上升：娃娃始终挂在爪下，不再「人爪分离」
          c.y = lerp(c.targetY, TOP_Y, EASE.out(G.t / TIMING.lift));
          c.k = 1 + MOTION.clawScale * (1 - EASE.out(G.t / TIMING.lift));
          if (G.held) {
            G.held.x = c.x; G.held.y = c.y + 16;   // 硬同步，0px 偏差
            G.holdRot *= MOTION.rotDecay;          // 挂接姿态收敛
            G.squash = 1 + (G.squash - 1) * MOTION.squashDecay;
          }
          var p = (c.targetY - c.y) / (c.targetY - TOP_Y);
          if (G.mode === 'weak' && G.held && p >= G.slipAt) beginSlip();
          if (G.t >= TIMING.lift) {
            if (G.held) { G.state = 'carry'; G.carryFrom = c.x; }
            else G.state = 'back';
            G.t = 0;
          }
          break;
        }
        case 'carry': {
          c.x = lerp(G.carryFrom, OUT_X, EASE.inOut(G.t / TIMING.carry));
          c.y = TOP_Y + Math.sin(G.t * 8) * 2;
          c.k = 1;
          if (G.held) {
            G.held.x = c.x; G.held.y = c.y + 16;   // 硬同步，0px 偏差
            G.holdRot *= MOTION.rotDecay;
            G.squash = 1 + (G.squash - 1) * MOTION.squashDecay;
          }
          if (G.t >= TIMING.carry) { G.state = 'release'; G.t = 0; }
          break;
        }
        case 'release': {
          if (G.held) {
            G.held.x = OUT_X;
            G.held.y = lerp(TOP_Y + 16, 500, EASE.in(G.t / TIMING.release));
          }
          if (G.t >= TIMING.release) { win(); G.state = 'back'; G.t = 0; }
          break;
        }
        case 'back': {
          var bp = EASE.out(G.t / TIMING.back);
          c.x = lerp(c.x, CLAW_HOME, bp);
          c.open = lerp(c.open, 1, bp);
          c.k = 1;
          if (G.t >= TIMING.back) { c.x = CLAW_HOME; c.y = TOP_Y; c.open = 1; c.k = 1; G.state = 'idle'; G.t = 0; }
          break;
        }
      }

      // 掉落中的娃娃弹回堆里：触地回弹系数 0.28 / 最多 2 次 / x 向坑位收敛
      for (var k = 0; k < G.dolls.length; k++) {
        var d = G.dolls[k];
        if (d.state === 'falling') {
          // 自由落体用 EASE.in 的离散等价：vy += g（速度随时间线性涨 = 位移二次加速）
          d.vy += 1400 * dt;
          d.x += d.vx * dt; d.y += d.vy * dt;
          d.vx *= Math.pow(0.35, dt);
          // x 以每帧 0.3 的比例向坑位收敛（换算成 dt，帧率无关）
          d.x = lerp(d.x, d.homeX, clamp(MOTION.fallXFollow * dt * 60, 0, 1));
          if (d.y > d.homeY) {
            d.y = d.homeY;
            d.vy = -d.vy * MOTION.fallRestitution * a2;
            d.vx *= 0.5; d.bounce--;
            if (d.bounce <= 0 || Math.abs(d.vy) < 40) {
              d.vy = 0; d.state = 'pile'; d.x = d.homeX; d.y = d.homeY;
            }
          }
          d.x = clamp(d.x, 50, 286);
        } else if (d.state === 'gone') {
          d.alpha -= dt * 2;
          if (d.alpha <= 0) { var gi = G.dolls.indexOf(d); if (gi >= 0) G.dolls.splice(gi, 1); k--; }
        } else if (d.hop > 0) {
          d.hop = Math.max(0, d.hop - dt);
        }
      }
    }

    /* ---------------- 绘制 ----------------
     * p: 娃娃类型；x/y: 世界坐标（人爪同步时由 update 硬写入，绝不改）；
     * rot: 旋转；alpha: 透明度；sc: 基础缩放；
     * style: 可选 { sy, hop, breathe } —— 全是「自身绘制层」的次级运动，
     *   不写回 d.x / d.y，因此不影响 0px 人爪偏差断言。 */
    function drawPlush(ctx, p, x, y, rot, alpha, sc, style) {
      sc = sc || 1;
      style = style || {};
      var sy = style.sy == null ? 1 : style.sy;
      var hopY = style.hop || 0;         // 负值 = 向上跳
      var breathe = style.breathe || 0;  // idle 呼吸缩放增量
      ctx.save();
      ctx.globalAlpha = alpha == null ? 1 : alpha;
      ctx.translate(x, y + hopY); ctx.rotate(rot || 0);
      ctx.scale(sc * (1 + breathe), sc * sy * (1 + breathe));

      // 影子不画在娃娃身上：统一由 draw() 投到地板平面，
      // 这样娃娃被拎起来时影子会留在地面，离地感才成立。
      // ---- 耳朵 ----
      ctx.fillStyle = p.dark;
      if (p.ear === 'round') {
        ctx.beginPath(); ctx.arc(-15, -18, 7.5, 0, 6.283); ctx.arc(15, -18, 7.5, 0, 6.283); ctx.fill();
        ctx.fillStyle = p.blush;
        ctx.beginPath(); ctx.arc(-15, -18, 3.5, 0, 6.283); ctx.arc(15, -18, 3.5, 0, 6.283); ctx.fill();
      } else if (p.ear === 'flop') {
        ctx.beginPath();
        ctx.ellipse(-19, -10, 6.5, 12, -0.35, 0, 6.283);
        ctx.ellipse(19, -10, 6.5, 12, 0.35, 0, 6.283); ctx.fill();
      } else if (p.ear === 'sharp') {
        ctx.beginPath();
        ctx.moveTo(-20, -13); ctx.lineTo(-11, -26); ctx.lineTo(-7, -12); ctx.closePath();
        ctx.moveTo(20, -13); ctx.lineTo(11, -26); ctx.lineTo(7, -12); ctx.closePath();
        ctx.fill();
      }
      if (p.prop === 'curl') {  // 卷王鼠：头顶螺旋卷毛
        ctx.strokeStyle = p.dark; ctx.lineWidth = 2; ctx.lineCap = 'round';
        for (var ci = -1; ci <= 1; ci++) {
          ctx.beginPath();
          for (var a = 0; a < 4.4; a += 0.35) {
            var rr = 1.2 + a * 1.1;
            ctx.lineTo(ci * 7 + Math.cos(a) * rr, -21 - a * 1.0 + Math.sin(a) * rr);
          }
          ctx.stroke();
        }
        ctx.lineCap = 'butt';
      }

      // ---- 身体 ----
      ctx.fillStyle = p.body;
      ctx.beginPath(); ctx.ellipse(0, 0, 21, 19, 0, 0, 6.283); ctx.fill();
      ctx.strokeStyle = 'rgba(0,0,0,.10)'; ctx.lineWidth = 1; ctx.stroke();
      // 肚皮
      ctx.fillStyle = p.belly;
      ctx.beginPath(); ctx.ellipse(0, 5, 13, 10, 0, 0, 6.283); ctx.fill();
      // 腮红
      ctx.fillStyle = p.blush; ctx.globalAlpha *= 0.55;
      ctx.beginPath(); ctx.arc(-13, 3, 4, 0, 6.283); ctx.arc(13, 3, 4, 0, 6.283); ctx.fill();
      ctx.globalAlpha = alpha == null ? 1 : alpha;

      // ---- 表情（每款 meme 一双专属眼神）----
      var f = p.face;
      ctx.strokeStyle = '#2B2825'; ctx.fillStyle = '#2B2825'; ctx.lineWidth = 1.6; ctx.lineCap = 'round';
      if (f === 'droopy') {          // 躺平 / emo：耷拉眼
        ctx.beginPath();
        ctx.moveTo(-10, -5); ctx.lineTo(-4, -3.4);
        ctx.moveTo(4, -3.4); ctx.lineTo(10, -5); ctx.stroke();
      } else if (f === 'dead') {     // 摆烂：眼神放空上飘
        ctx.beginPath();
        ctx.moveTo(-10, -5); ctx.lineTo(-4, -5);
        ctx.moveTo(4, -5); ctx.lineTo(10, -5); ctx.stroke();
        ctx.beginPath(); ctx.arc(-7, -6.6, 1.6, 0, 6.283); ctx.arc(7, -6.6, 1.6, 0, 6.283); ctx.fill();
      } else if (f === 'sour') {     // 柠檬：酸到眯眼 ><
        ctx.beginPath();
        ctx.moveTo(-10, -7); ctx.lineTo(-4, -4.5); ctx.lineTo(-10, -2);
        ctx.moveTo(10, -7); ctx.lineTo(4, -4.5); ctx.lineTo(10, -2); ctx.stroke();
      } else if (f === 'angry') {    // 暴躁：倒八字眉
        ctx.beginPath(); ctx.arc(-7, -5, 2.3, 0, 6.283); ctx.arc(7, -5, 2.3, 0, 6.283); ctx.fill();
        ctx.beginPath();
        ctx.moveTo(-12, -11); ctx.lineTo(-4, -8);
        ctx.moveTo(12, -11); ctx.lineTo(4, -8); ctx.stroke();
      } else if (f === 'smug') {     // 卷王：单边眨眼
        ctx.beginPath(); ctx.arc(-7, -5, 2.3, 0, 6.283); ctx.fill();
        ctx.beginPath(); ctx.moveTo(4, -4.6); ctx.lineTo(10, -4.6); ctx.stroke();
      } else {                       // happy：圆眼
        ctx.beginPath(); ctx.arc(-7, -5, 2.3, 0, 6.283); ctx.arc(7, -5, 2.3, 0, 6.283); ctx.fill();
      }

      // ---- 嘴 / 企鹅喙 ----
      ctx.strokeStyle = '#2B2825'; ctx.lineWidth = 1.3;
      if (p.beak) {
        ctx.fillStyle = '#F0953F';
        ctx.beginPath(); ctx.moveTo(-3.5, 0); ctx.lineTo(0, -1.5); ctx.lineTo(3.5, 0); ctx.lineTo(0, 4); ctx.closePath(); ctx.fill();
      } else if (f === 'angry') {
        ctx.beginPath(); ctx.arc(0, 7, 3, Math.PI + 0.35, Math.PI * 2 - 0.35); ctx.stroke();
      } else if (f === 'sour') {
        ctx.beginPath();
        ctx.moveTo(-4, 2); ctx.quadraticCurveTo(-2, 4.2, 0, 2); ctx.quadraticCurveTo(2, -0.2, 4, 2); ctx.stroke();
      } else if (f === 'smug') {
        ctx.beginPath(); ctx.moveTo(-3, 1.5); ctx.quadraticCurveTo(2, 5, 5.5, 0.5); ctx.stroke();
      } else if (f === 'droopy' || f === 'dead') {
        ctx.beginPath(); ctx.moveTo(-3.5, 2.5); ctx.lineTo(3.5, 2.5); ctx.stroke();
      } else {
        ctx.beginPath(); ctx.arc(0, 1, 3, 0.15, Math.PI - 0.15); ctx.stroke();
      }

      // ---- 随身道具 ----
      if (p.prop === 'bowl') {       // 干饭狗：饭碗
        ctx.fillStyle = '#3E6FA6';
        ctx.beginPath(); ctx.moveTo(3, 13); ctx.quadraticCurveTo(9.5, 22, 16, 13); ctx.closePath(); ctx.fill();
        ctx.fillStyle = '#FFFDF6';
        ctx.beginPath(); ctx.ellipse(9.5, 13.4, 6.5, 2, 0, 0, 6.283); ctx.fill();
      } else if (p.prop === 'lemon') { // 柠檬猫：头顶小柠檬
        ctx.fillStyle = '#EFD23B'; ctx.strokeStyle = '#C2A61E'; ctx.lineWidth = 1;
        ctx.beginPath(); ctx.ellipse(-16, -27, 6, 4.5, -0.3, 0, 6.283); ctx.fill(); ctx.stroke();
        ctx.fillStyle = '#8AA84A';
        ctx.beginPath(); ctx.ellipse(-13, -32, 2.5, 1.2, -0.3, 0, 6.283); ctx.fill();
      } else if (p.prop === 'coin') {  // 暴富猫：怀里抱金币
        ctx.fillStyle = '#F5C542'; ctx.strokeStyle = '#B8890F'; ctx.lineWidth = 1.2;
        ctx.beginPath(); ctx.arc(0, 6, 5.5, 0, 6.283); ctx.fill(); ctx.stroke();
        ctx.fillStyle = '#B8890F'; ctx.font = 'bold 8px sans-serif'; ctx.textAlign = 'center';
        ctx.fillText('¥', 0, 8.8);
      }
      ctx.lineCap = 'butt';
      ctx.restore();
    }

    /* 两段式爪：上臂 → 关节销 → 前臂，open 驱动两段反向旋转。
     * 参考站是 rig→arm→wrist→两节手指的层级；这里是它的 2D 转译：
     * 一个 k（clawK）同时驱动爪头缩放与缆绳粗细，做出「靠近时变大」的伪透视。 */
    function drawClaw(ctx, c) {
      var x = c.x, y = c.y, k = c.k == null ? 1 : c.k;
      // 天车滑块（骑在导轨上）
      ctx.fillStyle = '#7E8A93';
      roundRect(ctx, x - 15, 205, 30, 9, 3); ctx.fill();
      ctx.strokeStyle = '#8E9AA3'; ctx.lineWidth = MOTION.ropeBase + MOTION.ropeGain * (k - 1) / MOTION.clawScale;
      ctx.beginPath(); ctx.moveTo(x, 214); ctx.lineTo(x, y - 6); ctx.stroke();
      // 腕部（随 clawK 放大）
      ctx.fillStyle = '#B9C3CA';
      roundRect(ctx, x - 12 * k, y - 8 * k, 24 * k, 10 * k, 3); ctx.fill();
      ctx.fillStyle = 'rgba(255,255,255,.35)';
      roundRect(ctx, x - 9 * k, y - 7 * k, 12 * k, 3, 1.5); ctx.fill();

      var a = 0.25 + c.open * 0.75;
      var seg = 11 * k;                       // 单节长度
      var spread = 0.18 + a * 0.62;           // 张角系数
      ctx.lineCap = 'round'; ctx.lineJoin = 'round';
      // 左右各一根：上臂向外，前臂向内扣（两段不同角度）
      [-1, 1].forEach(function (s) {
        var jx = x + s * (5 + 9 * spread) * k;   // 关节销
        var jy = y + seg * 0.82;
        var tx = jx + s * (3 - 6 * spread) * k;  // 指尖
        var ty = jy + seg;
        ctx.strokeStyle = '#84919A'; ctx.lineWidth = 4.2 * k;
        ctx.beginPath(); ctx.moveTo(x + s * 5 * k, y); ctx.lineTo(jx, jy); ctx.stroke();
        ctx.strokeStyle = '#6E7B85'; ctx.lineWidth = 3.4 * k;
        ctx.beginPath(); ctx.moveTo(jx, jy); ctx.lineTo(tx, ty); ctx.stroke();
        // 关节销（金属点）
        ctx.fillStyle = '#D6DEE3';
        ctx.beginPath(); ctx.arc(jx, jy, 2.8 * k, 0, 6.283); ctx.fill();
        ctx.strokeStyle = '#5E6B74'; ctx.lineWidth = 1; ctx.stroke();
      });
      // 中间辅助爪（短，保持正面看不空）
      ctx.strokeStyle = '#7C8891'; ctx.lineWidth = 3.2 * k;
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.lineTo(x + (1 - a) * 2 * k, y + seg * 1.5);
      ctx.stroke();
      ctx.lineCap = 'butt'; ctx.lineJoin = 'miter';
    }

    /* 老板：具象东北大姨 —— 花棉袄 + 盘头丸子 + 大金链子，
     * 半身从小摊台后探出来，台面上摆着币罐和蒲扇 */
    function drawVendor(ctx, g) {
      var bx = 78, by = 586;      // 头心
      var bob = Math.sin(g.time * 2) * 1.6;
      ctx.save(); ctx.translate(0, bob);

      // ---- 小摊台 ----
      ctx.fillStyle = 'rgba(60,45,30,.08)';
      ctx.beginPath(); ctx.ellipse(74, 672, 66, 7, 0, 0, 6.283); ctx.fill();
      ctx.fillStyle = '#A8845C';
      roundRect(ctx, 8, 636, 132, 36, 8); ctx.fill();
      ctx.fillStyle = '#8E6C46';
      roundRect(ctx, 8, 636, 132, 7, 4); ctx.fill();
      // 币罐
      ctx.fillStyle = 'rgba(222,238,246,.9)';
      roundRect(ctx, 12, 612, 26, 27, 5); ctx.fill();
      ctx.fillStyle = '#F5C542';
      for (var cj = 0; cj < 6; cj++) {
        ctx.beginPath(); ctx.arc(18 + (cj % 3) * 7, 630 - Math.floor(cj / 3) * 4, 3, 0, 6.283); ctx.fill();
      }
      ctx.fillStyle = '#B07A1B';
      roundRect(ctx, 12, 607, 26, 7, 3); ctx.fill();
      // 蒲扇（搁台面）
      ctx.save(); ctx.translate(104, 660); ctx.rotate(-0.12);
      ctx.fillStyle = '#D9B465';
      ctx.beginPath(); ctx.moveTo(0, 0); ctx.quadraticCurveTo(22, -15, 34, -4);
      ctx.quadraticCurveTo(25, 11, 0, 6); ctx.closePath(); ctx.fill();
      ctx.strokeStyle = '#B8944C'; ctx.lineWidth = 1;
      for (var fd = 0; fd < 3; fd++) {
        ctx.beginPath(); ctx.moveTo(4, 3); ctx.lineTo(10 + fd * 9, -9 + fd * 7); ctx.stroke();
      }
      ctx.restore();

      // ---- 大姨半身 ----
      // 花棉袄（大花布）
      ctx.fillStyle = '#C6322B';
      roundRect(ctx, bx - 40, by + 18, 80, 34, 16); ctx.fill();
      for (var i = 0; i < 6; i++) {
        var fxp = bx - 30 + (i % 3) * 25, fyp = by + 24 + Math.floor(i / 3) * 18;
        ctx.fillStyle = '#F5C542';
        for (var pt = 0; pt < 5; pt++) {
          var ang = pt * 1.2566 - Math.PI / 2;
          ctx.beginPath(); ctx.arc(fxp + Math.cos(ang) * 4.5, fyp + Math.sin(ang) * 4.5, 3, 0, 6.283); ctx.fill();
        }
        ctx.fillStyle = '#FFF3D0';
        ctx.beginPath(); ctx.arc(fxp, fyp, 2.6, 0, 6.283); ctx.fill();
      }
      // 大金链子 + 富字金牌
      ctx.strokeStyle = '#F5C542'; ctx.lineWidth = 4; ctx.lineCap = 'round';
      ctx.beginPath(); ctx.arc(bx, by + 24, 13, 0.35, Math.PI - 0.35); ctx.stroke();
      ctx.lineCap = 'butt';
      ctx.fillStyle = '#B8890F'; ctx.font = 'bold 9px sans-serif'; ctx.textAlign = 'center';
      ctx.fillText('富', bx, by + 40);
      // 左手扶台
      ctx.strokeStyle = '#C6322B'; ctx.lineWidth = 11; ctx.lineCap = 'round';
      ctx.beginPath(); ctx.moveTo(bx - 32, by + 34); ctx.lineTo(bx - 40, by + 52); ctx.stroke();
      ctx.lineCap = 'butt';
      ctx.fillStyle = '#F2C9A0';
      ctx.beginPath(); ctx.arc(bx - 42, by + 56, 6.5, 0, 6.283); ctx.fill();

      // ---- 头 ----
      ctx.fillStyle = '#F2C9A0';
      ctx.beginPath(); ctx.arc(bx, by + 2, 26, 0, 6.283); ctx.fill();
      // 盘发 + 丸子
      ctx.fillStyle = '#4B3423';
      ctx.beginPath(); ctx.arc(bx, by, 26, Math.PI * 1.02, Math.PI * 1.98); ctx.fill();
      ctx.beginPath(); ctx.arc(bx, by - 28, 8.5, 0, 6.283); ctx.fill();
      // 头花
      ctx.fillStyle = '#F5C542';
      for (var hf = 0; hf < 5; hf++) {
        var ha = hf * 1.2566;
        ctx.beginPath(); ctx.arc(bx + 22 + Math.cos(ha) * 3.6, by - 12 + Math.sin(ha) * 3.6, 2.6, 0, 6.283); ctx.fill();
      }
      ctx.fillStyle = '#FFF3D0';
      ctx.beginPath(); ctx.arc(bx + 22, by - 12, 2.2, 0, 6.283); ctx.fill();
      // 耳环
      ctx.strokeStyle = '#F5C542'; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(bx - 24, by + 8, 3.4, 0, Math.PI); ctx.stroke();

      // ---- 表情 ----
      var f = g.face;
      ctx.strokeStyle = '#3A322B'; ctx.lineWidth = 2.2; ctx.lineCap = 'round';
      if (f === 'smug') {
        ctx.beginPath(); ctx.moveTo(bx - 14, by - 3); ctx.lineTo(bx - 5, by - 1);
        ctx.moveTo(bx + 5, by - 1); ctx.lineTo(bx + 14, by - 4); ctx.stroke();
      } else if (f === 'pain' || f === 'weep') {
        ctx.beginPath(); ctx.moveTo(bx - 15, by - 6); ctx.lineTo(bx - 5, by - 2);
        ctx.moveTo(bx + 5, by - 2); ctx.lineTo(bx + 15, by - 6); ctx.stroke();
      } else if (f === 'sweat') {
        ctx.beginPath(); ctx.arc(bx - 8, by - 1, 2.6, 0, 6.283); ctx.arc(bx + 8, by - 1, 2.6, 0, 6.283); ctx.stroke();
      } else {
        ctx.beginPath(); ctx.arc(bx - 8, by - 2, 2.6, 0, 6.283); ctx.arc(bx + 8, by - 2, 2.6, 0, 6.283); ctx.stroke();
      }
      // 腮红
      ctx.fillStyle = 'rgba(232,128,124,.30)';
      ctx.beginPath(); ctx.arc(bx - 15, by + 9, 5, 0, 6.283); ctx.arc(bx + 15, by + 9, 5, 0, 6.283); ctx.fill();
      // 嘴（说话时开合）
      var speaking = !!g.bubble && g.bubble.t < g.bubble.dur - 0.2;
      var mo = speaking ? (2 + Math.abs(Math.sin(g.time * 13)) * 4) : 2;
      ctx.fillStyle = '#8B4A3F';
      ctx.beginPath(); ctx.ellipse(bx, by + 12, 5, mo, 0, 0, 6.283); ctx.fill();
      if (f === 'weep') {
        ctx.fillStyle = '#7FB5E6';
        ctx.beginPath(); ctx.ellipse(bx - 15, by + 12 + (g.time * 22 % 14), 2.5, 4, 0, 0, 6.283); ctx.fill();
      }
      if (f === 'sweat') {
        ctx.fillStyle = '#9CC9E8';
        ctx.beginPath(); ctx.ellipse(bx + 23, by - 8 + (g.time * 20 % 10), 2.2, 3.4, 0, 0, 6.283); ctx.fill();
      }
      ctx.lineCap = 'butt';
      ctx.restore();
    }

    function drawBubble(ctx, g) {
      var x = 118, y = 552, w = 250, h = 84;
      ctx.save();
      ctx.fillStyle = '#FFFFFF'; ctx.strokeStyle = '#E6DFCF'; ctx.lineWidth = 1.5;
      roundRect(ctx, x, y, w, h, 14); ctx.fill(); ctx.stroke();
      ctx.fillStyle = '#FFFFFF';
      ctx.beginPath(); ctx.moveTo(x + 2, y + 50); ctx.lineTo(x - 13, y + 60); ctx.lineTo(x + 2, y + 70); ctx.closePath(); ctx.fill();
      ctx.strokeStyle = '#E6DFCF'; ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.moveTo(x + 2.5, y + 49); ctx.lineTo(x - 11, y + 59); ctx.stroke();
      var mood = g.bubble ? g.bubble.mood : '招揽';
      var color = (mood === '懊恼' || mood === '认栽' || mood === '心疼') ? '#C6322B'
        : (mood === '嘲讽' || mood === '暗爽' || mood === '调侃') ? '#8A6D1F' : '#3B6D11';
      ctx.fillStyle = color; ctx.font = 'bold 11px sans-serif'; ctx.textAlign = 'left';
      ctx.fillText('老板 · ' + mood, x + 14, y + 21);
      ctx.fillStyle = '#2F2B26'; ctx.font = 'bold 14px sans-serif';
      var txt = g.bubble ? g.bubble.text : '来啦老弟！两币一把，抓着算你本事！';
      wrap(ctx, txt, x + 14, y + 42, w - 28, 20, 2);
      // 说话声波
      if (g.bubble && g.bubble.t < g.bubble.dur - 0.2) {
        ctx.strokeStyle = color; ctx.lineWidth = 1.6;
        for (var i = 0; i < 3; i++) {
          var a = 0.3 + 0.7 * Math.abs(Math.sin(g.time * 7 + i));
          ctx.beginPath(); ctx.arc(x + w - 20 + i * 5, y + 18, 3 + a * 3, -0.9, 0.9); ctx.stroke();
        }
      }
      ctx.restore();
    }

    /* ============ v2.6 典藏全息卡绘制（暖色可爱版 · 纯 Canvas 2D） ============
     * 参考站的分层法：卡框 → 画窗 → 全息流光 → 闪粉 → 清漆高光 → 哑光铭牌。
     * 铭牌最后画（压在光效之上），保证字不被炫光糊掉。
     * 彩虹色板取参考站 --holo-rainbow 收敛成暖色系，和地摊游戏米白/暖黄/红一致。 */
    var HOLO_COLORS = ['#FF9EC4', '#FFD98A', '#FFF0A8', '#A8E6CF', '#A8D8FF', '#C4B6FF', '#FF9EC4'];
    function rarityOf(card) {
      var arr = cardCfg().RARITY;
      return arr[(card.rank || 1) - 1] || arr[0];
    }
    function plushOf(id) {
      for (var i = 0; i < PLUSH.length; i++) if (PLUSH[i].id === id) return PLUSH[i];
      return PLUSH[0];
    }

    /* 画一张典藏卡。cx/cy=卡中心，sc=缩放（1 基准约 150×210）。
     * opts.back: 画卡背悬念；opts.holo: 是否叠全息流光（图鉴小卡可关省性能）；
     * opts.shine: 流光相位（0..1），由 time/revealT 驱动。 */
    function drawHoloCard(ctx, card, cx, cy, sc, opts) {
      opts = opts || {};
      sc = sc || 1;
      var w = 150 * sc, h = 210 * sc, x = cx - w / 2, y = cy - h / 2;
      var r = rarityOf(card), p = plushOf(card.dollId);

      ctx.save();
      // 卡投影
      ctx.globalAlpha = 0.24; ctx.fillStyle = '#4A3A24';
      roundRect(ctx, x + 4 * sc, y + 6 * sc, w, h, 12 * sc); ctx.fill();
      ctx.globalAlpha = 1;

      if (opts.back) {
        // 卡背：暖红底 + 星轨同心圆 + 金色「典藏」印
        var back = ctx.createLinearGradient(x, y, x + w, y + h);
        back.addColorStop(0, '#C6322B'); back.addColorStop(0.5, '#8E231D'); back.addColorStop(1, '#5A1611');
        ctx.fillStyle = back; roundRect(ctx, x, y, w, h, 12 * sc); ctx.fill();
        ctx.strokeStyle = '#F5C542'; ctx.lineWidth = 2 * sc; ctx.stroke();
        ctx.save(); ctx.translate(cx, cy + 6 * sc);
        ctx.strokeStyle = 'rgba(245,197,66,.5)'; ctx.lineWidth = 1 * sc;
        for (var ri = 1; ri <= 4; ri++) { ctx.beginPath(); ctx.arc(0, 0, (12 + ri * 11) * sc, 0, 6.283); ctx.stroke(); }
        for (var ra = 0; ra < 8; ra++) {
          var an = ra * Math.PI / 4;
          ctx.beginPath(); ctx.moveTo(Math.cos(an) * 12 * sc, Math.sin(an) * 12 * sc);
          ctx.lineTo(Math.cos(an) * 56 * sc, Math.sin(an) * 56 * sc); ctx.stroke();
        }
        ctx.fillStyle = '#F5C542'; ctx.beginPath(); ctx.arc(0, 0, 7 * sc, 0, 6.283); ctx.fill();
        ctx.restore();
        ctx.fillStyle = '#FFF3D0'; ctx.font = 'bold ' + (13 * sc) + 'px sans-serif'; ctx.textAlign = 'center';
        ctx.fillText('典 藏', cx, y + h - 14 * sc);
        ctx.restore();
        return;
      }

      // 外金属框（暖金渐变）+ 稀有度描边
      var frame = ctx.createLinearGradient(x, y, x + w, y + h);
      frame.addColorStop(0, '#FFF6E0'); frame.addColorStop(0.5, '#E9C87A'); frame.addColorStop(1, '#B8863B');
      ctx.fillStyle = frame; roundRect(ctx, x, y, w, h, 12 * sc); ctx.fill();
      ctx.strokeStyle = r.gem; ctx.lineWidth = 2 * sc; ctx.stroke();

      ctx.save();
      roundRect(ctx, x + 6 * sc, y + 6 * sc, w - 12 * sc, h - 12 * sc, 8 * sc); ctx.clip();
      // 画面区背景（暖色渐变）
      var bg = ctx.createLinearGradient(x, y, x, y + h);
      bg.addColorStop(0, '#FFF4DC'); bg.addColorStop(1, '#EAD9B6');
      ctx.fillStyle = bg; ctx.fillRect(x, y, w, h);
      var wy = y + 16 * sc, wh = h * 0.54;
      var wg = ctx.createLinearGradient(x, wy, x, wy + wh);
      wg.addColorStop(0, '#FBE3B8'); wg.addColorStop(1, '#D9B27E');
      ctx.fillStyle = wg; roundRect(ctx, x + 12 * sc, wy, w - 24 * sc, wh, 6 * sc); ctx.fill();
      // meme 娃娃立绘（复用主游戏手绘，卡面与抓到的娃娃是同一只）
      drawPlush(ctx, p, cx, wy + wh * 0.62, 0, 1, 1.85 * sc, {});
      // 全息流光（暖色彩虹），随相位移动；普通档最弱、隐藏档最强
      if (opts.holo !== false && card.rank >= 2) {
        var sh = opts.shine || 0;
        var lg = ctx.createLinearGradient(x - sh * w, y, x + w * (1 - sh) + sh * w, y + h * 0.8);
        for (var ci = 0; ci < HOLO_COLORS.length; ci++) lg.addColorStop(ci / (HOLO_COLORS.length - 1), HOLO_COLORS[ci]);
        ctx.globalAlpha = 0.12 + card.rank * 0.055;
        ctx.fillStyle = lg; ctx.fillRect(x, y, w, h);
        ctx.globalAlpha = 1;
      }
      // 星尘闪粉（固定伪随机点，避免每帧闪得杂乱）
      ctx.fillStyle = '#FFFDF0';
      for (var di = 0; di < 24; di++) {
        var rx = ((di * 37) % 100) / 100, ry = ((di * 73 + 11) % 100) / 100;
        ctx.globalAlpha = 0.12 + ((di * 13) % 50) / 120;
        var ds = (0.5 + ((di * 7) % 10) / 12) * sc;
        ctx.beginPath(); ctx.arc(x + 10 * sc + rx * (w - 20 * sc), y + 10 * sc + ry * (h - 20 * sc), ds, 0, 6.283); ctx.fill();
      }
      ctx.globalAlpha = 1;
      // 清漆镜面斜光
      var glare = ctx.createLinearGradient(x, y, x + w, y + h);
      glare.addColorStop(0, 'rgba(255,255,255,0)');
      glare.addColorStop(0.44, 'rgba(255,255,255,0)');
      glare.addColorStop(0.5, 'rgba(255,255,255,' + (0.2 + 0.08 * card.rank) + ')');
      glare.addColorStop(0.56, 'rgba(255,255,255,0)');
      glare.addColorStop(1, 'rgba(255,255,255,0)');
      ctx.fillStyle = glare; ctx.fillRect(x, y, w, h);
      ctx.restore();  // 结束 clip

      // 稀有度宝石 + 档位标（画在顶部，压在光效之上）
      ctx.textAlign = 'center';
      ctx.fillStyle = r.gem; ctx.font = 'bold ' + (11 * sc) + 'px sans-serif';
      ctx.fillText(r.mark + ' ' + r.label, cx, y + 13 * sc);
      // 哑光铭牌（米白底 + 稀有度描边，最后画，字清晰）
      var py = y + h * 0.70;
      ctx.fillStyle = 'rgba(255,250,236,.95)';
      roundRect(ctx, x + 9 * sc, py, w - 18 * sc, h * 0.28, 6 * sc); ctx.fill();
      ctx.strokeStyle = r.gem; ctx.lineWidth = 1 * sc; ctx.stroke();
      ctx.fillStyle = '#3B3630'; ctx.font = 'bold ' + (13 * sc) + 'px sans-serif';
      ctx.fillText(card.name, cx, py + 15 * sc);
      ctx.fillStyle = '#8A8172'; ctx.font = (8 * sc) + 'px sans-serif';
      ctx.fillText(card.tag + ' · No.' + card.no, cx, py + 28 * sc);
      ctx.fillStyle = '#B07A1B'; ctx.font = (7 * sc) + 'px sans-serif';
      ctx.fillText(card.trait, cx, py + 39 * sc, w - 26 * sc);
      if (card.foilLabel) {
        ctx.fillStyle = '#C6322B'; ctx.font = 'bold ' + (8 * sc) + 'px sans-serif';
        ctx.fillText('闪膜 · ' + card.foilLabel, cx, py + 50 * sc);
      }
      ctx.restore();
    }

    function panelBtn(ctx, x, y, w, h, label, bg, fg, fs) {
      ctx.fillStyle = bg;
      ctx.strokeStyle = bg === '#FFFFFF' ? '#DCD3C0' : bg;
      ctx.lineWidth = 1.5;
      roundRect(ctx, x, y, w, h, 10); ctx.fill(); ctx.stroke();
      ctx.fillStyle = fg; ctx.font = 'bold ' + (fs || 15) + 'px sans-serif'; ctx.textAlign = 'center';
      ctx.fillText(label, x + w / 2, y + h / 2 + 5);
    }

    /* v2.7：右上角圆形 × 是卡片面板唯一「点一下就关」的入口。
     * 点卡面 / 面板内空白 / 面板外一律不关闭，避免误触后找不到图鉴入口。
     * onDark：画在深色遮罩上（翻牌、大卡详情）时用亮色描边。 */
    function drawCloseX(ctx, x, y, onDark) {
      var fill = onDark ? 'rgba(255,253,246,.20)' : 'rgba(90,72,52,.12)';
      var edge = onDark ? 'rgba(255,253,246,.60)' : 'rgba(90,72,52,.42)';
      var mark = onDark ? '#FFFDF6' : '#5B544A';
      ctx.save();
      ctx.fillStyle = fill; ctx.beginPath(); ctx.arc(x, y, 15, 0, 6.283); ctx.fill();
      ctx.strokeStyle = edge; ctx.lineWidth = 1.4;
      ctx.beginPath(); ctx.arc(x, y, 15, 0, 6.283); ctx.stroke();
      ctx.strokeStyle = mark; ctx.lineWidth = 2.2; ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(x - 5, y - 5); ctx.lineTo(x + 5, y + 5);
      ctx.moveTo(x + 5, y - 5); ctx.lineTo(x - 5, y + 5);
      ctx.stroke();
      ctx.restore();
    }
    function hitClose(x, y, cx, cy) {
      return x >= cx - 17 && x <= cx + 17 && y >= cy - 17 && y <= cy + 17;
    }

    /* 翻牌演出：0–0.55s 卡背悬念（左右轻摇），0.55–1.1s 翻面（横向压扁模拟 3D
     * 翻转），>1.1s 正面 + 稀有度光爆。之后停在正面给「收下/下载/分享」按钮。 */
    function drawReveal(ctx, g) {
      ctx.fillStyle = 'rgba(26,20,14,.88)'; ctx.fillRect(0, 0, W, H);
      var card = g.revealCard;
      if (!card) return;
      var cx = W / 2, cy = 312, sc = 1.32, t = g.revealT;
      var r = rarityOf(card);
      ctx.textAlign = 'center';
      ctx.fillStyle = '#F5C542'; ctx.font = 'bold 21px sans-serif';
      ctx.fillText(t < 1.1 ? '典 藏 揭 晓' : '恭 喜 获 得 典 藏 卡', cx, 132);
      ctx.fillStyle = '#FFE9B0'; ctx.font = '12px sans-serif';
      ctx.fillText('东北大姨摊 · 全网独家典藏', cx, 150);
      drawCloseX(ctx, W - 34, 34, true);   // 唯一关闭入口：点卡面不会关

      var back = t < 0.55, flip = t >= 0.55 && t < 1.1;
      if (back) {
        var sway = amp() ? Math.sin(t * 11) * 0.045 : 0;
        ctx.save(); ctx.translate(cx, cy); ctx.rotate(sway); ctx.translate(-cx, -cy);
        drawHoloCard(ctx, card, cx, cy, sc, { back: true });
        ctx.restore();
        ctx.fillStyle = '#C9BFAE'; ctx.font = '12px sans-serif';
        ctx.fillText('点一下，翻开看看手气', cx, 566);
      } else if (flip) {
        var fp = (t - 0.55) / 0.55, sx = Math.max(0.04, Math.abs(Math.cos(fp * Math.PI)));
        ctx.save(); ctx.translate(cx, cy); ctx.scale(sx, 1); ctx.translate(-cx, -cy);
        drawHoloCard(ctx, card, cx, cy, sc, { back: fp < 0.5, shine: fp });
        ctx.restore();
      } else {
        // 光爆：高档稀有度放射光 + 呼吸光环
        if (amp() && card.rank >= 3) {
          ctx.save(); ctx.globalAlpha = 0.28 + 0.16 * Math.sin(g.time * 5);
          ctx.strokeStyle = r.glow; ctx.lineWidth = 7;
          ctx.beginPath(); ctx.arc(cx, cy, 128 * sc, 0, 6.283); ctx.stroke(); ctx.restore();
        }
        var shimmer = amp() ? ((g.time * 0.35) % 1) : 0;
        drawHoloCard(ctx, card, cx, cy, sc, { shine: shimmer });
        ctx.fillStyle = r.gem; ctx.font = 'bold 15px sans-serif';
        ctx.fillText(r.mark + ' ' + r.label + ' · ' + card.name + ' · No.' + card.no, cx, 168);
        ctx.fillStyle = '#C9BFAE'; ctx.font = '11px sans-serif';
        ctx.fillText('看卡随便点 · 按「收下」才继续抓娃娃', cx, 566);
        panelBtn(ctx, 30, 596, 94, 34, '收下', '#FFFFFF', '#5B544A', 15);
        panelBtn(ctx, 133, 596, 124, 34, '下载卡面', '#C6322B', '#FFF3D0', 15);
        panelBtn(ctx, 266, 596, 94, 34, '分享卡', '#FFFFFF', '#5B544A', 15);
        ctx.fillStyle = '#8A8172'; ctx.font = '10px sans-serif';
        ctx.fillText('浏览器可存 PNG · 微信里存相册／转发给好友', cx, 650);
      }
    }

    /* 图鉴网格：2 行 4 列，已解锁画小卡（关全息省性能），未解锁画灰卡背问号 */
    function drawBinder(ctx, g) {
      ctx.fillStyle = 'rgba(26,20,14,.74)'; ctx.fillRect(0, 0, W, H);
      ctx.fillStyle = '#FFFDF6'; ctx.strokeStyle = '#DCD3C0'; ctx.lineWidth = 2;
      roundRect(ctx, 18, 224, W - 36, 452, 16); ctx.fill(); ctx.stroke();
      ctx.textAlign = 'center';
      ctx.fillStyle = '#C6322B'; ctx.font = 'bold 21px sans-serif';
      ctx.fillText('典 藏 图 鉴', W / 2, 258);
      drawCloseX(ctx, W - 40, 250, false);   // 唯一关闭入口
      var unlocked = Object.keys(g.collection).length;
      ctx.fillStyle = '#8A8172'; ctx.font = '12px sans-serif';
      ctx.fillText('已收录 ' + unlocked + ' / ' + PLUSH.length + ' 款 · 累计 ' + g.cards.length + ' 张', W / 2, 280);

      for (var r = 0; r < 2; r++) {
        for (var col = 0; col < 4; col++) {
          var idx = r * 4 + col;
          if (idx >= PLUSH.length) break;
          var pl = PLUSH[idx], gx = 25 + col * 79, gy = 300 + r * 156;
          var card = g.collection[pl.id];
          if (card) {
            drawHoloCard(ctx, card, gx + 36.5, gy + 55, 0.44, { holo: false });
            ctx.fillStyle = '#3B3630'; ctx.font = 'bold 10px sans-serif';
            ctx.fillText(card.name, gx + 36.5, gy + 119);
            ctx.fillStyle = rarityOf(card).gem; ctx.font = '9px sans-serif';
            ctx.fillText(rarityOf(card).mark + ' ' + card.label, gx + 36.5, gy + 133);
          } else {
            ctx.fillStyle = '#EFE9DA'; roundRect(ctx, gx, gy, 73, 102, 6); ctx.fill();
            ctx.strokeStyle = '#DCD3C0'; ctx.lineWidth = 1; ctx.stroke();
            ctx.fillStyle = '#B8AF9E'; ctx.font = 'bold 22px sans-serif';
            ctx.fillText('?', gx + 36.5, gy + 58);
            ctx.fillStyle = '#A79C88'; ctx.font = '10px sans-serif';
            ctx.fillText('未收录', gx + 36.5, gy + 119);
          }
        }
      }
      panelBtn(ctx, 25, 624, W - 50, 34, '返回摊位', '#FFFFFF', '#5B544A', 15);
    }

    /* 单卡详情：大卡 + 文案 + 下载/分享/返回 */
    function drawCardDetail(ctx, g) {
      ctx.fillStyle = 'rgba(26,20,14,.88)'; ctx.fillRect(0, 0, W, H);
      var card = g.revealCard;
      if (!card) { g.panel = 'binder'; return; }
      var r = rarityOf(card);
      var shimmer = amp() ? ((g.time * 0.3) % 1) : 0;
      drawHoloCard(ctx, card, W / 2, 286, 1.42, { shine: shimmer });
      ctx.textAlign = 'center';
      ctx.fillStyle = '#F5C542'; ctx.font = 'bold 15px sans-serif';
      ctx.fillText(r.mark + ' ' + r.label + ' · ' + card.name, W / 2, 122);
      ctx.fillStyle = '#FFE9B0'; ctx.font = '12px sans-serif';
      ctx.fillText('「' + card.trait + '」', W / 2, 448, W - 60);
      ctx.fillStyle = '#C9BFAE'; ctx.font = '11px sans-serif';
      ctx.fillText('图鉴编号 ' + card.code + ' · 获得序号 No.' + card.no + (card.foilLabel ? ' · ' + card.foilLabel + '闪膜' : ''), W / 2, 472);
      panelBtn(ctx, 40, 590, 130, 32, '下载卡面', '#C6322B', '#FFF3D0', 14);
      panelBtn(ctx, 220, 590, 130, 32, '分享给好友', '#FFFFFF', '#5B544A', 14);
      panelBtn(ctx, 110, 636, 170, 28, '返回图鉴', '#FFFFFF', '#5B544A', 13);
      drawCloseX(ctx, W - 34, 34, true);   // 关掉整页回摊位（点卡面不会关）
    }

    function drawPanels(ctx, g) {
      if (g.panel === 'reveal') { drawReveal(ctx, g); return; }
      if (g.panel === 'binder') { drawBinder(ctx, g); return; }
      if (g.panel === 'cardDetail') { drawCardDetail(ctx, g); return; }
      if (g.adBusy) {
        ctx.fillStyle = 'rgba(28,24,20,.62)'; ctx.fillRect(0, 0, W, H);
        ctx.fillStyle = '#FFFDF6'; roundRect(ctx, 60, 300, W - 120, 118, 14); ctx.fill();
        ctx.textAlign = 'center'; ctx.fillStyle = '#3B3630'; ctx.font = 'bold 17px sans-serif';
        ctx.fillText('广告播放中…', W / 2, 350);
        ctx.fillStyle = '#8A8172'; ctx.font = '12px sans-serif';
        ctx.fillText('完整看完才会随机发 10–30 币', W / 2, 378);
        return;
      }
      if (!g.panel) return;
      ctx.fillStyle = 'rgba(28,24,20,.66)'; ctx.fillRect(0, 0, W, H);
      ctx.fillStyle = '#FFFDF6'; ctx.strokeStyle = '#DCD3C0'; ctx.lineWidth = 2;
      roundRect(ctx, 24, 224, W - 48, 296, 16); ctx.fill(); ctx.stroke();
      ctx.textAlign = 'center';
      if (g.panel === 'welcome') {
        ctx.fillStyle = '#C6322B'; ctx.font = 'bold 23px sans-serif';
        ctx.fillText('开 张 啦', W / 2, 278);
        ctx.fillStyle = '#5B544A'; ctx.font = '14px sans-serif';
        ctx.fillText('东北大姨先给你备了 20 个圈币', W / 2, 318);
        ctx.fillText('两币一把，抓着算你本事！', W / 2, 346);
        panelBtn(ctx, 64, 386, W - 128, 56, '领 20 币 · 开整', '#C6322B', '#FFF3D0');
        ctx.fillStyle = '#8A8172'; ctx.font = '12px sans-serif';
        ctx.fillText('圈币与奖品均为虚拟道具，不兑换实物', W / 2, 484);
      } else if (g.panel === 'nocoins') {
        ctx.fillStyle = '#C6322B'; ctx.font = 'bold 22px sans-serif';
        ctx.fillText('圈 币 用 完 啦', W / 2, 270);
        ctx.fillStyle = '#5B544A'; ctx.font = '12.5px sans-serif';
        ctx.fillText('看一段广告（约 15–30 秒），看完随机领 10–30 币', W / 2, 302);
        ctx.fillText('不想看也能免费领 10–30 币，照样接着玩', W / 2, 324);
        panelBtn(ctx, 48, 346, W - 96, 52, '看广告 · 领 10–30 币', '#C6322B', '#FFF3D0');
        panelBtn(ctx, 48, 408, W - 96, 44, '不看了 · 免费领 10–30 币', '#FFFFFF', '#5B544A');
        ctx.fillStyle = '#8A8172'; ctx.font = '12px sans-serif';
        ctx.fillText('点空白处关闭 · 不看广告不影响继续玩', W / 2, 486);
      } else if (g.panel === 'adResult') {
        ctx.fillStyle = '#C6322B'; ctx.font = 'bold 21px sans-serif';
        ctx.fillText('老板有话说', W / 2, 288);
        ctx.fillStyle = '#3B3630'; ctx.font = 'bold 14px sans-serif';
        ctx.fillText(g.adResult, W / 2, 342);
        panelBtn(ctx, 64, 396, W - 128, 50, '知道了', '#C6322B', '#FFF3D0');
        ctx.fillStyle = '#8A8172'; ctx.font = '12px sans-serif';
        ctx.fillText('点任意处关闭', W / 2, 484);
      }
    }

    function draw(ctx) {
      var g = G;
      var a2 = amp();
      var GR = getGrads(ctx);   // 预渲染渐变：帧内零 createLinearGradient
      ctx.save();
      // 背景
      ctx.fillStyle = '#F6F0E2'; ctx.fillRect(0, 0, W, H);
      ctx.fillStyle = '#EFE5CF'; ctx.fillRect(0, 92, W, 76);
      // 横幅
      ctx.fillStyle = '#C6322B'; roundRect(ctx, 12, 10, W - 24, 72, 10); ctx.fill();
      ctx.fillStyle = '#F5C542'; ctx.textAlign = 'center';
      ctx.font = 'bold 27px sans-serif'; ctx.fillText('地摊抓娃娃', W / 2, 50);
      ctx.font = '12px sans-serif'; ctx.fillStyle = '#FFE9B0';
      ctx.fillText('东北大姨摊 · 网红梗娃 · 抓不着不许急眼', W / 2, 70);
      for (var i = 0; i < 11; i++) {
        var lx = 24 + i * 34, ly = 12 + Math.sin(i * 1.7 + g.time * 2) * 2;
        ctx.fillStyle = i % 2 ? '#FFE9A0' : '#FFF6D8';
        ctx.beginPath(); ctx.arc(lx, ly, 2.6, 0, 6.283); ctx.fill();
      }
      // 状态卡
      ctx.fillStyle = '#FFFFFF'; ctx.strokeStyle = '#E6DFCF'; ctx.lineWidth = 1;
      roundRect(ctx, 12, 100, W - 24, 58, 12); ctx.fill(); ctx.stroke();
      var kinds = Object.keys(g.got).length;
      var cells = [
        { label: '圈 币', value: String(g.coins), c: '#B07A1B' },
        { label: '保 底', value: g.pity + ' / ' + BALANCE.pity, c: '#C6322B' },
        { label: '图 鉴', value: kinds + ' / ' + PLUSH.length, c: '#3B6D11' }
      ];
      for (var s = 0; s < 3; s++) {
        var cx = 12 + (W - 24) / 3 * (s + 0.5);
        ctx.textAlign = 'center';
        ctx.fillStyle = '#8A8172'; ctx.font = '11px sans-serif'; ctx.fillText(cells[s].label, cx, 119);
        ctx.fillStyle = cells[s].c; ctx.font = 'bold 20px sans-serif'; ctx.fillText(cells[s].value, cx, 144);
        // v2.7 图鉴格加「点开」暗示：更明显的暖金底 + 小箭头，提示可点进典藏图鉴
        if (s === 2) {
          ctx.fillStyle = 'rgba(245,197,66,.22)';
          roundRect(ctx, 12 + (W - 24) / 3 * 2 + 4, 104, (W - 24) / 3 - 8, 50, 8); ctx.fill();
          ctx.strokeStyle = '#E0B44A'; ctx.lineWidth = 1; ctx.stroke();
          ctx.fillStyle = '#8A5E0A'; ctx.font = 'bold 10px sans-serif';
          ctx.fillText('点开看典藏 ›', cx, 155);
        }
        if (s < 2) { ctx.strokeStyle = '#EDE6D6'; ctx.beginPath(); ctx.moveTo(12 + (W - 24) / 3 * (s + 1), 108); ctx.lineTo(12 + (W - 24) / 3 * (s + 1), 150); ctx.stroke(); }
      }
      // 保底进度条
      ctx.fillStyle = '#EFE7D6'; roundRect(ctx, 24, 153, W - 48, 4, 2); ctx.fill();
      ctx.fillStyle = '#C6322B'; roundRect(ctx, 24, 153, (W - 48) * clamp(g.pity / BALANCE.pity, 0, 1), 4, 2); ctx.fill();

      // ===== 机柜（伪 3D：灯箱顶盖 / 玻璃橱窗 / 侧壁透视 / 出货口 / 落地投影）=====
      // 落地投影
      ctx.fillStyle = 'rgba(60,45,30,.10)';
      ctx.beginPath(); ctx.ellipse(W / 2, 552, 180, 11, 0, 0, 6.283); ctx.fill();
      // 柜体外壳（左右厚度：亮面→暗边）
      var shell = GR.shell;
      ctx.fillStyle = shell; ctx.strokeStyle = '#C9C0A8'; ctx.lineWidth = 2;
      roundRect(ctx, 12, 168, W - 24, 380, 14); ctx.fill(); ctx.stroke();

      // 灯箱顶盖（跑马灯）
      ctx.fillStyle = GR.marq;
      roundRect(ctx, 20, 172, W - 40, 30, 8); ctx.fill();
      for (var m = 0; m < 10; m++) {
        var mx = 30 + m * 36.6;
        var on = ((m + Math.floor(g.time * 4)) % 2) === 0;
        ctx.fillStyle = on ? '#FFF3C4' : '#E9A62E';
        ctx.beginPath(); ctx.arc(mx, 172, 3, 0, 6.283); ctx.fill();
      }
      ctx.fillStyle = '#FFE9B0'; ctx.textAlign = 'center';
      ctx.font = 'bold 13px sans-serif';
      ctx.fillText('今日梗娃 · 全场 2 币 · 假一赔十', W / 2, 193);

      /* ===== 柜内 = 一个看得见的立方体盒子 =====
       * 前框大矩形 (24,202)-(366,536)，后壁小矩形 (64,224)-(326,424)，
       * 顶 / 底 / 左 / 右四个梯形把两面连起来，八个角用棱线描清；
       * 地板画透视网格，娃娃影子投在地板上 —— 一眼看出站在哪个平面。 */
      var FX0 = CAB.FX0, FX1 = CAB.FX1, FY0 = CAB.FY0, FY1 = CAB.FY1;   // 前框（近）
      var BX0 = CAB.BX0, BX1 = CAB.BX1, BY0 = CAB.BY0, BY1 = CAB.BY1;   // 后壁（远）

      // 后壁（远面）：上亮下暗，竖向分格 + 价签牌当纵深参照
      ctx.fillStyle = GR.cav; ctx.fillRect(BX0, BY0, BX1 - BX0, BY1 - BY0);
      // 后壁横向灯带（参考站的柔光层：两侧暗、中间亮，纯缓存渐变）
      ctx.fillStyle = GR.wall; ctx.fillRect(BX0, BY0, BX1 - BX0, BY1 - BY0);
      ctx.strokeStyle = 'rgba(110,135,150,.16)'; ctx.lineWidth = 1;
      for (var bw = 1; bw < 4; bw++) {
        var bwx = BX0 + (BX1 - BX0) * bw / 4;
        ctx.beginPath(); ctx.moveTo(bwx, BY0); ctx.lineTo(bwx, BY1); ctx.stroke();
      }
      // 价签牌放在后壁左侧，避开爪子上升的主路径（x≈168）
      ctx.fillStyle = 'rgba(255,255,255,.62)';
      roundRect(ctx, 72, 306, 82, 52, 8); ctx.fill();
      ctx.textAlign = 'center';
      ctx.fillStyle = '#B07A1B'; ctx.font = 'bold 15px sans-serif';
      ctx.fillText('2 币 / 把', 113, 328);
      ctx.fillStyle = '#7A6C56'; ctx.font = '11px sans-serif';
      ctx.fillText('童叟无欺', 113, 346);

      // 顶内壁（天花板）：前低后高的梯形，越往里越亮
      ctx.fillStyle = GR.ceil;
      ctx.beginPath(); ctx.moveTo(FX0, FY0); ctx.lineTo(FX1, FY0);
      ctx.lineTo(BX1, BY0); ctx.lineTo(BX0, BY0); ctx.closePath(); ctx.fill();
      // 左右内壁：光源在左上，左亮右暗
      ctx.fillStyle = '#CCDAE1';
      ctx.beginPath(); ctx.moveTo(FX0, FY0); ctx.lineTo(BX0, BY0);
      ctx.lineTo(BX0, BY1); ctx.lineTo(FX0, FY1); ctx.closePath(); ctx.fill();
      ctx.fillStyle = '#A4B2BD';
      ctx.beginPath(); ctx.moveTo(FX1, FY0); ctx.lineTo(BX1, BY0);
      ctx.lineTo(BX1, BY1); ctx.lineTo(FX1, FY1); ctx.closePath(); ctx.fill();

      // 底内壁（地板）：暖色渐变 + 透视网格
      ctx.fillStyle = GR.fl;
      ctx.beginPath(); ctx.moveTo(BX0, BY1); ctx.lineTo(BX1, BY1);
      ctx.lineTo(FX1, FY1); ctx.lineTo(FX0, FY1); ctx.closePath(); ctx.fill();
      ctx.strokeStyle = 'rgba(255,248,230,.38)'; ctx.lineWidth = 1;
      for (var gt = 1; gt <= 5; gt++) {          // 横向深度线
        var tt = gt / 6, gy = BY1 + (FY1 - BY1) * tt;
        var gl = BX0 + (FX0 - BX0) * tt, gr = BX1 + (FX1 - BX1) * tt;
        ctx.beginPath(); ctx.moveTo(gl, gy); ctx.lineTo(gr, gy); ctx.stroke();
      }
      for (var gv = 0; gv <= 6; gv++) {           // 纵向收敛线
        var gbx = BX0 + (BX1 - BX0) * gv / 6;
        var gfx = FX0 + (FX1 - FX0) * gv / 6;
        ctx.beginPath(); ctx.moveTo(gbx, BY1); ctx.lineTo(gfx, FY1); ctx.stroke();
      }

      // 八条棱：前框亮边、后壁暗边、四条对角收敛线
      ctx.lineWidth = 1.6; ctx.strokeStyle = 'rgba(255,255,255,.8)';
      ctx.strokeRect(FX0 + 1, FY0 + 1, FX1 - FX0 - 2, FY1 - FY0 - 2);
      ctx.strokeStyle = 'rgba(60,82,98,.45)';
      ctx.strokeRect(BX0, BY0, BX1 - BX0, BY1 - BY0);
      ctx.strokeStyle = 'rgba(60,82,98,.26)'; ctx.lineWidth = 1.2;
      [[FX0, FY0, BX0, BY0], [FX1, FY0, BX1, BY0],
       [FX0, FY1, BX0, BY1], [FX1, FY1, BX1, BY1]].forEach(function (e) {
        ctx.beginPath(); ctx.moveTo(e[0], e[1]); ctx.lineTo(e[2], e[3]); ctx.stroke();
      });
      ctx.fillStyle = 'rgba(60,82,98,.30)';        // 墙脚线：后壁与地板的交界
      ctx.fillRect(BX0, BY1 - 4, BX1 - BX0, 4);

      // 天车导轨（骑在天花板前缘）
      ctx.fillStyle = '#8D9AA4'; ctx.fillRect(FX0 + 6, 207, FX1 - FX0 - 12, 5);
      ctx.fillStyle = '#C6D0D6';
      for (var rg = 0; rg < 10; rg++) ctx.fillRect(FX0 + 10 + rg * 33, 206, 3, 7);

      // 红毯：顺着地板透视铺开，不是一条水平色块
      ctx.fillStyle = 'rgba(184,46,39,.72)';
      ctx.beginPath(); ctx.moveTo(150, BY1 + 4); ctx.lineTo(240, BY1 + 4);
      ctx.lineTo(286, FY1); ctx.lineTo(104, FY1); ctx.closePath(); ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,.20)'; ctx.lineWidth = 1;
      for (var cz = 1; cz <= 4; cz++) {
        var ct = cz / 5, cy = BY1 + (FY1 - BY1) * ct;
        ctx.beginPath();
        ctx.moveTo(150 + (104 - 150) * ct, cy);
        ctx.lineTo(240 + (286 - 240) * ct, cy); ctx.stroke();
      }

      // 出货口（整体左移，避开前框右立柱；内凹立体：外框→面板→黑洞）
      ctx.fillStyle = '#77828C'; roundRect(ctx, 286, 468, 66, 68, 9); ctx.fill();
      ctx.fillStyle = '#3B4148'; roundRect(ctx, 290, 472, 58, 60, 8); ctx.fill();
      ctx.fillStyle = '#20252A'; roundRect(ctx, 296, 478, 46, 48, 6); ctx.fill();
      ctx.fillStyle = GR.hole; roundRect(ctx, 296, 478, 46, 48, 6); ctx.fill();
      // 出货口招牌（独立底板，右缘不压到立柱）
      ctx.fillStyle = '#3B4148'; roundRect(ctx, 289, 447, 60, 18, 5); ctx.fill();
      ctx.fillStyle = '#F5C542'; ctx.textAlign = 'center'; ctx.font = 'bold 11px sans-serif';
      ctx.fillText('出 货 口', 319, 460);
      /* 双阴影（参考站的接触阴影 + 后壁剪影，都用纯色椭圆近似模糊，不用 shadowBlur）
       * 接触阴影：离地越高 → 越淡越大（opacity = 0.34·(1-lift)，scale = 1+lift·0.12）
       * 后壁剪影：被吊物在后壁投 3 层半透明椭圆，跟随 x 并随高度上移。 */
      function contactShadow(sx, gy, sc, lift) {
        ctx.save();
        ctx.globalAlpha = MOTION.contactAlpha * (1 - lift);
        ctx.fillStyle = '#4A3A24';
        var spread = 1 + lift * MOTION.contactSpread;
        ctx.beginPath();
        ctx.ellipse(sx, gy, 18 * sc * spread, 4.6 * sc * spread, 0, 0, 6.283);
        ctx.fill(); ctx.restore();
      }
      for (var sh = 0; sh < g.dolls.length; sh++) {
        var sd = g.dolls[sh];
        if (sd.state !== 'pile' && sd.state !== 'falling') continue;
        var sgy = (sd.homeY || sd.y) + 19 * (sd.s || 1);
        contactShadow(sd.x, sgy, sd.s || 1, clamp((sgy - sd.y) / MOTION.liftRef, 0, 1));
      }
      if (g.held) {
        var hd = g.held, hgy = (hd.homeY || 500) + 19 * (hd.s || 1);
        var hlift = clamp((hgy - hd.y) / MOTION.liftRef, 0, 1);
        contactShadow(hd.homeX || hd.x, hgy, hd.s || 1, hlift);
        // 后壁剪影：3 层压扁的淡椭圆模拟模糊投影，落点在后壁偏下，
        // 只轻微跟随横向位置（参考站是投在后壁，不是套在物体上的选中框）
        ctx.save();
        var sy0 = BY0 + (BY1 - BY0) * 0.62 + (TOP_Y - hd.y) * 0.06;
        for (var sl = 0; sl < MOTION.silhouette; sl++) {
          ctx.globalAlpha = MOTION.silhouetteAlpha * (1 - sl * 0.28) * (1 - hlift * 0.35);
          ctx.fillStyle = '#3E5565';
          ctx.beginPath();
          ctx.ellipse(hd.x, sy0, (20 + sl * 7) * (hd.s || 1), (7 + sl * 2.5) * (hd.s || 1), 0, 0, 6.283);
          ctx.fill();
        }
        ctx.restore();
      }

      // 槽位高亮：idle 时每个坑位一个浅环，告诉玩家「这里有位置」
      if (g.state === 'idle' && a2) {
        var sp = slots();
        ctx.save();
        ctx.strokeStyle = 'rgba(255,246,210,.34)'; ctx.lineWidth = 1;
        for (var sidx = 0; sidx < sp.length; sidx++) {
          var occupied = false;
          for (var oi = 0; oi < g.dolls.length; oi++) {
            var od = g.dolls[oi];
            if (od.state === 'pile' && Math.abs(od.x - sp[sidx].x) < 3 && Math.abs(od.y - sp[sidx].y) < 3) { occupied = true; break; }
          }
          if (occupied) continue;   // 空槽才亮，提示「这只被抓走了」
          ctx.beginPath(); ctx.ellipse(sp[sidx].x, sp[sidx].y + 8, 15, 4, 0, 0, 6.283); ctx.stroke();
        }
        ctx.restore();
      }

      // 娃娃（按远近行缩放 + 次级运动：补位小跳 / idle 呼吸）
      for (var d = 0; d < g.dolls.length; d++) {
        var dd = g.dolls[d];
        if (dd.state === 'pile' || dd.state === 'falling' || dd.state === 'gone') {
          var hopY = 0;
          if (dd.hop > 0) {
            var hp = 1 - dd.hop / (MOTION.hopMs / 1000);
            hopY = -MOTION.hopLift * Math.sin(Math.PI * EASE.outBack(hp));
          }
          var br = (g.state === 'idle' && a2)
            ? MOTION.breathAmp * Math.sin(g.time * MOTION.breathFreq + d * 0.9) : 0;
          drawPlush(ctx, dd.type, dd.x, dd.y, dd.rot, dd.alpha, dd.s,
            { hop: hopY, breathe: br });
        }
      }
      // 被夹住的娃娃：坐标由 update 每帧硬同步（0px 偏差），
      // squash / swing / 放大只作用于绘制层，不写回坐标。
      if (g.held) {
        var swing = a2 ? MOTION.swingAmp * Math.sin(g.time * MOTION.swingFreq + MOTION.swingPhase) : 0;
        // 摆动末端位移 = 半径 * sin ≈ 21 * 0.03 ≈ 0.63px < MOTION.swingMaxShift
        drawPlush(ctx, g.held.type, g.held.x, g.held.y,
          g.holdRot + swing, 1, (g.held.s || 1) * MOTION.heldZoom,
          { sy: g.squash });
      }
      drawClaw(ctx, g.claw);

      // 抓中强调线：4 条短线 120ms 淡出（克制，无常驻粒子）
      if (g.flash > 0) {
        ctx.save();
        ctx.globalAlpha = clamp(g.flash / (MOTION.flashMs / 1000), 0, 1) * 0.65;
        ctx.strokeStyle = '#F5C542'; ctx.lineWidth = 2; ctx.lineCap = 'round';
        for (var fi = 0; fi < 4; fi++) {
          var fa = fi * Math.PI / 2 + Math.PI / 4;
          var fr = 20;
          ctx.beginPath();
          ctx.moveTo(g.claw.x + Math.cos(fa) * fr, g.claw.y + Math.sin(fa) * fr);
          ctx.lineTo(g.claw.x + Math.cos(fa) * (fr + 9), g.claw.y + Math.sin(fa) * (fr + 9));
          ctx.stroke();
        }
        ctx.restore();
      }

      // 前框四根立柱（画在娃娃之上 = 玻璃档在前面）
      ctx.fillStyle = '#F5F1E5';
      ctx.fillRect(FX0 - 2, FY0, 8, FY1 - FY0);
      ctx.fillRect(FX1 - 6, FY0, 8, FY1 - FY0);
      ctx.fillRect(FX0 - 2, FY0, FX1 - FX0 + 4, 7);
      ctx.fillRect(FX0 - 2, FY1 - 8, FX1 - FX0 + 4, 9);
      ctx.strokeStyle = '#CFC6B0'; ctx.lineWidth = 1;
      ctx.strokeRect(FX0 - 2, FY0, FX1 - FX0 + 4, FY1 - FY0);

      // 前玻璃反光（减弱，别把柜内结构糊住）
      ctx.save();
      roundRect(ctx, FX0, FY0, FX1 - FX0, FY1 - FY0, 10);
      ctx.clip();
      ctx.fillStyle = 'rgba(255,255,255,.075)';
      ctx.beginPath(); ctx.moveTo(60, FY0); ctx.lineTo(126, FY0);
      ctx.lineTo(FX0 + 8, 382); ctx.lineTo(FX0, 330); ctx.closePath(); ctx.fill();
      ctx.fillStyle = 'rgba(255,255,255,.045)';
      ctx.beginPath(); ctx.moveTo(170, FY0); ctx.lineTo(196, FY0);
      ctx.lineTo(78, FY1); ctx.lineTo(48, FY1); ctx.closePath(); ctx.fill();
      ctx.fillStyle = GR.glass; ctx.fillRect(FX0, FY0, FX1 - FX0, 34);
      ctx.restore();
      // 柜内提示
      ctx.fillStyle = 'rgba(255,255,255,.88)'; roundRect(ctx, 40, 252, 226, 26, 13); ctx.fill();
      ctx.fillStyle = '#6B6459'; ctx.textAlign = 'center'; ctx.font = '12px sans-serif';
      ctx.fillText('点任意一只梗娃就下爪 · ' + BALANCE.cost + ' 币', 153, 269);

      drawVendor(ctx, g);
      drawBubble(ctx, g);

      // 飘字
      for (var f = 0; f < g.fx.length; f++) {
        var e = g.fx[f];
        ctx.save(); ctx.globalAlpha = clamp(e.life / e.max, 0, 1);
        ctx.fillStyle = e.color; ctx.font = 'bold ' + e.size + 'px sans-serif'; ctx.textAlign = 'center';
        ctx.fillText(e.text, e.x, e.y); ctx.restore();
      }

      // 底部
      ctx.textAlign = 'center'; ctx.fillStyle = '#8A8172'; ctx.font = '12px sans-serif';
      ctx.fillText(g.state === 'idle' ? '对准了再点 · 别赖我' : '爪子忙着呢，稍等～', 212, 664);
      var btns = [
        { x: 12, w: 116, label: '免费领 10–30 币', key: 'gift' },
        { x: 136, w: 106, label: '规则 / 概率', key: 'rules' },
        { x: 250, w: 128, label: g.voiceOn ? '老板说话 · 开' : '老板说话 · 关', key: 'voice' }
      ];
      for (var b = 0; b < btns.length; b++) {
        var t = btns[b];
        ctx.fillStyle = t.key === 'gift' ? '#C6322B' : '#FFFFFF';
        ctx.strokeStyle = t.key === 'gift' ? '#C6322B' : '#DCD3C0'; ctx.lineWidth = 1.5;
        roundRect(ctx, t.x, 674, t.w, 38, 10); ctx.fill(); ctx.stroke();
        ctx.fillStyle = t.key === 'gift' ? '#FFF3D0' : '#5B544A';
        ctx.font = 'bold 13px sans-serif'; ctx.textAlign = 'center';
        ctx.fillText(t.label, t.x + t.w / 2, 698);
      }

      // 规则页（合规：概率、广告、虚拟道具全部明示）
      if (g.showRules) {
        ctx.fillStyle = 'rgba(28,24,20,.72)'; ctx.fillRect(0, 0, W, H);
        ctx.fillStyle = '#FFFDF6'; ctx.strokeStyle = '#DCD3C0'; ctx.lineWidth = 2;
        roundRect(ctx, 24, 166, W - 48, 430, 16); ctx.fill(); ctx.stroke();
        ctx.fillStyle = '#C6322B'; ctx.textAlign = 'center'; ctx.font = 'bold 20px sans-serif';
        ctx.fillText('摊主的话，都写这儿了', W / 2, 202);
        ctx.textAlign = 'left'; ctx.fillStyle = '#3B3630'; ctx.font = '12px sans-serif';
        for (var r = 0; r < RULES.length; r++) ctx.fillText(RULES[r], 42, 234 + r * 25);
        // 三条独立开关：音效（锣鼓+东北短喊）/ 音乐（秧歌 BGM）/ 动效
        // 均不属 RULES 合规文案，只在此处给玩家控制；开=绿底，关=白底。
        panelBtn(ctx, 42, 494, 149, 30,
          '音效 · ' + (g.sfxOn ? '开' : '关'),
          g.sfxOn ? '#3B6D11' : '#FFFFFF',
          g.sfxOn ? '#FFF3D0' : '#5B544A');
        panelBtn(ctx, 199, 494, 149, 30,
          '音乐 · ' + (g.bgmOn ? '开' : '关'),
          g.bgmOn ? '#3B6D11' : '#FFFFFF',
          g.bgmOn ? '#FFF3D0' : '#5B544A');
        panelBtn(ctx, 42, 530, 306, 30,
          '减少动效 · ' + (reduceMotion ? '已开' : '已关'),
          reduceMotion ? '#3B6D11' : '#FFFFFF',
          reduceMotion ? '#FFF3D0' : '#5B544A');
        ctx.textAlign = 'center'; ctx.fillStyle = '#8A8172'; ctx.font = '11px sans-serif';
        ctx.fillText('点面板外关闭', W / 2, 580);
      }
      drawPanels(ctx, g);
      ctx.restore();
    }

    /* ---------------- 输入 ---------------- */
    function tap(x, y) {
      if (G.adBusy) return 'adBusy';
      // v2.7 翻牌演出：前 1.1s 点任意处跳过悬念；之后点卡面不关，只有×/收下关
      if (G.panel === 'reveal') return tapReveal(x, y);
      // v2.7 图鉴面板：点格子看大卡 / 点下载 / 点分享；点卡面与外部都不关
      if (G.panel === 'binder' || G.panel === 'cardDetail') return tapBinder(x, y);
      if (G.showRules) {
        // 三个开关按钮优先拦截（其余任意处关闭，保持原有语义）
        if (y >= 494 && y <= 524) {
          if (x >= 42 && x <= 191) { G.sfxOn = !G.sfxOn; save(); sfx('blip'); return 'sfxToggle'; }
          if (x >= 199 && x <= 348) { G.bgmOn = !G.bgmOn; save(); sfx('blip'); return 'bgmToggle'; }
        }
        if (y >= 530 && y <= 560 && x >= 42 && x <= 348) {
          reduceMotion = !reduceMotion; G.reduceMotion = reduceMotion;
          save(); sfx('blip');
          return 'motion';
        }
        G.showRules = false; return 'closeRules';
      }
      if (G.panel === 'welcome') return claimWelcome();       // 点哪都算领，防卡死
      if (G.panel === 'adResult') { G.panel = null; return 'closeAdResult'; }
      if (G.panel === 'nocoins') {
        if (y >= 346 && y <= 398 && x >= 48 && x <= W - 48) return requestAd();
        if (y >= 408 && y <= 452 && x >= 48 && x <= W - 48) return claimFree();
        G.panel = null; return 'closeNoCoins';               // 可关闭，广告非唯一出口
      }
      if (y >= 674 && y <= 712) {
        if (x >= 12 && x <= 128) return claimFree();
        if (x >= 136 && x <= 242) { G.showRules = true; return 'rules'; }
        if (x >= 250 && x <= 378) { G.voiceOn = !G.voiceOn; return 'voice'; }
        return 'none';
      }
      // v2.6 图鉴入口：顶部状态卡第三格「图鉴 N/8」（x≈256–378, y 100–158）
      if (y >= 100 && y <= 158 && x >= 256 && x <= 378) {
        G.panel = 'binder'; G.binderSel = -1; sfx('blip'); return 'binder';
      }
      if (y >= 180 && y <= 540 && x >= 24 && x <= 366) {
        return startGrab(x, y) ? 'grab' : 'nocoins';
      }
      return 'none';
    }

    /* 翻牌演出的点击（v2.7）：
     * revealT < 1.1s：点任意处跳过悬念，直接翻到正面（revealT=1.1）
     * 正面：点卡面/空白一律不关（防止手一抖卡就没了）；
     *       只有「收下」按钮或右上角 × 才关，下载/分享按钮各自响应。 */
    function tapReveal(x, y) {
      if (G.revealT < 1.1 && !reduceMotion) { G.revealT = 1.1; return 'revealSkip'; }
      if (hitClose(x, y, W - 34, 34)) { G.panel = null; sfx('blip'); return 'revealClose'; }
      // 卡片下方三按钮（y 596–630）：收下 x30–124 / 下载 x133–257 / 分享 x266–360
      if (y >= 596 && y <= 630) {
        if (x >= 30 && x <= 124) { G.panel = null; sfx('blip'); return 'revealClose'; }
        if (x >= 133 && x <= 257) { exportCardRaw(G.revealCard, 'download'); return 'download'; }
        if (x >= 266 && x <= 360) { exportCardRaw(G.revealCard, 'share'); return 'share'; }
      }
      return 'revealTouch';   // 点卡面：只当欣赏，不关闭
    }

    /* 图鉴面板 / 单卡详情点击（v2.7）：
     * 点卡面/面板外一律不关；只有右上角 ×、「返回图鉴」、「返回摊位」才关/退。
     * binder：2×4 卡格点已解锁格进 cardDetail；cardDetail：下载/分享/返回图鉴。 */
    function tapBinder(x, y) {
      if (G.panel === 'cardDetail') {
        if (hitClose(x, y, W - 34, 34)) { G.panel = null; G.revealCard = null; sfx('blip'); return 'closeBinder'; }
        if (y >= 590 && y <= 622) {
          if (x >= 40 && x <= 170) { exportCardRaw(G.revealCard, 'download'); return 'download'; }
          if (x >= 220 && x <= 350) { exportCardRaw(G.revealCard, 'share'); return 'share'; }
        }
        if (y >= 636 && y <= 664) { G.panel = 'binder'; G.revealCard = null; sfx('blip'); return 'backBinder'; }
        return 'cardTouch';   // 点大卡面不关
      }
      if (hitClose(x, y, W - 40, 250)) { G.panel = null; G.revealCard = null; sfx('blip'); return 'closeBinder'; }
      // binder 网格：2 行 4 列，格子 73×140，起始 x=25,y=300，行距 156
      for (var r = 0; r < 2; r++) {
        for (var col = 0; col < 4; col++) {
          var gx = 25 + col * 79, gy = 300 + r * 156;
          if (x >= gx && x <= gx + 73 && y >= gy && y <= gy + 140) {
            var idx = r * 4 + col;
            var pl = PLUSH[idx];
            var card = G.collection[pl.id];
            if (!card) { sfx('blip'); return 'locked'; }
            G.revealCard = card; G.panel = 'cardDetail'; sfx('blip'); return 'cardDetail';
          }
        }
      }
      if (y >= 624 && y <= 658) { G.panel = null; sfx('blip'); return 'closeBinder'; }   // 「返回摊位」
      return 'none';   // 点面板外也不关，避免误触丢失图鉴
    }

    function snapshot() {
      return {
        state: G.state, coins: G.coins, pity: G.pity, plays: G.plays,
        wins: G.wins, misses: G.misses, slips: G.slips, pityHits: G.pityHits,
        got: Object.keys(G.got).length, dolls: G.dolls.length,
        voiceOn: G.voiceOn, sfxOn: G.sfxOn, bgmOn: G.bgmOn,
        showRules: G.showRules, mode: G.mode, miss: G.miss,
        bubble: G.bubble ? G.bubble.text : '', face: G.face,
        panel: G.panel, adBusy: G.adBusy, welcomed: G.welcomed,
        adCount: G.adCount, freeCount: G.freeCount, adResult: G.adResult,
        lastAdCoins: G.lastAdCoins, lastFreeCoins: G.lastFreeCoins,
        // v2.6 典藏卡
        collectionCount: Object.keys(G.collection).length,
        cardsCount: G.cards.length, cardSeq: G.cardSeq,
        revealT: G.revealT, revealCard: G.revealCard
      };
    }

    load();
    makePile();
    if (!G.welcomed) { G.panel = 'welcome'; say('welcome', { dur: 3.4 }); }
    else say('greet', { dur: 3.2 });

    G.update = update; G.draw = draw; G.tap = tap; G.snapshot = snapshot;
    G.startGrab = startGrab; G.say = say; G.save = save; G.makePile = makePile;
    G.onAdResult = function (res) { return settleAd(G.adToken, res); };
    // v2.6：供壳层在离屏 canvas 上绘制单张卡（下载 PNG / 转临时图片分享）。
    // ctx 需已按 scale 设好变换；x/y 为卡中心（逻辑坐标）；scale=卡缩放。
    G.drawCardTo = function (ctx, card, x, y, scale) {
      drawHoloCard(ctx, card, x, y, scale || 1, { holo: true, shine: 0.25 });
    };
    // 测试钩子：只在验证脚本里用，不影响玩法
    G.test = {
      forceMode: function (m) { G.__force = m; },
      setRandom: function (fn) { R = fn; },
      setPity: function (n) { G.pity = n; },
      setCoins: function (n) { G.coins = n; },
      requestAd: requestAd,
      settleAd: settleAd,
      openNoCoins: openNoCoins,
      setPanel: function (p) { G.panel = p; },
      getToken: function () { return G.adToken; },
      nearest: nearest,
      lines: LINE_MAP,
      setReduceMotion: function (v) { reduceMotion = !!v; G.reduceMotion = reduceMotion; return reduceMotion; },
      motionProbe: function () {
        // 动效体检探针：只读，供虚拟运行脚本做回归断言
        return {
          amp: amp(), state: G.state, k: G.claw.k, flash: G.flash,
          squash: G.squash, holdRot: G.holdRot,
          claw: { x: G.claw.x, y: G.claw.y },
          held: G.held ? { x: G.held.x, y: G.held.y } : null
        };
      },
      forceGrab: function (x, y, mode) {
        var old = R;
        R = function () { return mode === 'strong' ? 0 : 0.99; };
        var r = startGrab(x, y);
        R = old;
        return r;
      },
      // v2.6 典藏卡测试钩子
      mintCard: function (dollId) {
        var t = null;
        for (var i = 0; i < PLUSH.length; i++) if (PLUSH[i].id === dollId) t = PLUSH[i];
        return mintCard(t || PLUSH[0]);
      },
      getCards: function () { return G.cards.slice(); },
      getCollection: function () {
        var out = {};
        for (var k in G.collection) if (G.collection.hasOwnProperty(k)) out[k] = G.collection[k];
        return out;
      },
      openBinder: function () { G.panel = 'binder'; G.binderSel = -1; return 'binder'; },
      openReveal: function (card) { G.revealCard = card || G.cards[G.cards.length - 1] || null; G.revealT = 0; G.panel = 'reveal'; return 'reveal'; }
    };
    return G;
  }

  var API = {
    version: '2.7-card-ux',
    W: W, H: H,
    BALANCE: BALANCE,
    PLUSH: PLUSH,
    FALLBACK: FALLBACK,
    RULES: RULES,
    EASE: EASE,
    MOTION: MOTION,
    TIMING: TIMING,
    CARD_FALLBACK: CARD_FALLBACK,
    createGame: createGame
  };
  root.ClawCore = API;
  // 小程序预览壳用 CommonJS require 拿到同一份 API；小游戏壳仍走 globalThis.ClawCore
  if (typeof module !== 'undefined' && module.exports) module.exports = API;
})(typeof globalThis !== 'undefined' ? globalThis
   : (typeof window !== 'undefined' ? window
     : (typeof GameGlobal !== 'undefined' ? GameGlobal
       : (typeof module !== 'undefined' && module.exports ? module.exports : this))));
