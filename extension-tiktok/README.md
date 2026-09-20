# GenClip TikTok — build สำหรับโปรไฟล์ที่โพสต์ TikTok อย่างเดียว

ดูแลเฉพาะ **tiktok.com** กับ **shop.tiktok.com**

```
chrome://extensions → เปิด Developer mode → Load unpacked
```

**ปกติไม่ต้องลงตัวนี้** — `extension/` (GenClip) ทำ TikTok ได้แล้วในตัว
ตัวนี้มีไว้สำหรับโปรไฟล์ Chrome ที่ใช้โพสต์ TikTok อย่างเดียว ไม่ต้องการสิทธิ์
Shopee/Google

> **หนึ่งโปรไฟล์ Chrome ลงได้ตัวเดียว** หน้า Manage Tiktok Account ระบุโปรไฟล์
> ด้วย installId ของ extension ลงสองตัวในโปรไฟล์เดียว = รายงานเป็น 2 โปรไฟล์

---

## ทำไมยังมีตัวนี้อยู่

Chrome ให้ host permission **ต่อ extension** ไม่ใช่ต่อฟีเจอร์ โปรไฟล์ที่ตั้งไว้โพสต์
TikTok ล้วน ๆ จึงไม่ควรถูกขอสิทธิ์ shopee.co.th กับ google.com ไปด้วย — ตัวนี้ขอแค่
tiktok.com กับ shop.tiktok.com

**โค้ด TikTok เป็นตัวเดียวกันเป๊ะ** — `src/lib/tiktok-core.js` กับ
`src/content/tiktok.js` ที่นี่คือต้นฉบับ และถูกคัดลอกไปที่ `extension/`
`tools/check-mirrors.mjs` เทียบทีละไบต์ (`npm run check` เรียกให้)
แก้ให้ตรงด้วย `npm run sync:mirrors`

ทั้งคู่ใช้ **bridge เดียวกัน พอร์ตเดียวกัน โปรโตคอลเดียวกัน** ต่างกันที่ *ช่อง* (`channel`)

> สิ่งที่แชร์กันไม่ได้เด็ดขาดคือ **คิวคำสั่ง** — `server/ext-link.mjs` เดิมมี outbox
> เดียว ใครโพลก่อนได้ก่อน ถ้าปล่อยไว้ extension ตัวหนึ่งจะหยิบคำสั่งของอีกตัวไปแล้ว
> ตอบว่า `unknown action` คือ **คำสั่งหายไปเฉย ๆ** ไม่ใช่แค่ช้า จึงแยก outbox +
> presence ต่อ channel และ `command()` route ด้วย prefix `tiktok.*`

---

## เทียบกับ ref8 ทีละข้อ

ref8 = `ref/Automate Tik/ai_studio_extension/`

### `src/content/tiktok.js` — **พอร์ตมาทั้งไฟล์ ไม่ได้เขียนใหม่**

ตรวจด้วยการเทียบรายชื่อฟังก์ชันตรง ๆ:

```
comm -23 <ฟังก์ชันของ ref8> <ฟังก์ชันของเรา>   →  (ว่าง)
```

| ฟังก์ชัน | สถานะ |
|---|---|
| `publish` · `setCaption` · `stageUpload` · `waitForUploadAccepted` | ✅ ตรงกับ ref8 |
| `waitForEnabledPost` · `clickPostConfirm` · `verifyPublished` | ✅ |
| `setPrivacyOnlyMe` · `saveDraft` · **`setSchedule`** | ✅ (`setSchedule` เดิมไม่ได้พอร์ต ตอนนี้มีแล้ว) |
| **`applyDisclosure` · `enableSwitch` · `tickBox`** | ✅ (สวิตช์ AI label / Disclose / Your brand / Branded content — เดิมไม่มี) |
| `attachProduct` · `waitForProductRow` · `clickShowcaseTab` · `chooseLinkTypeProducts` | ✅ |
| **`readProductStatus` · `readMaxPage`** | ✅ (เดิมไม่มี) |
| `waitAction` · `guessExt` | ✅ |

**ที่สำคัญกว่าจำนวนฟังก์ชัน** — รอบแรกผมเขียนใหม่จากโน้ตเดียวกัน ได้ของที่**ตื้นกว่า**:

