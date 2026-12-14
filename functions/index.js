// 몽치바스 푸시 알림 자동 발송
// 새 톡 / 일정 / 공지가 Firestore에 저장되면, 가족 폰으로 알림을 보냅니다.
const { onDocumentCreated, onDocumentUpdated } = require("firebase-functions/v2/firestore");
const { setGlobalOptions } = require("firebase-functions/v2");
const admin = require("firebase-admin");

admin.initializeApp();
setGlobalOptions({ region: "asia-northeast3", maxInstances: 3 }); // 서울 (Firestore와 같은 위치)

const MEMBERS = {
  dad:   { name: "구자천", role: "아빠" },
  mom:   { name: "강미화", role: "엄마" },
  big:   { name: "구정경", role: "큰딸" },
  small: { name: "구현경", role: "작은딸" },
};
const ALL = Object.keys(MEMBERS);
const role = id => (MEMBERS[id] && MEMBERS[id].role) || "가족";

// 받는 사람들의 기기(토큰)로 알림 보내기
async function sendTo(memberIds, data) {
  const ids = memberIds.filter(id => MEMBERS[id]);
  if (!ids.length) return;
  const snap = await admin.firestore().collection("pushTokens").where("member", "in", ids).get();
  if (snap.empty) return;
  const docs = snap.docs;
  const msgs = docs.map(d => ({
    token: d.id,
    data: Object.fromEntries(Object.entries(data).map(([k, v]) => [k, String(v ?? "")])),
    webpush: { headers: { Urgency: "high", TTL: "86400" } },
  }));
  const res = await admin.messaging().sendEach(msgs);
  // 더 이상 쓰지 않는 기기 토큰은 정리
  const dead = [];
  res.responses.forEach((r, i) => {
    const code = r.error && r.error.code;
    if (code === "messaging/registration-token-not-registered" || code === "messaging/invalid-registration-token") dead.push(docs[i].ref.delete());
  });
  await Promise.all(dead);
}

const cut = (s, n = 80) => { s = String(s || ""); return s.length > n ? s.slice(0, n) + "…" : s; };

// 1) 새 톡 (단톡방 / 1:1, 사진, 투표)
exports.notifyMessage = onDocumentCreated("messages/{id}", async event => {
  const m = event.data && event.data.data(); if (!m) return;
  const room = m.room || "family";
  const to = room === "family" ? ALL.filter(id => id !== m.author)
                               : room.split("_").filter(id => id !== m.author);
  const what = m.type === "image" ? "📷 사진을 보냈어요"
             : m.type === "poll"  ? "🗳 투표: " + cut(m.text, 60)
             : cut(m.text);
  const data = m.type === "move"
    ? { title: "📍 이동 알림", body: m.text }
    : room === "family"
    ? { title: "💬 가족 단톡방", body: `${role(m.author)}: ${what}` }
    : { title: `💬 ${role(m.author)}`, body: what };
  await sendTo(to, { ...data, room, tag: "room-" + room });
});

// 2) 새 일정
exports.notifySchedule = onDocumentCreated("schedules/{id}", async event => {
  const s = event.data && event.data.data(); if (!s) return;
  const [, mm, dd] = String(s.date || "").split("-");
  const when = (mm ? `${+mm}/${+dd}` : "") + (s.start ? ` ${s.start}` : "");
  await sendTo(ALL.filter(id => id !== s.author), {
    title: "📅 새 일정",
    body: `${when} ${cut(s.title, 40)} · ${role(s.author)}`.trim(),
    page: "cal", tag: "schedule-" + event.params.id,
  });
});

// 3) 새 공지
exports.notifyNotice = onDocumentCreated("notices/{id}", async event => {
  const n = event.data && event.data.data(); if (!n) return;
  await sendTo(ALL.filter(id => id !== n.author), {
    title: "📢 새 공지 · " + role(n.author),
    body: cut(n.title, 60),
    page: "notice", tag: "notice-" + event.params.id,
  });
});

