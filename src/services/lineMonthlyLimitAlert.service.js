/**
 * Monitor: LINE ตอบ 429 "You have reached your monthly limit." (โควตาข้อความรายเดือนของ OA หมด / ค้างชำระ)
 * → แจ้งแอดมินทาง Telegram ผ่าน adminAlert (11 ธ.ค. 2026 — เหตุ 6–11 ธ.ค.: push ล้มเงียบ 5 วัน เห็นแค่ DLQ alert ที่ไม่บอกสาเหตุ)
 *  - จุดเรียกเดียว = logLineTransportError (ทุก reply/push ผ่าน lineClientTransport) — ครอบ app + workers ทุกตัว
 *  - แยกจาก 429 rate limit ชั่วคราว: ต้องเป็น status 429 **และ** ข้อความ LINE มี "monthly limit" เท่านั้น
 *  - กันสแปม 2 ชั้น: redis marker ของ sendAdminAlert (ข้ามโปรเซส, RESEND_SEC) + ตัวจับเวลาในโปรเซส (Redis ล่มก็ไม่ยิงทุก error)
 *  - ไม่ throw ไม่ await ในเส้นทางส่งข้อความลูกค้า (fire-and-forget) · ไม่ fallback LINE · ไม่ใส่ uid/token ในข้อความ
 *  - ยังไม่ตั้งค่า Telegram = log LINE_MONTHLY_LIMIT_ALERT_SKIPPED ไม่แตะ redis/DB
 */
import {
  sendAdminAlert as defaultSendAdminAlert,
  isAdminAlertConfigured,
  resolveAdminAlertEnv,
} from "./adminAlerts/adminAlert.service.js";

/** สถานะเดิม (ยังหมดโควตาอยู่) แจ้งซ้ำไม่เกิน 1 ครั้ง / 6 ชม. — เท่ากับ DLQ alert */
export const LINE_MONTHLY_LIMIT_RESEND_SEC = 6 * 3600;
/** ส่งไม่สำเร็จ / โปรเซสอื่นแจ้งไปแล้ว / ยังไม่ตั้งค่า → โปรเซสนี้ลองใหม่ได้หลังช่วงนี้ */
export const LINE_MONTHLY_LIMIT_RETRY_SEC = 10 * 60;
export const LINE_MONTHLY_LIMIT_DEDUPE_KEY = "line_monthly_limit";

const MONTHLY_LIMIT_RE = /monthly limit/i;

/**
 * @param {Record<string, unknown> | null | undefined} serialized — ผลจาก serializeLineErrorSafe
 * @returns {boolean}
 */
export function isLineMonthlyLimitError(serialized) {
  if (!serialized || typeof serialized !== "object") return false;
  if (Number(serialized.status) !== 429) return false;
  const texts = [serialized.lineApiMessage, serialized.responseData].map((v) => {
    if (typeof v === "string") return v;
    if (v && typeof v === "object") { try { return JSON.stringify(v); } catch { return ""; } }
    return "";
  });
  return texts.some((t) => MONTHLY_LIMIT_RE.test(t));
}

export function buildLineMonthlyLimitAlertText({ channel = null } = {}) {
  return [
    "🚨 LINE OA ส่งข้อความหาลูกค้าไม่ได้ — โควตาข้อความรายเดือนหมด",
    "LINE ตอบ 429: You have reached your monthly limit.",
    "ผลกระทบ: ข้อความ push ทุกชนิด (ผลสแกน / แจ้งอนุมัติ / daily pick) ส่งไม่ออกและจะกลายเป็น dead",
    "วิธีแก้: เพิ่มโควตา/ชำระค่าบริการที่ LINE Official Account Manager แล้วค่อย requeue รายการที่ dead",
    channel ? `จุดที่เจอ: ${String(channel).slice(0, 120)}` : null,
    "แจ้งซ้ำไม่เกินทุก 6 ชม. ตราบที่ยังเจอ error นี้",
  ].filter(Boolean).join("\n");
}

let quietUntilMs = 0;
export function _resetLineMonthlyLimitAlertState() { quietUntilMs = 0; }

const log = (event, extra = {}) => console.log(JSON.stringify({ event, ...extra }));

/**
 * เรียกเมื่อเจอ error จาก LINE — ไม่ใช่ monthly limit = ไม่ทำอะไร · ไม่ throw เสมอ
 * @param {Record<string, unknown>} serialized — ผลจาก serializeLineErrorSafe
 * @param {{ channel?: string|null }} [ctx]
 * @param {{ env?: object, sendAdminAlert?: Function, now?: () => number, fetch?: Function, db?: object, redis?: object }} [deps]
 * @returns {Promise<{ sent: boolean, queued?: boolean, skipped?: string, error?: string }>}
 */
export async function maybeAlertLineMonthlyLimit(serialized, ctx = {}, deps = {}) {
  try {
    if (!isLineMonthlyLimitError(serialized)) return { sent: false, skipped: "not_monthly_limit" };
    const now = (deps.now || Date.now)();
    if (now < quietUntilMs) return { sent: false, skipped: "throttled" };
    // จองช่วงเงียบก่อนส่ง: error ที่ตามมาติด ๆ (retry 5 ครั้ง/ข้อความ) ไม่ยิงซ้อนระหว่างรอ Telegram
    quietUntilMs = now + LINE_MONTHLY_LIMIT_RETRY_SEC * 1000;

    const e = resolveAdminAlertEnv(deps.env);
    if (!isAdminAlertConfigured(e)) {
      log("LINE_MONTHLY_LIMIT_ALERT_SKIPPED", { reason: "not_configured", note: "ตั้ง ADMIN_ALERT_TELEGRAM_CHAT_ID (+token) แล้ว recreate app/workers" });
      return { sent: false, skipped: "not_configured" };
    }
    const sendAlert = deps.sendAdminAlert ?? defaultSendAdminAlert;
    const r = await sendAlert(
      {
        category: "critical",
        severity: "high",
        text: buildLineMonthlyLimitAlertText({ channel: ctx.channel ?? null }),
        dedupeKey: LINE_MONTHLY_LIMIT_DEDUPE_KEY,
        dedupeSec: LINE_MONTHLY_LIMIT_RESEND_SEC,
      },
      { env: deps.env, fetch: deps.fetch, db: deps.db, redis: deps.redis },
    );
    if (r?.ok || r?.queued) {
      quietUntilMs = now + LINE_MONTHLY_LIMIT_RESEND_SEC * 1000;
      log("LINE_MONTHLY_LIMIT_ALERT_SENT", { queued: r?.queued === true, channel: ctx.channel ?? null });
      return { sent: true, queued: r?.queued === true };
    }
    if (r?.skipped === "deduped") return { sent: false, skipped: "deduped" }; // โปรเซสอื่นแจ้งไปแล้วใน 6 ชม.
    console.error(JSON.stringify({ event: "LINE_MONTHLY_LIMIT_ALERT_FAILED", reason: String(r?.reason || "alert_failed").slice(0, 120) }));
    return { sent: false, error: String(r?.reason || "alert_failed").slice(0, 120) };
  } catch (err) {
    console.error(JSON.stringify({ event: "LINE_MONTHLY_LIMIT_ALERT_FAILED", reason: String(err?.message || err).slice(0, 120) }));
    return { sent: false, error: String(err?.message || err).slice(0, 120) };
  }
}
