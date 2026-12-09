// 몽치바스 푸시 알림 자동 발송
// 새 톡 / 일정 / 공지가 Firestore에 저장되면, 가족 폰으로 알림을 보냅니다.
const { onDocumentCreated } = require("firebase-functions/v2/firestore");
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