| | ของเดิมที่ผมเขียนเอง | ของ ref8 (ใช้อันนี้แล้ว) |
|---|---|---|
| หาปุ่มใน modal | regex บนข้อความปุ่มทุกตัวในหน้า | `topModal()` + `footerPrimary()` — หา footer ที่มองเห็น แล้วเอาปุ่ม `--primary` **ไม่พึ่งภาษา** ข้อความเป็นแค่ hint |
| กัน Cancel | ไม่มี | กรอง `secondary / cancel / ghost / back / dismiss` ออกจาก class |
| หา modal body | `[role=dialog], [class*=modal]` ตัวแรก | ไต่ขึ้นจาก `modal-footer` เพราะ `[class*=modal]` ได้ **footer** ที่ไม่มี body อยู่ข้างใน (ref8 ยืนยันด้วย DOM probe จริง) |
| ปุ่ม `+ Add` | regex ข้อความ | `div[data-e2e="anchor_container"]` ก่อน ข้อความเป็น fallback |
| แท็บ Showcase | คลิกแล้วรอ 900ms | `locateShowcaseTab` + `forceTabClick` + วนเช็ค `showcasePanelReady()` 5 รอบ · แยก `no-tabs` ออกจาก `unverified` |
| ช่องชื่อสินค้า | input แรกที่ไม่ใช่ radio | กรอง placeholder ที่มี search/product/ค้นหา/สินค้า ออกด้วย |

TB helpers ที่ `tiktok.js` เขียนพึ่งอยู่ ยกมาจาก `dom.js` ของ ref8 **verbatim** ไว้ที่
`src/content/tiktok-dom.js` (12 ฟังก์ชันที่ใช้จริง) — ถ้า helper ทำงานต่างแม้นิดเดียว
พฤติกรรมของทุกขั้นข้างบนจะเปลี่ยนโดยที่โค้ดข้างบนไม่ได้แก้สักบรรทัด

### ต่างกันโดยตั้งใจ

| | ref8 | GenClip |
|---|---|---|
| **Transport** | WebSocket พอร์ตตายตัว 8788 | HTTP long-poll `/ext/poll?channel=tiktok&install=…` + scan 24342–24362 แบบขนาน |
| **Backend** | Python `gtpro_server.py` + WS hub | `server/tiktok.mjs` + `server/ext-link.mjs` |
| **listener ของ content script** | 2 ตัว (`stageUpload`, `publish`) | 1 ตัว แล้วให้ `finalize` ตัดสิน — stage คือ publish ที่ `finalize === ""` ป้องกันสองทางเดินแยกกันก่อนถึงปุ่ม Post |
| **HUD บนหน้าเว็บ** | วาดทับหน้า TikTok | ไม่วาด — ส่ง progress กลับ bridge ลง log แทน (ทุกจุดที่เรียก `TB.hud` ใน ref8 guard ไว้อยู่แล้ว) |
| **`finalize` default** | `autoPost` flag ปนกับ `finalize` | ตัวเดียว และ **default = ไม่โพสต์** |
| **ดึง showcase** | อยู่ใน extension | ย้ายไป bridge เพราะต้อง replay cookie ของช่องที่เลือก (Chrome หนึ่งโปรไฟล์ = หนึ่ง session) |

### หาบัญชี TikTok — จุดที่เคยพังทั้งหมด

หน้า Manage Tiktok Account เคยขึ้น **"Chrome นี้ยังไม่ได้ล็อกอิน TikTok"** บนเครื่องที่
ล็อกอินอยู่จริง สาเหตุคือ logic ตรงนี้ไม่ได้เทียบกับ ref8 มาก่อน ตอนนี้เทียบทีละข้อแล้ว

