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
  const data = room === "family"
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
