# Flow ย้ายโดเมนหน้าเว็บ (ไม่ใช่ย้าย API)

6 ก.ย. 2026 — GenClip extension 0.1.0 → 0.2.0

## สิ่งที่เกิดขึ้น

Google ย้ายหน้าเว็บ Flow จาก `labs.google/fx/tools/flow` ไป `https://flow.google.com/`

**API ไม่ได้ย้าย** ยืนยันแล้วว่ายังใช้ได้ปกติทั้งหมด:

| | ค่า |
|---|---|
| เจนภาพ/วิดีโอ | `https://aisandbox-pa.googleapis.com/v1` |
| สร้างโปรเจกต์ | `https://labs.google/fx/api/trpc/project.createProject` |
| session | `https://labs.google/fx/api/auth/session` |
| media redirect | `https://labs.google/fx/api/trpc/media.getMediaUrlRedirect` |
| reCAPTCHA site key | `6LdsFiUsAAAAAIjVDZcuLhaHiDn5nnHVXVRQGeMV` |
| action ภาพ / วิดีโอ | `IMAGE_GENERATION` / `VIDEO_GENERATION` |
| image model "banana 2" | `NARWHAL` |

`server/flow-client.mjs` จึง **ไม่ต้องแตะเลย**

## ทำไมมันพัง

เราใช้หน้าเว็บเป็นแหล่งของสองอย่างที่ Node หามาเองไม่ได้:

```
หน้าเว็บ Flow ──┬──► session cookie  (HttpOnly — มีแต่ chrome.cookies ที่อ่านได้)
                └──► reCAPTCHA token (grecaptcha.enterprise มีเฉพาะบนหน้าจริง)
                          ↓
                   bridge ยิง API เอง (โดเมนเดิม)
```

พอหน้าเว็บย้าย ตัวหาแท็บที่จับ `labs.google` ก็หาไม่เจอ ทุกอย่างที่ต่อจากนั้นเลยล้ม
ทั้งที่ API ฝั่ง bridge ยังถูกต้องอยู่ทุกตัว

## กับดักที่ทำให้อ่านผิด

`https://flow.google.com/fx/api/auth/session` **ตอบ 200 พร้อม HTML** ของ SPA
(ทุก path บนโดเมนนั้นตอบแบบเดียวกัน) เห็นแบบนี้แล้วสรุปว่า "API ย้ายไปแล้ว" ได้ง่ายมาก
— ที่จริงมันแค่แปลว่า **API ไม่ได้อยู่บนโดเมนนั้น** ของจริงยังอยู่ที่ `labs.google` เหมือนเดิม

ทดสอบให้ถูกคือยิงที่ `labs.google/fx/api/auth/session` ตรง ๆ ซึ่งยังคืน JSON อยู่

## สิ่งที่แก้

ทั้งหมดอยู่ในฝั่ง extension

1. **manifest** — เพิ่ม `https://flow.google.com/*` ทั้ง `host_permissions` และ
   `content_scripts.matches` (คงของเดิมไว้ด้วย เพราะ labs.google ยัง redirect ผ่าน)
2. **`FLOW_URL`** — `https://flow.google.com/` เปิดปลายทางตรง ๆ ดีกว่าให้ redirect
   เพราะระหว่าง redirect แท็บจะค้างบน URL ที่ตัวกรองไม่รู้จักอยู่ชั่วขณะ
3. **`isFlowTabUrl()`** — ตัวตัดสินเดียวว่า "นี่คือแท็บ Flow" ตัวหา (`ensureTab` ผ่าน
   `accept`) และตัวนับใน `siteStatus` ใช้ตัวเดียวกัน ถ้าแยกกันเขียนวันหนึ่งจะไม่ตรงกัน
   แล้วเกิดอาการ "เปิดแท็บใหม่ได้แต่ปิดไม่เป็น" กัน `accounts.google.com` ไว้ด้วย —
   นั่นคือหน้าล็อกอินที่แท็บ Flow เด้งผ่าน ไม่ใช่แท็บที่ควรไปยุ่ง
4. **`isFlowMarketingUrl()`** — `flow.google.com/` เด้งไป `/about` เมื่อ Google ไม่ถือว่า
   ล็อกอิน หน้านั้นเป็นหน้าโฆษณา **ไม่มี grecaptcha เลย** เจอแล้วต้องพากลับ `FLOW_URL`
   ก่อน ห้ามนับเป็นแท็บที่ใช้ได้
5. **cookie อ่านสองโดเมน** — `["labs.google", "flow.google.com"]` เพราะ session cookie
   ไปตั้งอยู่โฮสต์ไหนขึ้นกับว่าล็อกอินผ่านหน้าไหน