| | เดิม (พัง) | ref8 | ตอนนี้ |
|---|---|---|---|
| **อ่านว่าใครล็อกอิน** | `shop.tiktok.com/api/v1/streamer_desktop/user/info` | **ไม่มี endpoint นี้ใน ref8 เลย** (grep แล้ว 0 hit) — อ่าน SSR ของหน้า `www.tiktok.com` | อ่าน SSR เหมือน ref8 |
| **ทำไมเดิมพัง** | endpoint นี้เป็นของฝั่ง seller/streamer บัญชีครีเอเตอร์ธรรมดาตอบ `code != 0` → แปลว่า "ไม่ได้ล็อกอิน" | — | — |
| **ใครตัดสินว่าเจอบัญชี** | extension · ถ้า extension หาไม่เจอ = scan ตายทั้งโปรไฟล์ | extension เก็บ cookie อย่างเดียว แล้วตอบ `needsServerAccountFetch: true` ให้ server ไปถาม TikTok เอง | เหมือน ref8 |
| **cookie ที่เก็บ** | ทุกตัวจาก `tiktok.com` + `shop.tiktok.com` (ซ้ำกัน) | กรองเหลือ 17 ชื่อ + แยก `tokens` ออกมาต่างหาก | เหมือน ref8 |
| **`msToken`** | ไม่ได้แยกออกมา | แยกไว้ เพราะ `www.tiktok.com/api/*` ต้องใช้เป็น **query param** ไม่ใช่ cookie | เหมือน ref8 |
| **ชั้น fallback ฝั่ง server** | ไม่มี | 3 ชั้น: `passport/web/account/info` → `api/user/detail` → `api/story/user_list` | เหมือน ref8 (`server/tiktok-account.mjs`) |
| **หา user ใน response** | อ่าน path ตายตัว | ไต่ทั้ง body แล้วให้คะแนน เอาตัวที่ข้อมูลครบสุด (shape เปลี่ยนตาม build ของ TikTok) | เหมือน ref8 |
| **แท็บ** | เปิด `shop.tiktok.com` ค้างตลอด เปิดซ้ำทุก 30 วิ | เปิด `www.tiktok.com` ตอนสแกน แล้วปิด (`openSite` / `openTemporarySite`) | เหมือน ref8 |
| **กดสแกนแล้วเห็นอะไรไหม** | ไม่เห็นอะไรเลย เปิดแท็บหลังฉาก (`active: false`) | `openSite` เปิด `active: true` + โฟกัสหน้าต่าง | เหมือน ref8 |
| **ถ้ายังไม่ล็อกอิน** | ตอบ error ทันที | `waitForLoginCookies` — poll cookie ทุก 2 วิ รอคนล็อกอิน (ref8 ให้ 5 นาที) | เหมือน ref8 · ที่นี่ 150 วินาที |
| **หลังล็อกอินเสร็จ** | ไม่มี | `reload` แท็บ 1 ครั้งก่อนอ่านชื่อ เพราะ login สร้าง cookie ผ่าน XHR ไม่โหลดหน้าใหม่ SSR ยังเป็นของตอน logged-out | เหมือน ref8 |
| **แท็บที่ผู้ใช้เปิดไว้เอง** | ใช้ต่อ แต่ไม่สลับไปให้เห็น | ใช้ต่อ + สลับไปหน้านั้น + **ไม่ปิด** (ปิดเฉพาะแท็บที่ตัวเองเปิด — `created`) | เหมือน ref8 |
| **สถานะ dot ใน popup** | นับจำนวนแท็บ | — | ดูจาก cookie `sessionid` (ไม่มีแท็บก็เขียวได้) |

**รอล็อกอินได้ทีละโปรไฟล์เท่านั้น** — คนนั่งอยู่หน้าเบราว์เซอร์คนเดียว ถ้าให้ทุกโปรไฟล์รอ
150 วินาที 3 โปรไฟล์ที่ไม่ได้ล็อกอินจะทำให้ปุ่มค้าง 8 นาที `server/tiktok.mjs` เลยแจก
โควตารอให้โปรไฟล์แรกที่ใช้จริง (วัดจากเวลาที่ใช้ไป ไม่ใช่จากคำตอบ เพราะ timeout ไม่มีคำตอบ)
ที่เหลือส่ง `waitForLoginMs: 0` ไป

**โปรไฟล์ที่กำลังรอล็อกอินต้องไม่ขึ้นว่าหลุด** — presence ของ lane อัปเดตตอน poll หรือตอบผลลัพธ์
แต่ระหว่างรอ 150 วินาทีไม่มีทั้งสองอย่าง และ TTL อยู่ที่ 60 วินาที `ext-link.mjs` เลยนับ lane
ที่มีคำสั่งค้างอยู่ว่า online เสมอ — ไม่งั้นจะขึ้น "หลุด" ตอนที่ผู้ใช้กำลังพิมพ์รหัสผ่านพอดี
**ส่วนที่ยังต่างจาก ref8 โดยตั้งใจ** — ref8 มีหน้าต่าง login แยก (`runAddAccount` เปิด
window ใหม่ แล้วรอ session-token ตัวใหม่โผล่) เพื่อ *เพิ่ม* บัญชีที่ยังไม่ได้ล็อกอิน
ที่นี่ไม่มี เพราะหน้านี้ตกลงกันไว้ว่า **สแกนอย่างเดียว ไม่มีปุ่มเพิ่มบัญชี** —
ล็อกอินเองใน Chrome แล้วกดสแกน

