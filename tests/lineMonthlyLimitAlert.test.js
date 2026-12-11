/**
 * Monitor LINE 429 monthly limit → Telegram (11 ธ.ค. 2026)
 *  - จับเฉพาะ status 429 + ข้อความ "monthly limit" (429 rate limit ธรรมดา / error อื่น = ไม่แจ้ง)
 *  - แจ้งครั้งเดียวต่อ 6 ชม. (in-process + redis marker ข้ามโปรเซส) · ส่งล้ม = ลองใหม่หลัง 10 นาที ไม่ใช่ทุก error
 *  - ยังไม่ตั้งค่า Telegram = ข้าม ไม่ยิง network ไม่แตะ redis · ไม่ throw ทุกกรณี
 *  - logLineTransportError ต่อสายเข้า monitor และไม่ throw / ไม่เปลี่ยน log เดิม
 */
import test from "node:test";
import assert from "node:assert/strict";
for (const [k, v] of Object.entries({ SUPABASE_URL: "http://127.0.0.1:9", LOCAL_POSTGREST_URL: "http://127.0.0.1:9", LOCAL_POSTGREST_ANON_KEY: "x", LOCAL_POSTGREST_SERVICE_KEY: "x", SUPABASE_SERVICE_ROLE_KEY: "x", OPENAI_API_KEY: "sk-test", CHANNEL_ACCESS_TOKEN: "t", CHANNEL_SECRET: "s", GEMINI_API_KEY: "g", REDIS_URL: "" })) process.env[k] = v;
// โปรเซสเทสต์ต้องไม่มีปลายทาง Telegram จริง (เทสต์ที่ต้องการปลายทางส่ง deps.env เอง)
delete process.env.ADMIN_ALERT_TELEGRAM_CHAT_ID; delete process.env.ADMIN_ALERT_TELEGRAM_BOT_TOKEN; delete process.env.TELEGRAM_BOT_TOKEN;
globalThis.fetch = async () => { throw new Error("external network forbidden"); };
const M = await import("../src/services/lineMonthlyLimitAlert.service.js");
const L = await import("../src/utils/lineErrorLog.util.js");

const ENV = { APP_ENV: "staging", ADMIN_ALERT_TELEGRAM_CHAT_ID: "-1001000000000001", TELEGRAM_BOT_TOKEN: "123456:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" };
const redisFake = () => { const m = new Map(); return { m, getValue: async (k) => m.get(k) ?? null, setValueWithTtl: async (k, v, ttl) => { m.set(k, String(v)); m.set(`${k}#ttl`, ttl); } }; };
const fetchFake = (plan) => { const calls = []; let i = 0; const f = async (url, init) => { calls.push({ url: String(url).replace(/bot[^/]+/, "bot<token>"), body: JSON.parse(init.body) }); const step = plan[Math.min(i, plan.length - 1)]; i++; if (step === "net") throw new Error("ECONNRESET"); if (typeof step === "number" && step >= 400) return { ok: false, status: step, json: async () => ({}) }; return { ok: true, status: 200, json: async () => ({ ok: true }) }; }; f.calls = calls; return f; };
const dbFake = ({ enqueueError = null } = {}) => { const rows = []; return { rows, rpc: async (fn, args) => { if (fn !== "admin_alert_outbox_enqueue") return { error: { message: "unexpected rpc " + fn } }; if (enqueueError) return { error: enqueueError }; rows.push(args); return { data: { queued: true, id: rows.length } }; } }; };

/** รูป error จริงจาก @line/bot-sdk (HTTPError: statusCode + originalError.response.data) — ตรงกับ log prod 11 ธ.ค. */
const monthlyLimitErr = () => Object.assign(new Error("Request failed with status code 429"), { statusCode: 429, statusMessage: "Too Many Requests", originalError: { response: { status: 429, data: { message: "You have reached your monthly limit." } } } });
const rateLimitErr = () => Object.assign(new Error("Request failed with status code 429"), { statusCode: 429, statusMessage: "Too Many Requests", originalError: { response: { status: 429, data: { message: "The API rate limit has been exceeded. Try again later." } } } });
const MONTHLY = L.serializeLineErrorSafe(monthlyLimitErr());