// 4) 출발·도착 알림 받기 (휴대폰 자동화가 여는 주소)
//    예) .../move?who=dad&key=개인키&ev=start&place=회사&eta=50
const { onRequest } = require("firebase-functions/v2/https");
exports.move = onRequest({ cors: true }, async (req, res) => {
  const q = { ...req.query, ...(typeof req.body === "object" ? req.body : {}) };
  const who = String(q.who || ""), key = String(q.key || ""), ev = String(q.ev || "start");
  const place = cut(q.place || "", 20), eta = Math.max(0, Math.min(600, parseInt(q.eta, 10) || 0));
  if (!MEMBERS[who] || !key) { res.status(400).send("잘못된 주소예요"); return; }
  const db = admin.firestore();
  const k = await db.collection("moveKeys").doc(who).get();
  if (!k.exists || k.data().key !== key) { res.status(403).send("개인 키가 맞지 않아요"); return; }
  // 같은 알림이 짧은 시간에 여러 번 오는 것 막기 (3분)
  const last = k.data()["last_" + ev] || 0;
  if (Date.now() - last < 3 * 60 * 1000) { res.send("OK (중복 무시)"); return; }
  await k.ref.update({ ["last_" + ev]: Date.now() });
  const r = role(who);
  const text = ev === "arrive"
    ? `🏠 ${r} ${place || "도착지"} 도착${eta ? ` · 약 ${eta}분 후 집에 와요` : " · 곧 집에 와요"}`
    : `🚶 ${r} ${place || "출발지"} 출발${eta ? ` · 약 ${eta}분 후 도착` : ""}`;
  await db.collection("messages").add({ author: who, room: "family", type: "move", ev, place, eta, text,
    createdAt: admin.firestore.FieldValue.serverTimestamp() });
  res.send("OK");
});

// ===== 영수증 읽기 =====
// 앱에서 영수증 사진을 올리면(receipts 문서 생성, status: "reading"),
// 구글 Cloud Vision 글자 인식으로 읽어서 가게·날짜·품목·금액·합계를 채워 넣습니다.
// (구글 클라우드에서 "Cloud Vision API" 사용 설정 필요, 매달 1,000장까지 무료)
const SKIP = /(합\s*계|총\s*액|총\s*금|소\s*계|부\s*가\s*세|과\s*세|면\s*세|세\s*액|공급\s*가|카\s*드|결\s*제|받을|거스름|거스름돈|현\s*금|포인트|승\s*인|할\s*인|쿠\s*폰|사업자|전\s*화|TEL|tel|주\s*소|대\s*표|영수증|단\s*가|수\s*량|금\s*액|상품명|품\s*명|일\s*시|번\s*호|가맹|매\s*출|잔\s*액|적\s*립|회\s*원|교환|환불|POS|pos|계산원|캐셔|담당|신용|체크|일시불|할부|면세물품|과세물품|부가가치|감사합니다|www|http)/;
const TOTAL = /(결\s*제\s*금\s*액|받을\s*금\s*액|청구\s*금\s*액|총\s*결\s*제|합\s*계\s*금\s*액|판매\s*합\s*계|총\s*합\s*계|합\s*계|총\s*액|총\s*금\s*액)/;
const MONEY = /-?\d{1,3}(?:[,.]\d{3})+|\d{3,7}/g;

