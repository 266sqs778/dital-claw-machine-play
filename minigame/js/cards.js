/* =========================================================================
 * 典藏全息卡 · 配置与数据层（唯一真源）
 * -------------------------------------------------------------------------
 * 纯数据，不引用 document / window / wx / canvas。
 * 浏览器预览版 / 微信小游戏 / 小程序预览壳共用本文件。
 *
 * 设计（v2.6）：
 *   1. 抓到娃娃时「每次现场判档」，五档稀有度 closed 区间抽样：
 *      普通 58% / 稀有 26% / 全息 11% / 超稀 4% / 隐藏 1%。
 *      同一只娃娃也能出不同稀有度，重复抓同一只仍有惊喜。
 *   2. 每张卡 = 娃娃种类(PLUSH id) + 稀有度 + 闪膜变体 + 唯一编号 + 获得时间。
 *      玩家存档里按「id 累加计数」，图鉴按 8 种娃娃 × 各自最好稀有度展示。
 *   3. 卡面视觉走「暖色可爱适配版」：保留参考页的彩虹流光 / 闪粉 / 清漆高光
 *      / 哑光铭牌 / 稀有度宝石，但配色跟地摊游戏的米白暖黄红一致。
 * ========================================================================= */
(function (root) {
  'use strict';

  /* ---------- 五档稀有度：rank 越大越稀有，概率累计 100% ----------
   * a / b 是全息流光的两个主色，gem 是铭牌宝石色，label 中文短标。 */
  var RARITY = [
    { key: 'common', label: '普通', mark: '◆', rank: 1, pct: 58,
      a: '#E8C9A0', b: '#C9A87A', gem: '#8A8172', glow: 'rgba(138,129,114,.35)' },
    { key: 'rare',   label: '稀有', mark: '◆◆', rank: 2, pct: 26,
      a: '#7C6BFF', b: '#A99BFF', gem: '#6C5CE7', glow: 'rgba(124,107,255,.45)' },
    { key: 'holo',   label: '全息', mark: '◆◆◆', rank: 3, pct: 11,
      a: '#3AD8FF', b: '#7FE9FF', gem: '#1FA8C9', glow: 'rgba(58,216,255,.5)' },
    { key: 'ultra',  label: '超稀', mark: '★★★', rank: 4, pct: 4,
      a: '#FFBE2E', b: '#FFE08A', gem: '#D18B00', glow: 'rgba(255,190,46,.55)' },
    { key: 'secret', label: '隐藏', mark: '✦✦✦', rank: 5, pct: 1,
      a: '#FF5CD6', b: '#FFA6EA', gem: '#D62BA8', glow: 'rgba(255,92,214,.6)' }
  ];

  /* ---------- 闪膜变体：判档后额外 22% 概率带闪膜（参考站 foilVariant） ----------
   * 只影响卡面流光的走向和星尘密度，不改变稀有度。 */
  var FOILS = [
    { key: 'prism', label: '棱镜', angle: 112 },
    { key: 'aurora', label: '极光', angle: 135 },
    { key: 'sunset', label: '落日', angle: 75 }
  ];

  /* ---------- 8 款娃娃的典藏卡文案（与 core.js PLUSH 的 id 一一对应） ----------
   * title: 卡名；tag: 属性标签；trait: 性格描述；no: 图鉴编号。
   * 卡面复用 core.drawPlush 画立绘，因此不需要图片资源。 */
  var CARD_INFO = {
    tang: { no: '001', title: '躺平猫', tag: '摆烂系', trait: '本喵只想躺着，别喊我起来' },
    gan:  { no: '002', title: '干饭狗', tag: '吃货系', trait: '干饭才是头等大事' },
    ning: { no: '003', title: '柠檬猫', tag: '酸系',   trait: '我酸了酸了，柠檬精本精' },
    zao:  { no: '004', title: '暴躁狗', tag: '暴躁系', trait: '再碰我试试？脾气不太好' },
    lan:  { no: '005', title: '摆烂蛙', tag: '佛系',   trait: '努力是不可能努力的' },
    juan: { no: '006', title: '卷王鼠', tag: '内卷系', trait: '你卷不过我的，别挣扎了' },
    emo:  { no: '007', title: 'emo企鹅', tag: '深夜系', trait: '网抑云时间到，先哭为敬' },
    bao:  { no: '008', title: '暴富猫', tag: '财运系', trait: '今日宜暴富，财神是我亲戚' }
  };

  /* ---------- 判档：把 [0,1) 的随机源映射到稀有度（闭区间安全） ----------
   * 用注入的 R() 保证可复现测试；累计概率 58/84/95/99/100。 */
  function rollRarity(rnd) {
    var x = (typeof rnd === 'function' ? rnd() : Math.random());
    if (x < 0) x = 0; else if (x >= 1) x = 0.999999;
    var acc = 0;
    for (var i = 0; i < RARITY.length; i++) {
      acc += RARITY[i].pct / 100;
      if (x < acc + 1e-9) return RARITY[i];
    }
    return RARITY[RARITY.length - 1];
  }

  function rollFoil(rnd) {
    var x = (typeof rnd === 'function' ? rnd() : Math.random());
    if (x >= 0.22) return null;
    return FOILS[Math.floor(((typeof rnd === 'function' ? rnd() : Math.random()) % 1) * FOILS.length) % FOILS.length];
  }

  function infoFor(dollId) {
    return CARD_INFO[dollId] || CARD_INFO.tang;
  }

  function rarityByKey(key) {
    for (var i = 0; i < RARITY.length; i++) if (RARITY[i].key === key) return RARITY[i];
    return RARITY[0];
  }

  var API = {
    version: '1.0',
    RARITY: RARITY,
    FOILS: FOILS,
    CARD_INFO: CARD_INFO,
    rollRarity: rollRarity,
    rollFoil: rollFoil,
    infoFor: infoFor,
    rarityByKey: rarityByKey
  };
  root.ClawCards = API;
  if (typeof module !== 'undefined' && module.exports) module.exports = API;
})(typeof globalThis !== 'undefined' ? globalThis
   : (typeof window !== 'undefined' ? window
     : (typeof GameGlobal !== 'undefined' ? GameGlobal : this)));