test("ตรวจจับ: เฉพาะ 429 + 'monthly limit' — rate limit ธรรมดา / status อื่น / ค่าว่าง = ไม่ใช่", () => {
  assert.equal(M.isLineMonthlyLimitError(MONTHLY), true);
  assert.equal(M.isLineMonthlyLimitError({ status: 429, responseData: "You have reached your monthly limit." }), true, "body เป็น string");
  assert.equal(M.isLineMonthlyLimitError({ status: 429, responseData: { message: "you have reached your MONTHLY LIMIT." } }), true, "ไม่สนตัวพิมพ์");
  assert.equal(M.isLineMonthlyLimitError(L.serializeLineErrorSafe(rateLimitErr())), false, "429 rate limit ชั่วคราวไม่ใช่โควตาหมด");
  assert.equal(M.isLineMonthlyLimitError({ status: 400, lineApiMessage: "You have reached your monthly limit." }), false);
  assert.equal(M.isLineMonthlyLimitError({ status: 429, lineApiMessage: null, responseData: null }), false);
  for (const v of [null, undefined, "x", 429]) assert.equal(M.isLineMonthlyLimitError(v), false);
});

test("ข้อความแจ้ง: บอกสาเหตุ/วิธีแก้/จุดที่เจอ · ไม่มี uid ลูกค้า", () => {
  const t = M.buildLineMonthlyLimitAlertText({ channel: "pushMessage|lineReply.pushFlex" });
  assert.match(t, /monthly limit/); assert.match(t, /โควตาข้อความรายเดือนหมด/); assert.match(t, /จุดที่เจอ: pushMessage\|lineReply\.pushFlex/);
  assert.doesNotMatch(t, /U[0-9a-f]{8}/);
  assert.doesNotMatch(M.buildLineMonthlyLimitAlertText(), /จุดที่เจอ/);
});

test("เจอ monthly limit → Telegram 1 ครั้ง [env][critical][high] + marker 6 ชม. · error ถัดไปใน 6 ชม. ไม่ยิงซ้ำ · พ้น 6 ชม. แจ้งใหม่", async () => {
  M._resetLineMonthlyLimitAlertState();
  const f = fetchFake([200]); const r = redisFake(); const db = dbFake(); let now = 1_000_000;
  const deps = { env: ENV, fetch: f, redis: r, db, now: () => now };
  const a = await M.maybeAlertLineMonthlyLimit(MONTHLY, { channel: "pushMessage|scanResult.pushWith429Retry" }, deps);
  assert.deepEqual(a, { sent: true, queued: false });
  assert.equal(f.calls.length, 1); assert.equal(f.calls[0].body.chat_id, ENV.ADMIN_ALERT_TELEGRAM_CHAT_ID);
  assert.match(f.calls[0].body.text, /^\[staging\]\[critical\]\[high\]\n🚨 LINE OA/);
  assert.equal(r.m.get("admin_alert:sent:staging:line_monthly_limit"), "1");
  assert.equal(r.m.get("admin_alert:sent:staging:line_monthly_limit#ttl"), M.LINE_MONTHLY_LIMIT_RESEND_SEC);
  for (let i = 0; i < 20; i++) { now += 60_000; assert.equal((await M.maybeAlertLineMonthlyLimit(MONTHLY, {}, deps)).skipped, "throttled"); }
  assert.equal(f.calls.length, 1, "retry 5 ครั้ง/ข้อความ × หลายข้อความ ต้องไม่สแปม");
  now += M.LINE_MONTHLY_LIMIT_RESEND_SEC * 1000; r.m.clear(); // marker redis หมดอายุพร้อมกัน
  assert.equal((await M.maybeAlertLineMonthlyLimit(MONTHLY, {}, deps)).sent, true);
  assert.equal(f.calls.length, 2);
});

test("โปรเซสอื่นแจ้งไปแล้ว (redis marker) → deduped ไม่ยิง · Redis ล่ม = in-process ยังกันสแปม", async () => {
  M._resetLineMonthlyLimitAlertState();
  const f = fetchFake([200]); const r = redisFake(); r.m.set("admin_alert:sent:staging:line_monthly_limit", "1"); let now = 5_000_000;
  const x = await M.maybeAlertLineMonthlyLimit(MONTHLY, {}, { env: ENV, fetch: f, redis: r, db: dbFake(), now: () => now });
  assert.equal(x.skipped, "deduped"); assert.equal(f.calls.length, 0);
  M._resetLineMonthlyLimitAlertState();
  const broken = { getValue: async () => { throw new Error("redis down"); }, setValueWithTtl: async () => { throw new Error("redis down"); } };
  const f2 = fetchFake([200]); const deps2 = { env: ENV, fetch: f2, redis: broken, db: dbFake(), now: () => now };
  assert.equal((await M.maybeAlertLineMonthlyLimit(MONTHLY, {}, deps2)).sent, true);
  now += 1000; assert.equal((await M.maybeAlertLineMonthlyLimit(MONTHLY, {}, deps2)).skipped, "throttled");
  assert.equal(f2.calls.length, 1);
});