// 글자 조각(단어)들을 위치(y)로 묶어 한 줄씩 만듦 → 표 모양 영수증도 "품목 … 금액" 한 줄이 됨
function buildLines(words) {
  // 사진이 옆으로 돌아가거나 기울어져 찍혀도 되도록: 글자들의 기울기(중간값)만큼 되돌려 똑바로 세운 뒤 줄을 묶음
  const angs = words.map(w => { const v = (w.boundingPoly && w.boundingPoly.vertices) || [];
    return v.length >= 2 ? Math.atan2((v[1].y || 0) - (v[0].y || 0), (v[1].x || 0) - (v[0].x || 0)) : null; })
    .filter(a => a !== null && isFinite(a));
  let th = 0;
  if (angs.length) {
    // 각도 평균은 원 위에서 구함 (−180°/180° 경계 문제 방지), 그다음 큰 방향 근처 값들의 중간값으로 다듬기
    const sx = angs.reduce((a, t) => a + Math.cos(t), 0), sy = angs.reduce((a, t) => a + Math.sin(t), 0);
    const mean = Math.atan2(sy, sx);
    const near = angs.map(t => { let d = t - mean; while (d > Math.PI) d -= 2 * Math.PI; while (d < -Math.PI) d += 2 * Math.PI; return d; })
      .filter(d => Math.abs(d) < 0.35).sort((a, b) => a - b);
    th = mean + (near.length ? near[Math.floor(near.length / 2)] : 0);
  }
  const c = Math.cos(th), sn = Math.sin(th);
  const rot = p => ({ x: (p.x || 0) * c + (p.y || 0) * sn, y: -(p.x || 0) * sn + (p.y || 0) * c });
  const ws = words.map(w => {
    const v = ((w.boundingPoly && w.boundingPoly.vertices) || []).map(rot);
    const xs = v.map(p => p.x), ys = v.map(p => p.y);
    const top = Math.min(...ys), bot = Math.max(...ys);
    return { t: w.description, x: Math.min(...xs), yc: (top + bot) / 2, h: Math.max(1, bot - top) };
  }).filter(w => w.t && isFinite(w.yc));
  if (!ws.length) return [];
  const hs = ws.map(w => w.h).sort((a, b) => a - b), mh = hs[Math.floor(hs.length / 2)] || 10;
  ws.sort((a, b) => a.yc - b.yc);
  const rows = [];
  for (const w of ws) {
    const r = rows[rows.length - 1];
    if (r && Math.abs(w.yc - r.yc) < mh * 0.55) { r.ws.push(w); r.yc = (r.yc * (r.ws.length - 1) + w.yc) / r.ws.length; }
    else rows.push({ yc: w.yc, ws: [w] });
  }
  return rows.map(r => r.ws.sort((a, b) => a.x - b.x).map(w => w.t).join(" ").replace(/\s+([,.])\s*/g, "$1"));
}
const toNum = s => +String(s).replace(/[,.](?=\d{3}\b)/g, "").replace(/[^\d-]/g, "") || 0;