6. **รอ grecaptcha** — แอปโหลด reCAPTCHA แบบ lazy แท็บที่เพิ่งเปิดยังไม่มี ต้อง poll
   ถึง 20 วินาที และใส่ `location.href` ลงในข้อความ error ด้วย จะได้รู้ทันทีว่าไปยิงหน้าไหน

   > ฉีด `recaptcha/enterprise.js` เองไม่ได้ — `script.src` โดน
   > `This document requires 'TrustedScriptURL' assignment` และต่อให้ผ่าน Trusted
   > Types แล้ว CSP ก็ยังบล็อกอยู่ดี ทางเดียวคือรอให้แอปโหลดเอง

7. **probe เลิกใช้ relay** — `flow.probe` เคยวิ่ง background → `flow.js` → postMessage →
   `flow-api.js` พอ relay ไม่ตอบหลังย้ายโดเมน มันค้างจนครบ timeout 60 วินาทีของ bridge
   โดยไม่บอกสาเหตุ ตอนนี้ใช้ `chrome.scripting.executeScript({world:"MAIN"})` ทอดเดียว
   แบบเดียวกับที่ mint captcha ใช้อยู่ พร้อม timeout ของตัวเอง

## กฎที่ได้จากงานนี้

- **แก้ extension เมื่อไหร่ ต้องขยับเลข version ทุกครั้ง** เลขบน `chrome://extensions`
  เป็นทางเดียวที่บอกว่า Chrome โหลดตัวไหนอยู่ Chrome ไม่ auto-reload extension แบบ unpacked
- **หน้าเว็บย้าย ≠ API ย้าย** แยกให้ออกก่อนลงมือ ไม่งั้นจะไปเขียนใหม่ทั้งกองโดยไม่จำเป็น
- **ยิง endpoint จริงให้ได้ error code ก่อน อย่าอ่านโค้ดเดา** และขุดหา error ดิบด้วย —
  ชั้นบนมักกลืนข้อความจริง (`FLOW_CAPTCHA_FAILED` ไม่บอกอะไร แต่
  `grecaptcha.enterprise not ready at https://flow.google.com/about` บอกทุกอย่าง)

## แผนสำรอง (ยังไม่ต้องใช้)

หน้าเว็บใหม่คุยกับ backend ผ่าน Boq RPC ซึ่งเป็นคนละเส้นกับ API ที่เราใช้ ถ้าวันหนึ่ง
`labs.google/fx/api/*` ตายจริง ค่อยย้ายมาเส้นนี้:

```http
POST https://flow.google.com/_/AiSandboxAngularFrontend/data/batchexecute
     ?rpcids=jHPbke&source-path=/&bl=<build>&f.sid=<session>&hl=th&_reqid=<n>&rt=c
Content-Type: application/x-www-form-urlencoded;charset=UTF-8
X-Same-Domain: 1

f.req=[[["jHPbke","[\"projects/*\",[null,[\"<ชื่อห้อง>\"]],[null,22]]",null,"generic"]]]&at=<xsrf>
```

| rpcid | หน้าที่ |
|---|---|
| `jHPbke` | สร้างห้อง (คืน projectId) |
| `maseQ` | อัปโหลดรูปอ้างอิง (base64 ใน f.req) |
| `ogiZ0b` | เจนภาพ |
| `MZZa6b` | เจนวิดีโอ |
| `jwpduf` | poll |
| `as29s` | อ่าน media + signed URL (`flow-content.google`) |
| `HTrJv` / `yBhWQ` | แคตตาล็อกโมเดล / โมเดลที่เปิดใช้ |

ต้องใช้ค่าจากหน้าเว็บ 3 ตัว อ่านจาก `window.WIZ_global_data`:
`SNlM0e` → `at`, `FdrFJe` → `f.sid`, `cfb2h` → `bl` (เปลี่ยนทุกครั้งที่ Google deploy)

เส้นนี้ **ไม่ใช้ reCAPTCHA** ใช้ `at=` แทน

การถอด response ต้องระวัง เป็น JSON ซ้อน JSON — เดิน bracket ให้สมดุลเอาปลอดภัยกว่า
ใช้ length prefix เพราะ prefix นับเป็น **ไบต์** แต่ JS นับ string เป็น UTF-16 ซึ่ง prompt
ภาษาไทยทำให้สองค่านี้ไม่ตรงกัน ถ้าจะใช้ regex ตัวที่ถูกคือ

```js
/\["wrb\.fr","jHPbke","((?:\\.|[^"\\])*)"/s
```

ห้ามใช้ `(.*?)"` เพราะจะไปหยุดที่ `\"` ที่ escape อยู่ข้างใน แล้ว `JSON.parse` พัง

แคตตาล็อกโมเดลภาพจาก `HTrJv`: `NARWHAL` = 🍌 Nano Banana 2 · `GEM_PIX_2` = Nano Banana Pro ·
`HARBOR_SEAL` = Nano Banana 2 Lite · `GEM_PIX` = Nano Banana