### ยังไม่มี

- `addToShowcase` — เพิ่มสินค้าเข้า showcase (ตอนนี้อ่านอย่างเดียว)
- `product_link/check` — เช็คลิงก์สินค้าเป็นชุด
- `CLAIM_PROFILE_BINDING` — ref8 ผูกโปรไฟล์ด้วย token ใน URL · ที่นี่ใช้ installId ตรง ๆ

---

## สอง transport ในตัวเดียว

รู้ไว้ข้อเดียวพอ: **อันไหนต้องเปิดแท็บ อันไหนไม่ต้อง**

| action | ต้องมีแท็บ? | ทำยังไง |
|---|---|---|
| `tiktok.accounts` | ชั่วคราว | อ่าน SSR ของหน้า `www.tiktok.com` (`__UNIVERSAL_DATA_FOR_REHYDRATION__`) ผ่าน `executeScript` MAIN world — เปิดแท็บเองถ้าไม่มี **แล้วปิดทิ้ง** |
| `tiktok.capture` | **เปิดให้เห็น** | เปิด `www.tiktok.com` แบบ active + โฟกัส · ยังไม่ล็อกอินก็รอให้ล็อกอิน (150 วิ) · อ่าน `chrome.cookies` (17 ชื่อตาม ref8) + อ่านชื่อบัญชีจากหน้าเว็บถ้าอ่านได้ ไม่ได้ก็ยัง ok แล้วส่ง `needsServerAccountFetch` ให้ bridge หาต่อ · ปิดเฉพาะแท็บที่ตัวเองเปิด |
| `tiktok.label` | ❌ | เปลี่ยนชื่อโปรไฟล์ Chrome (Chrome ไม่มี API ให้อ่านชื่อจริง) |
| `tiktok.tabs` | ❌ | `chrome.tabs.query` |
| `tiktok.stage` | ✅ | เปิด/ใช้แท็บ TikTok Studio upload แล้วสั่ง content script |
| `tiktok.publish` | ✅ | เหมือน stage แล้วต่อด้วย finalize |

> **ไม่มีแท็บค้าง** — ก่อนหน้านี้ extension เปิด `https://shop.tiktok.com/` ทิ้งไว้ตั้งแต่
> ติดตั้ง แล้วเปิดซ้ำทุก 30 วินาที บนสมมติฐานว่า scan ต้องมีหน้าเว็บโหลดอยู่ถึงจะมี session
> — **ไม่จริง** cookie เป็นของ Chrome ไม่ใช่ของแท็บ ตอนนี้เปิดเฉพาะตอนจะอ่านหน้าเว็บ
> แล้วปิดทันที ตรงกับ `openTemporarySite` ของ ref8

---

## ไฟล์

```
manifest.json              host: www.tiktok.com + shop.tiktok.com + 127.0.0.1
src/background.js          transport อย่างเดียว — discovery + long-poll
src/lib/tiktok-core.js     ★ ต้นฉบับโค้ด TikTok (คัดลอกไป extension/)
src/content/tiktok.js      ★ DOM automation ในหน้า TikTok Studio (พอร์ตจาก ref8)
src/lib/protocol.js        มิเรอร์ของ shared/protocol.mjs (ไฟล์ที่ 3)
src/lib/bridge.js          discovery + long-poll (channel = tiktok)
src/popup/*                สถานะการเชื่อมต่อ + ปุ่ม reconnect
```

`src/lib/protocol.js` เป็น **สำเนาที่ 3** ของ `shared/protocol.mjs` (อีกอันอยู่ที่
`extension/src/lib/protocol.js`) — extension import ข้ามโฟลเดอร์ตัวเองไม่ได้
**แก้ไฟล์ไหนต้องแก้ทั้งสาม** (★ = มิเรอร์ ตรวจด้วย `tools/check-mirrors.mjs`) · `build-portable.bat` เทียบให้ทั้ง `DEFAULT_PORT`,
`PORT_SCAN_SPAN`, `SERVICE`, `PROTOCOL_VERSION` และรายชื่อ action `tiktok.*`
แล้ว fail ถ้าไม่ตรง เพราะ drift ตรงนี้ไม่มี error ที่ไหนเลย — แค่ไม่มีอะไรเชื่อมกัน