function parseReceipt(lines) {
  // 바코드(88로 시작 13자리)가 띄어져 읽히거나 뒤 금액에 붙어 읽힌 경우 바로잡기
  //  "88 01043015608" → "8801043015608",  "88010430156081,000" → "8801043015608 1,000"
  lines = lines.map(l => l.replace(/\b88\s+(\d{11})\b/g, "88$1").replace(/\b(88\d{11})(\d{1,3}(?:,\d{3})+)\b/g, "$1 $2"));
  // 상품 번호(NO) 바로잡기: "O08"·"0O8" → "008",  "008돼지" → "008 돼지"
  lines = lines.map(l => l.trim()
    .replace(/^([0-9OoD]{3})(?=[\s가-힣\[(])/, m => /\d/.test(m) ? m.replace(/[OoD]/g, "0") : m)
    .replace(/^(\d{3})(?=[가-힣\[(A-Za-z])/, "$1 "));
  const out = { store: "", date: "", items: [], total: 0 };
  // 날짜
  for (const l of lines) {
    let m = l.match(/(20\d{2})\s*[.\-\/년]\s*(\d{1,2})\s*[.\-\/월]\s*(\d{1,2})/);
    if (!m) { const k = l.match(/\b(\d{2})[.\-\/](\d{2})[.\-\/](\d{2})\b/); if (k && +k[2] <= 12 && +k[3] <= 31) m = [0, "20" + k[1], k[2], k[3]]; }
    if (m && +m[2] >= 1 && +m[2] <= 12 && +m[3] >= 1 && +m[3] <= 31) { out.date = `${m[1]}-${String(m[2]).padStart(2, "0")}-${String(m[3]).padStart(2, "0")}`; break; }
  }
  // 가게 이름: 위쪽 몇 줄 중 한글이 들어간 첫 줄
  for (const l of lines.slice(0, 6)) {
    const t = l.replace(/[\[\]()*#<>]/g, " ").trim();
    if (/[가-힣]{2,}/.test(t) && !SKIP.test(t) && !/\d{3,}/.test(t)) { out.store = t.slice(0, 30); break; }
  }
  // 합계 (결제금액 > 합계 순으로 우선)
  let totalIdx = -1, best = 99;
  lines.forEach((l, i) => {
    const m = l.match(TOTAL); if (!m) return;
    const nums = l.match(MONEY); if (!nums) return;
    const rank = /결\s*제|받을|청구/.test(m[0]) ? 0 : /합\s*계\s*금|판매\s*합|총\s*합/.test(m[0]) ? 1 : 2;
    const v = toNum(nums[nums.length - 1]);
    if (v > 0 && rank <= best) { best = rank; out.total = v; if (totalIdx < 0) totalIdx = i; }
  });
  // 품목: (표 머리줄 "상품명/단가/금액" 다음부터) 합계 줄 전까지, "이름 … 금액" 모양의 줄
  const NO = /^(\d{1,3})[.)]?\s+(?=[^\s\d])/;
  // NO 붙은 줄이 많으면(NO 방식 영수증) 사진 순서와 상관없이 전체에서 NO 줄을 찾음 → 합계 줄 아래도 읽음
  const useNo = lines.filter(l => NO.test(l.trim()) && /[가-힣A-Za-z]/.test(l)).length >= 2;
  const end = useNo ? lines.length : (totalIdx >= 0 ? totalIdx : lines.length);
  const head = useNo ? -1 : lines.findIndex((l, i) => i < end && /(상\s*품\s*명|품\s*명|품\s*목)/.test(l) && /(금\s*액|단\s*가|수\s*량)/.test(l));
  const isNum = t => /^-?\d{1,3}(?:[,.]\d{3})+$|^-?\d+$/.test(t);
  const isDateLine = l => /(20\d{2}|\b\d{2})[.\-\/]\d{1,2}[.\-\/]\d{1,2}|\d{1,2}:\d{2}/.test(l);
  // 줄에서 숫자 조각만 (맨 앞 상품번호·바코드 제외)
  const numToks = l => { const tk = l.trim().split(/\s+/); if (tk.length > 1 && /^\d{1,4}$/.test(tk[0]) && /[가-힣A-Za-z]/.test(l)) tk.shift();
    return tk.filter(t => isNum(t) && !/^\d{8,}$/.test(t)); };
  // 금액 정하기: "단가 수량 금액" 이면 금액, 수량과 금액이 붙어서 읽힌 경우(예: 1 + 2,980 → 12,980)는 떼어 냄
  const isQty = (t, v) => !/[,.]/.test(t) && v >= 1 && v <= 99;
  function amountOf(toks) {
    const v = toks.map(toNum), n = v.length;
    if (!n) return null;
    const unmerge = (U, X) => { // X가 "수량+금액"이 붙은 숫자인지 확인
      const sx = String(X);
      for (let q = 1; q <= 99; q++) { const qs = String(q); if (sx.length > qs.length && sx.startsWith(qs) && +sx.slice(qs.length) === U * q) return { price: U * q, qty: q, unit: U }; }
      return null; };
    // 무게로 파는 상품: "단가 0.700 금액" (수량 자리에 소수) → 단가×무게 ≈ 금액이면 그대로
    if (n >= 3 && /^\d{1,2}\.\d{1,3}$/.test(toks[n - 2])) {
      const U = v[n - 3], q = parseFloat(toks[n - 2]), A = v[n - 1];
      if (U >= 100 && q > 0 && Math.abs(U * q - A) <= Math.max(20, A * 0.03)) return { price: A, qty: q, unit: U };
    }
    if (n >= 3 && isQty(toks[n - 2], v[n - 2]) && v[n - 3] >= 100) {
      const U = v[n - 3], Q = v[n - 2], A = v[n - 1];
      if (A === U * Q || A < U * Q) return { price: A, qty: Q, unit: U };  // 정상 또는 할인된 실제 금액
      const m = unmerge(U * Q, A) || unmerge(U, A);
      if (m) return { price: U * Q, qty: Q, unit: U };
      return { price: A > U * Q * 1.5 ? U * Q : A, qty: Q, unit: U };
    }
    if (n >= 2 && v[n - 2] >= 100 && !isQty(toks[n - 1], v[n - 1])) {   // "단가 [수량+금액]" 두 조각
      const U = v[n - 2], X = v[n - 1];
      if (X === U) return { price: U, qty: 1, unit: U };
      const m = unmerge(U, X); if (m) return m;
      return { price: X, qty: 0 };
    }
    if (n >= 2 && isQty(toks[n - 2], v[n - 2]) && v[n - 1] >= 100) return { price: v[n - 1], qty: v[n - 2] }; // "수량 금액"
    const last = [...v].reverse().find(x => x >= 100);
    return last ? { price: last, qty: 0 } : null;
  }
  // 실제 구매 금액(실구매·실결제·할인후 등) 줄이 있으면 그 금액이 진짜 금액
  const REAL = /(실\s*구\s*매|실\s*제\s*구\s*매|실\s*결\s*제|실\s*판\s*매|실\s*금\s*액|할\s*인\s*후|최\s*종\s*금)/;
  const DISC = /(할\s*인|쿠\s*폰|에누리|행사)/;
  // NO(상품 번호)가 붙은 줄이 2줄 이상이면, NO 있는 줄만 상품으로 읽고 NO 순서대로 정리
  const seen = new Set();
  let lastLine = -9;
  for (let i = head >= 0 ? head + 1 : 0; i < end; i++) {
    let l = lines[i].trim();
    const last = out.items[out.items.length - 1];
    if (last && REAL.test(l) && !/[총합]/.test(l)) { const t = numToks(l).map(toNum).filter(x => x >= 100); if (t.length) { last.price = t[t.length - 1]; continue; } }
    if (last && i === lastLine + 1 && DISC.test(l) && !/[총합]/.test(l)) {         // 상품 바로 아래 할인 줄 → 그 상품에서 빼기
      const t = numToks(l).map(toNum).filter(x => x !== 0); if (t.length) { const d = Math.abs(t[t.length - 1]); if (d < last.price) last.price -= d; lastLine = i; continue; } }
    if (SKIP.test(l) || isDateLine(l)) continue;
    let nm = l.match(NO);
    if (useNo && !nm) {
      // NO를 못 읽은 상품 살리기: 글자 줄 바로 다음에 "코드 단가 수량 금액" 숫자 줄이 있으면 → 앞 번호 + 1 로 상품 추가
      const nx = i + 1 < end ? lines[i + 1].trim() : "";
      if (/[가-힣]{2,}/.test(l) && !numToks(l).some(t => toNum(t) >= 100 && /,/.test(t)) && /^\d{5,13}\s/.test(nx) && numToks(nx).filter(t => toNum(t) >= 100).length >= 2) {
        const prevNo = out.items.length ? out.items[out.items.length - 1].no : 0;
        l = String(prevNo + 1).padStart(3, "0") + " " + l.replace(/^[^\s가-힣]{1,3}\s+(?=[가-힣])/, "");
      } else continue;                                                  // NO 없는 줄은 상품이 아님
      nm = l.match(NO);
    }
    let toks = numToks(l), nameFromAll = false;
    const plain = x => x && !NO.test(x.trim()) && !SKIP.test(x) && !REAL.test(x) && !DISC.test(x) && !isDateLine(x);
    const numsOnly = x => plain(x) && !/[가-힣A-Za-z]{2,}/.test(x.replace(/\b\d+(g|kg|ml|l|L|G|KG|ML)\b/g, "")) && numToks(x).some(t => toNum(t) >= 100);
    // 상품명이 길어서 다음 줄로 넘어간 경우 → 이름 이어 붙이기 (숫자 줄이 나오기 전까지, 최대 2줄)
    if (useNo) for (let k = 0; k < 2 && i + 1 < end; k++) {
      const nx = lines[i + 1].trim();
      if (plain(nx) && /[가-힣A-Za-z]{2,}/.test(nx) && !numToks(nx).some(t => toNum(t) >= 100 && /,/.test(t)) && !numsOnly(nx)) { l = l + " " + nx; i++; } else break;
    }
    // 바로 아래가 숫자만 있는 줄(바코드·단가·수량·금액)이면 → 금액은 그 줄에서만 읽고, 위 줄의 숫자(350g 등)는 상품명으로
    if (i + 1 < end && numsOnly(lines[i + 1].trim())) { const nl = lines[i + 1].trim(); toks = numToks(nl); l = l + " " + nl; i++; nameFromAll = l.length - nl.length - 1; }
    const am = amountOf(toks);
    if (!am || am.price <= 0 || am.price > 5000000) continue;
    const tk = l.split(/\s+/); const no = nm ? +nm[1] : 0; if (nm || (tk.length > 1 && /^\d{1,4}$/.test(tk[0]))) tk.shift();
    // 상품명 = 앞에서부터 숫자만 있는 조각(단가·수량·금액·바코드)이 나오기 전까지 (1L, 30구 같은 건 이름에 포함)
    const nameTk = [];
    if (nameFromAll !== false) { const np = l.slice(0, nameFromAll).trim().split(/\s+/); if (nm || /^\d{1,4}$/.test(np[0])) np.shift(); nameTk.push(...np.filter(t => !/^\d{8,}$/.test(t))); }
    else for (const t of tk) { if (isNum(t) || /^\d{8,}$/.test(t)) break; nameTk.push(t); }
    let name = nameTk.join(" ").replace(/^[\s*#\-.·]+|[\s*#\-.·]+$/g, "").trim();
    let qty = am.qty;
    const tail = name.match(/\s*[,.]\s*(\d{1,2})$/);                 // "목살(국내산),1" → 이름 끝에 붙은 수량 떼기
    if (tail) { name = name.slice(0, tail.index).trim(); if (!qty) qty = +tail[1]; }
    name = name.replace(/\s*([()\[\]\/])\s*/g, (m, c) => c === "(" || c === "[" ? " " + c : c === "/" ? " / " : c + " ").replace(/\s{2,}/g, " ").trim();
    if (!/[가-힣A-Za-z]/.test(name) || name.length > 40) continue;
    if (no && seen.has(no)) continue;                                   // 나눠 찍어 겹친 상품은 한 번만
    if (no) seen.add(no);
    qty = qty || 1;
    // 원산지·빈 칸 정리: "(국내산)", "/ 국내산", "/ /" 같은 것 빼기
    name = name.replace(/\(\s*(국내산|국산|수입산|외국산|원산지[^)]*)\s*\)/g, " ").split("/").map(x => x.trim())
      .filter(x => x && !/^(국내산|국산|수입산|외국산|[A-Z]|원산지.*)$/.test(x)).join(" / ").replace(/\s{2,}/g, " ").trim() || name;
    out.items.push({ no: no || out.items.length + 1, name, raw: name, unit: am.unit || Math.round(am.price / qty), qty, price: am.price });
    lastLine = i;
    if (out.items.length >= 120) break;
  }
  if (useNo) out.items.sort((a, b) => a.no - b.no);
  // 합계 = 영수증에 찍힌 합계가 아니라, 읽어 온 상품 금액들을 실제로 더한 값
  out.receiptTotal = out.total;
  out.total = out.items.reduce((a, b) => a + (b.price || 0), 0);
  return out;
}

// 사진 한 장 → 글자 줄 목록
async function ocrLines(path, token) {
  const [buf] = await admin.storage().bucket().file(path).download();
  const res = await fetch("https://vision.googleapis.com/v1/images:annotate", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ requests: [{ image: { content: buf.toString("base64") },
      features: [{ type: "DOCUMENT_TEXT_DETECTION" }], imageContext: { languageHints: ["ko", "en"] } }] }),
  });
  const j = await res.json();
  if (!res.ok || (j.responses && j.responses[0] && j.responses[0].error)) throw new Error(JSON.stringify(j.error || j.responses[0].error).slice(0, 300));
  const ann = (j.responses && j.responses[0] && j.responses[0].textAnnotations) || [];
  return buildLines(ann.slice(1));
}
// 긴 영수증을 나눠 찍으면 겹치는 부분이 생김 → 앞 사진 끝줄과 다음 사진 첫줄이 같으면 한 번만
const norm = l => l.replace(/\s+/g, "");
function stitch(pages) {
  let out = [];
  for (const lines of pages) {
    let ov = 0;
    for (let k = Math.min(12, out.length, lines.length); k > 0; k--) {
      const a = out.slice(out.length - k).map(norm), b = lines.slice(0, k).map(norm);
      if (a.every((x, i) => x === b[i])) { ov = k; break; }
    }
    out = out.concat(lines.slice(ov));
  }
  return out;
}
// 영수증 문서의 모든 사진을 읽어서 결과를 저장 (읽는 사이 사진이 더 추가되면 한 번 더)
async function processReceipt(docRef) {
  for (let round = 0; round < 3; round++) {
    const r = (await docRef.get()).data();
    if (!r || r.status !== "reading") return;
    const pages = (r.pages && r.pages.length ? r.pages : [{ path: r.imagePath }]).filter(p => p && p.path);
    if (!pages.length) return;
    try {
      const { access_token } = await admin.credential.applicationDefault().getAccessToken();
      const all = [];
      for (const p of pages) all.push(await ocrLines(p.path, access_token));
      // 사진을 고른 순서가 뒤바뀌어도 되도록: 각 사진에서 가장 작은 NO 순서로 정렬 (합계 있는 사진은 뒤로)
      const minNo = ls => { const ns = ls.map(l => (l.trim().match(/^(\d{1,3})[.)]?\s+(?=[^\s\d])/) || [])[1]).filter(Boolean).map(Number); return ns.length >= 2 ? Math.min(...ns) : 9999; };
      const ordered = all.map((ls, i) => ({ ls, i, k: minNo(ls) })).sort((a, b) => a.k - b.k || a.i - b.i).map(x => x.ls);
      const lines = stitch(ordered), p = parseReceipt(lines);
      // 가족이 예전에 고친 상품명 기억 → 같은 상품이면 고친 이름으로 (receiptNames: 원래이름 → 고친이름)
      try { const nm = {}; (await admin.firestore().collection("receiptNames").get()).forEach(d => { const x = d.data(); if (x.from && x.to) nm[x.from.replace(/\s+/g, "")] = x.to; });
        p.items.forEach(it => { const t = nm[it.raw.replace(/\s+/g, "")]; if (t) it.name = t; }); } catch (e) { console.error("상품명 기억 불러오기 실패", e); }
      const now = (await docRef.get()).data() || {};
      const nowCount = (now.pages && now.pages.length) || 1;
      await docRef.update({ status: nowCount > pages.length ? "reading" : "read", store: p.store || r.store || "", items: p.items, total: p.total, receiptTotal: p.receiptTotal || 0,
        ...(p.date ? { date: p.date } : {}), readPages: pages.length, rawText: lines.join("\n").slice(0, 8000) });
      if (nowCount <= pages.length) return;
    } catch (e) {
      console.error("영수증 읽기 실패", e);
      await docRef.update({ status: "failed", error: String(e.message || e).slice(0, 300) }).catch(() => {});
      return;
    }
  }
}
exports.readReceipt = onDocumentCreated({ document: "receipts/{id}", timeoutSeconds: 120, memory: "512MiB" }, async event => {
  const r = event.data && event.data.data();
  if (!r || r.status !== "reading") return;
  await processReceipt(event.data.ref);
});
// 이어서 찍은 사진이 추가되면(status가 다시 "reading"이 되면) 전체를 다시 읽음
exports.rereadReceipt = onDocumentUpdated({ document: "receipts/{id}", timeoutSeconds: 120, memory: "512MiB" }, async event => {
  const b = event.data.before.data() || {}, a = event.data.after.data() || {};
  if (a.status !== "reading" || b.status === "reading") return;
  await processReceipt(event.data.after.ref);
});
