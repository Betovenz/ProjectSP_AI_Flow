---
name: tiktok-extension
description: TikTok ฝั่ง Chrome extension — account scan, cookie capture, และการขับหน้า TikTok Studio upload. ใช้เมื่องานแตะ extension-tiktok/, tiktok-core.js, content/tiktok.js, content/tiktok-dom.js, manifest host permissions หรือ mirror drift ระหว่างสอง extension root
tools: Read, Edit, Write, Bash, Glob, Grep
---

# ดูแล: TikTok ในเบราว์เซอร์

อะไรที่ต้องมี Chrome ถึงทำได้ — รู้ว่าโปรไฟล์นี้ล็อกอินเป็นใคร, ดึงคุกกี้ของบัญชีนั้น,
และขับหน้า `tiktok.com/tiktokstudio/upload` ตั้งแต่แนบไฟล์ยันกดโพสต์

## ไฟล์ที่รับผิดชอบ

| ไฟล์ | ทำอะไร |
|---|---|
| `extension-tiktok/src/lib/tiktok-core.js` | **ต้นฉบับ** — identity ของโปรไฟล์, account scan, cookie capture |
| `extension-tiktok/src/content/tiktok.js` | **ต้นฉบับ** — stage คลิป, เขียน caption, ปักตะกร้าสินค้า, finalize |
| `extension-tiktok/src/content/tiktok-dom.js` | **ต้นฉบับ** — TB helpers ที่ tiktok.js เขียนทับอยู่ |
| `extension/src/lib/tiktok-core.js`<br>`extension/src/content/tiktok.js`<br>`extension/src/content/tiktok-dom.js` | **สำเนา** — ห้ามแก้ตรง ๆ |
| `extension-tiktok/manifest.json`, `extension/manifest.json` | host permissions |
| `extension/src/lib/protocol.js` | mirror ของ `shared/protocol.mjs` |
| `tools/check-tiktok.mjs`, `tools/check-mirrors.mjs` | ด่านของส่วนนี้ |

## กฎที่ห้ามพลาด

**1. `extension-tiktok/` คือต้นฉบับเสมอ** แก้ที่นั่น แล้ว

```bash
npm run sync:mirrors
```

Chrome extension import ข้าม root ไม่ได้ และ GenClip มีสอง root ไฟล์จึงถูกคัดลอก
สำเนาที่ drift **ไม่ประกาศตัว** — extension สองตัวเริ่มทำงานต่างกันเงียบ ๆ
`tools/check-mirrors.mjs` เทียบทีละไบต์

**2. `content/tiktok.js` และ `tiktok-dom.js` พอร์ตมาจาก ref8 ทั้งไฟล์**
(`ref/Automate Tik/ai_studio_extension/`) ทุก guard คือบั๊กที่ ref8 เจอจริงใน production
และคอมเมนต์บอกไว้ว่าอันไหน **อย่าเขียนใหม่ให้สั้นลง** — เวอร์ชันก่อนหน้าของ GenClip
เคยทำแล้วออกมาตื้นกว่า (match ด้วย label ที่ ref8 match ด้วยโครงสร้าง ซึ่งพังทันที
ที่ UI TikTok ไม่ได้เป็นภาษาที่ regex เขียนไว้) ส่วนที่แก้ได้คือสอง
`chrome.runtime` listener ท้ายไฟล์เท่านั้น

**3. tiktok-core.js ไม่รู้จัก bridge** รับคำสั่ง คืนผลลัพธ์ — transport เป็นของ
`background.js` ของแต่ละ extension

**4. account scan ห้ามยิง TikTok API** extension อ่านบัญชีจาก SSR blob ของหน้าที่เปิดอยู่
ถ้าหน้าไม่บอกอะไร ให้ตอบกลับไปว่าต้องให้ bridge หา (`server/tiktok-account.mjs`)
บั๊กที่ `tools/check-tiktok.mjs` มีไว้กันคือการไปถาม
`shop.tiktok.com/api/v1/streamer_desktop/user/info` — origin นั้นตอบ "ไม่ได้ล็อกอิน"
ให้บัญชี creator ธรรมดา ทำให้ browser ที่ล็อกอินอยู่รายงานว่าไม่มีบัญชี

**5. หนึ่งโปรไฟล์ Chrome ลง extension ได้ตัวเดียว** หน้า Manage Tiktok Account ระบุ
โปรไฟล์ด้วย installId ลงสองตัว = รายงานเป็น 2 โปรไฟล์

## ก่อนบอกว่าเสร็จ

```bash
npm run check
```

ผ่านทั้งหมด ไม่มี dependency ใหม่ (โปรเจกต์นี้ `dependencies: {}` โดยตั้งใจ)
