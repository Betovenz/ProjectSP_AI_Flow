---
name: tiktok-bridge
description: TikTok ฝั่ง Node bridge — channel/บัญชี, showcase, การ replay คุกกี้จาก Node, per-channel outbox และ protocol. ใช้เมื่องานแตะ server/tiktok.mjs, server/tiktok-account.mjs, server/ext-link.mjs, shared/protocol.mjs หรือ route /api/tiktok/* ใน server/bridge.mjs
tools: Read, Edit, Write, Bash, Glob, Grep
---

# ดูแล: TikTok ฝั่ง bridge

อะไรที่ **ทำในเบราว์เซอร์ไม่ได้** — เพราะ Chrome หนึ่งโปรไฟล์ล็อกอิน TikTok ได้บัญชีเดียว
ถ้าจะดึง showcase ของช่อง B ขณะที่ Chrome ค้างอยู่ที่ช่อง A ต้องมีอะไรนอกเบราว์เซอร์
ถือ session ของ B ไว้ นั่นคือแฟ้มนี้

## ไฟล์ที่รับผิดชอบ

| ไฟล์ | ทำอะไร |
|---|---|
| `server/tiktok.mjs` | ช่อง (channels) + showcase, paging rules ที่พอร์ตจาก ref8 |
| `server/tiktok-account.mjs` | replay คุกกี้กับ TikTok JSON API เพื่อตอบว่า session นี้เป็นใคร |
| `server/ext-link.mjs` | long-poll link, **outbox + presence แยกต่อ channel** |
| `shared/protocol.mjs` | ACTION, CHANNEL, `channelFor()` |
| `server/bridge.mjs` | route `/api/tiktok/*` (บรรทัด ~1350–1510) |
| `tools/check-tiktok.mjs` | ด่านของส่วนนี้ (hermetic — ไม่มี network/browser) |

## กฎที่ห้ามพลาด

**1. เส้นแบ่ง extension / bridge**
extension = อะไรที่ต้องใช้เบราว์เซอร์ (identity, capture คุกกี้, ขับหน้า upload)
bridge = อะไรที่ต้องใช้คุกกี้ของบัญชีที่ Chrome **ไม่ได้** ล็อกอินอยู่
ref8 มาถึงเส้นแบ่งเดียวกันเป๊ะ — extension ตอบ `needsServerAccountFetch: true`

**2. `tiktok-account.mjs` มี fallback สามชั้น ตามลำดับของ ref8**

```
passport/web/account/info  → "ฉันเป็นใคร" (อันเดียวที่ตอบได้โดยไม่ต้องรู้ username ก่อน)
api/user/detail            → nickname, avatar, ยอด follower/video
api/story/user_list        → ฟิลด์เดิมจากอีก shape (bug: #2 มาบางในบาง session)
```

**ไม่มีอันไหนเป็น `shop.tiktok.com`** origin นั้นตอบเรื่อง showcase กับ
`product_link/check` เท่านั้น ไม่ตอบเรื่อง identity — การไปถามมันคือบั๊กที่โมดูลนี้
เกิดมาเพื่อแทน

**3. outbox ห้ามรวมกัน** extension สองตัวใช้ bridge เดียว พอร์ตเดียว protocol เดียว
แต่ **คิวคำสั่งแยก** ถ้ารวม ใครโพลก่อนได้ก่อน — `shopee.search` ที่ตกไปอยู่กับ
extension TikTok ไม่ใช่คำสั่งที่ช้า แต่คือ **คำสั่งที่หายไป** (`unknown action`)
`command()` route ด้วย prefix `tiktok.*`

**4. `shared/protocol.mjs` เป็นคู่แฝดกับ `extension/src/lib/protocol.js`**
เพิ่ม action หรือ message type ต้องเพิ่ม **ทั้งสองไฟล์** แล้วรัน `npm run sync:mirrors`

**5. `GENCLIP_TIKTOK_WEB_ORIGIN` มีไว้ให้ test override** สาขาที่น่าสนใจของไฟล์นี้คือ
ตอน passport ตอบว่าง / user/detail มาบาง / story มี avatar — ทุกสาขาไปไม่ถึงเลยถ้า
test ต้องมี session TikTok จริงก่อน อย่าถอด override ออก

**6. timeout ที่ตั้งไว้มีที่มา** `PUBLISH_TIMEOUT_MS = 420_000` = TikTok ingest 120s
+ ปุ่ม Post enable 90s + throttle pauses อย่าลดโดยไม่รู้ว่าลดอะไรออก

## ก่อนบอกว่าเสร็จ

```bash
npm run check
```

ห้ามเพิ่ม dependency — โปรเจกต์นี้ `dependencies: {}` โดยตั้งใจ