test("Telegram ล้ม → เข้า outbox (นับว่าแจ้งแล้ว) · outbox ล้มด้วย → ไม่ throw และลองใหม่ได้หลัง 10 นาที (ไม่ใช่ 6 ชม.)", async () => {
  M._resetLineMonthlyLimitAlertState();
  const db = dbFake(); let now = 9_000_000;
  const q = await M.maybeAlertLineMonthlyLimit(MONTHLY, {}, { env: ENV, fetch: fetchFake(["net"]), redis: redisFake(), db, now: () => now });
  assert.deepEqual(q, { sent: true, queued: true }); assert.equal(db.rows.length, 1); assert.match(db.rows[0].p_text, /monthly limit/);

  M._resetLineMonthlyLimitAlertState();
  const f = fetchFake([500, 200]); const deps = { env: ENV, fetch: f, redis: redisFake(), db: dbFake({ enqueueError: { message: "db down" } }), now: () => now };
  const lost = await M.maybeAlertLineMonthlyLimit(MONTHLY, {}, deps);
  assert.equal(lost.sent, false); assert.ok(lost.error);
  now += 60_000; assert.equal((await M.maybeAlertLineMonthlyLimit(MONTHLY, {}, deps)).skipped, "throttled");
  now += M.LINE_MONTHLY_LIMIT_RETRY_SEC * 1000;
  assert.equal((await M.maybeAlertLineMonthlyLimit(MONTHLY, {}, deps)).sent, true, "ส่งล้มรอบก่อนต้องได้ลองใหม่เร็ว");
  assert.equal(f.calls.length, 2);
});

test("ไม่ใช่ monthly limit = ไม่ทำอะไร · ยังไม่ตั้งค่า Telegram = ข้าม ไม่ยิง network ไม่แตะ redis · sendAdminAlert throw = ไม่ throw ต่อ", async () => {
  M._resetLineMonthlyLimitAlertState();
  const f = fetchFake([200]); const touchy = { getValue: async () => { throw new Error("redis must not be touched"); }, setValueWithTtl: async () => { throw new Error("redis must not be touched"); } };
  assert.equal((await M.maybeAlertLineMonthlyLimit(L.serializeLineErrorSafe(rateLimitErr()), {}, { env: ENV, fetch: f })).skipped, "not_monthly_limit");
  assert.equal((await M.maybeAlertLineMonthlyLimit(MONTHLY, {}, { env: { APP_ENV: "staging", ADMIN_ALERT_TELEGRAM_CHAT_ID: "test-placeholder", TELEGRAM_BOT_TOKEN: "test-placeholder" }, fetch: f, redis: touchy })).skipped, "not_configured");
  assert.equal(f.calls.length, 0);
  M._resetLineMonthlyLimitAlertState();
  const boom = await M.maybeAlertLineMonthlyLimit(MONTHLY, {}, { env: ENV, sendAdminAlert: async () => { throw new Error("boom"); } });
  assert.equal(boom.sent, false); assert.equal(boom.error, "boom");
});

test("logLineTransportError: log LINE_TRANSPORT_ERROR เหมือนเดิม + ไม่ throw ทั้ง monthly limit / error ทั่วไป / ค่าแปลก", async () => {
  M._resetLineMonthlyLimitAlertState();
  const lines = []; const orig = console.error; console.error = (s) => { lines.push(String(s)); };
  try {
    assert.doesNotThrow(() => L.logLineTransportError("pushMessage|test", monthlyLimitErr()));
    assert.doesNotThrow(() => L.logLineTransportError("pushMessage|test", rateLimitErr()));
    assert.doesNotThrow(() => L.logLineTransportError("replyMessage|test", null));
    await new Promise((r) => setTimeout(r, 20)); // ให้ fire-and-forget จบ (โปรเซสเทสต์ไม่ได้ตั้งค่า Telegram → ข้าม)
  } finally { console.error = orig; }
  const first = JSON.parse(lines[0]);
  assert.equal(first.event, "LINE_TRANSPORT_ERROR"); assert.equal(first.channel, "pushMessage|test"); assert.equal(first.status, 429);
  assert.equal(first.lineApiMessage, "You have reached your monthly limit.");
  assert.equal(lines.filter((l) => l.includes("LINE_TRANSPORT_ERROR")).length, 3);
});
