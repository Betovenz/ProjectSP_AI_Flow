# GenClip Studio — UI Spec ฉบับเต็ม (flow + ทุกหน้า ทุกปุ่ม ทุก FX)

> อ้างอิงซอร์ส ณ 19 ก.ย. 2026: `web/index.html` (1,307 บรรทัด) · `web/app.js` (5,575) · `server/bridge.mjs` · `server/runner.mjs` · `server/fx.mjs` · `server/merge-runner.mjs` · `server/media-store.mjs` · `shared/catalog.mjs` · `shared/prompt.mjs`
> ตรวจแล้วว่า id ทุกตัวในเอกสาร (198 ตัว) ยังอยู่ใน markup ปัจจุบัน · FX 12 ตัว · โมเดลวิดีโอ 9 · ตัวเลือก direction ครบตามจำนวนใน catalog
>
> **ส่วน A** = ลำดับ flow / ข้อมูล / สถานะ (อ่านก่อนออกแบบ) · **ส่วน B** = inventory ทุกหน้า ทุกปุ่ม ทุกฟิลด์ ทุก FX (ใช้ตอนวาดแต่ละหน้า) · ภาคผนวก = ตัวเลขสรุป + สิ่งที่ UI เดิมยังบอกไม่ตรง
> ไฟล์นี้แทน `UI_FLOW.md` และ `UI_INVENTORY.md` — ใช้ไฟล์เดียวส่งให้เครื่องมือออกแบบ

---

# ส่วน A — Flow การทำงาน

## A1. ภาพรวมระบบ

```
 [Chrome + Extension]  ⇄  [bridge :port  (Node)]  ⇄  [web UI]
   Shopee / TikTok /        store  (data/genclip.json)      SSE /api/events
   Google Flow tabs         runner (คิวเจน)                 fetch /api/*
                            merge-runner (ffmpeg)
                            post-runner (adb / TikTok web)
 [มือถือ Android ผ่าน adb]  ⇄  post-runner
```

- **UI เป็น SPA หน้าเดียว** สลับ `section[data-page]` ด้วย `goto(page)` ไม่มี router/URL
- **ข้อมูลทั้งหมดมาจาก SSE** `GET /api/events` → event `state` ส่ง snapshot ทั้งก้อนทุกครั้งที่อะไรเปลี่ยน UI แค่ re-render (ไม่มี local state ที่ต้อง sync เอง ยกเว้น draft ที่กำลังแก้)
- **ทุก action = `POST /api/...`** แล้วรอ state ใหม่ไหลกลับมา ไม่ต้องอ่าน response เพื่ออัปเดตจอ
- **Modal ร่วม 5 ชุด**: log เต็มจอ · ดูวิดีโอ · ask (ถามข้อความ) · confirm · halt (Shopee ติด captcha)

### A1.1 Snapshot ที่ UI ได้รับ (`state`)

| key | ใช้โดยหน้า |
|---|---|
| `service`, `version`, `mediaDir`, `dataDir` | ตั้งค่า / status bar |
| `ext` (extension เชื่อมอยู่ไหม, จำนวนแท็บ Flow, สถานะ Shopee) | status bar ล่างซ้าย |
| `runner` (running, autoRun, lanes) | Jobs Queue · chip `queue N/N` บนขวา |
| `settings` (AI provider/key มีหรือไม่, tts, merge rules, fx) | ตั้งค่า · Merge |
| `presets`, `activePresetId` | Setting Prompt · ใช้ตอนส่งเข้าคิว |
| `products`, `lastSearch` | หาสินค้า · Showcase |
| `jobs`, `jobsTotal` | Jobs Queue |
| `mergeJobs` | Merge Clip |
| `reviewClips`, `reviewClipsTotal` | ดึงคลิปรีวิว |

หน้าที่มีข้อมูลนอก snapshot จะ fetch เอง: `/api/library` (Manage Video, dropdown วิดีโอทุกหน้า Post) · `/api/devices` (ทุกหน้าที่ใช้มือถือ) · `/api/history` · `/api/tiktok/*` · `/api/clips/jobs`

---

## A2. Sidebar และการจัดกลุ่ม (`NAV_GROUPS`)

| ลำดับ | กลุ่ม | หน้า (page id) | บทบาทใน flow |
|---|---|---|---|
| 1 | *(แหล่งสินค้า — ไม่มีหัวกลุ่ม)* | หาสินค้า `product` · ดึงสินค้า Showcase `showcase` | **INPUT** — ใส่สินค้าเข้าระบบ |
| 2 | **VDO AI** | Jobs Queue `dashboard` · Setting Prompt `prompt` | **PRODUCE (AI)** — เจนวิดีโอด้วย Google Flow |
| 3 | **VDO Mix-Review** | ดึงคลิปรีวิว `clips` · Merge Clip `merge` | **PRODUCE (รีวิว)** — ดึงคลิปรีวิวจริงมาตัดต่อ |
| 4 | **Post Video** | Shopee `postShopee` · Tiktok `postTiktok` · Tiktok Web `postWeb` · Set VDO Device `setDevice` · Manage Device `adb` · Tiktok Account `tiktokAccount` | **OUTPUT** — โพสต์ |
| 5 | *(ไม่มีหัว)* | Manage Video `manage` · ตั้งค่า `settings` | คลังกลาง / ระบบ |

หน้าแรกเมื่อเปิดแอป: `dashboard` (Jobs Queue) · กลุ่มยุบ/กางได้ จำใน localStorage · ปุ่ม ⚙ บนขวา → `settings`

---

## A3. Flow หลัก 3 สาย

```
                     ┌──────────────┐
   หาสินค้า ─────────►│  products    │◄──────── ดึงสินค้า Showcase
   (Shopee)          │  (store)     │          (TikTok)
                     └──────┬───────┘
          ┌─────────────────┼──────────────────┐
          ▼                                    ▼
   [สาย A: VDO AI]                     [สาย B: Mix-Review]
   Setting Prompt (ตั้งครั้งเดียว)     ดึงคลิปรีวิว → คิวดึงคลิป
          │                                    │
   ส่งเข้าคิวเจน → Jobs Queue          Merge Clip (ffmpeg + FX)
          │                                    │
          └──────────────┬─────────────────────┘
                         ▼
                 video-final-{SP|TTK}/  +  connect-{SP|TTK}/<order>.json
                         │
                    Manage Video
                         │
        ┌────────────────┼─────────────────┐
        ▼                ▼                 ▼
   Post Shopee      Post Tiktok       Post Tiktok Web
   (มือถือ adb)     (มือถือ adb)      (Chrome extension)
        ▲                ▲
   Set VDO Device / Manage Device / Tiktok Account (เตรียมเครื่อง/บัญชี)
```

**สินค้า 1 ตัว = 1 `orderNumber`** ใช้เป็นชื่อไฟล์ทุกขั้น (`images-SP/<order>-scene1.jpg`, `video-SP/…`, `video-final-SP/<order>.mp4`, `connect-SP/<order>.json`) · แหล่ง Shopee = suffix `SP`, TikTok showcase = `TTK` แยกโฟลเดอร์กันทุกชั้น

---

## A4. ลำดับการใช้งานตั้งแต่ต้นจนจบ (happy path)

| # | หน้า | ทำอะไร | ผลลัพธ์ที่เกิด | ทำครั้งเดียว/ทุกรอบ |
|---|---|---|---|---|
| 0 | ตั้งค่า | ใส่ API key (AI ข้อความ / TTS), ตรวจ ffmpeg + Flow | `settings` | ครั้งเดียว |
| 0 | Setting Prompt | สร้าง/แก้ชุด Prompt เลือกโมเดล จำนวนฉาก ทิศทาง กด **ตรวจ Flow** / **ทดสอบสร้างรูป** | `presets[]` + `activePresetId` | ครั้งเดียว (แก้เมื่ออยากเปลี่ยนสไตล์) |
| 0 | Manage Device / Tiktok Account | สแกนมือถือ adb · สแกนบัญชี TikTok ใน Chrome | `devices`, `tiktok channels` | ครั้งเดียว |
| 1 | หาสินค้า **หรือ** Showcase | วางลิงก์/คำค้น → ดึงข้อมูลสินค้า (ผ่าน extension ใน Chrome) | `products[]` (ชื่อ แบรนด์ รูป จุดขาย ตัวเลือก ค่าคอม) | ทุกรอบ |
| 2A | หาสินค้า → **ส่งเข้าคิวเจน** | ☑ เลือกสินค้า → กด | `jobs[]` status `queued` (copy preset + product ลง job) → auto goto `dashboard` | ทุกรอบ |
| 3A | Jobs Queue | กด **เริ่ม** (หรือเปิด **เริ่มอัตโนมัติ**) | runner เจนตามลำดับ (ดู §A5) → `done` | ทุกรอบ |
| 2B | หาสินค้า → **ส่งไปดึงคลิปรีวิว** | ☑ เลือก → กด → auto goto `clips` | คิวดึงคลิป | ทุกรอบ |
| 3B | ดึงคลิปรีวิว | **เริ่ม** → extension ดึงคลิปรีวิวจาก Shopee ลงเครื่อง (+ AI เขียนแคปชั่นได้) | `reviewClips[]` ไฟล์ใน `video-SP/` | ทุกรอบ |
| 4B | Merge Clip | ตั้ง FX / กรอบ / เพลง / ความยาว → **เริ่ม** (หรือ **เริ่มอัตโนมัติ**) | `mergeJobs[]` → `video-final-SP/<order>.mp4` | ทุกรอบ |
| 5 | Manage Video | ดูคลังรวมทั้ง 2 สาย กรองปลายทาง/สถานะโพสต์ ลบ | — | ตรวจ |
| 6 | Set VDO Device | เลือกปลายทาง (TikTok/Shopee) กระจายวิดีโอให้เครื่อง | คิวโพสต์ต่อเครื่อง | ทุกรอบ (หลายเครื่อง) |
| 6' | Post Shopee / Post Tiktok / Tiktok Web | เลือกวิดีโอ + แคปชั่น → **ส่งงานโพสต์** | post jobs → มือถือ/Chrome โพสต์ → connect log ถูกอัปเดตว่าโพสต์แล้ว | ทุกรอบ (เครื่องเดียว/ทดสอบ) |

**ทางลัดอัตโนมัติ** ที่ทำให้กดน้อยที่สุด: Jobs Queue *เริ่มอัตโนมัติ* + Merge *เริ่มอัตโนมัติ* + ดึงคลิป *เริ่มอัตโนมัติ* + autosearch → ระบบไหลจากสินค้าไปถึง video-final เองโดยไม่ต้องกดต่อ

---

## A5. สาย A — VDO AI: สิ่งที่เกิดใน 1 job (runner)

Job 1 ตัว = สินค้า 1 ตัว × ชุด Prompt ที่ active ตอนส่ง (copy ลง job แล้ว แก้ preset ทีหลังไม่กระทบงานที่ส่งไปแล้ว)

```
queued ──(lane ว่าง)──► running ──► done
                          │            ▲
                          ├── failed ──┘ (ปุ่ม ทำใหม่ / Retry ที่ล้มเหลว → queued)
                          └── cancelled (ปุ่ม ยกเลิก)
```

ลำดับภายใน `running` (ทุกขั้นผ่าน extension → Google Flow):

| ขั้น | ทำอะไร | หมายเหตุสำหรับ UI |
|---|---|---|
| 0 | ตรวจ ffmpeg ถ้ามี >1 ฉาก | fail ก่อนเสียเครดิต |
| 1 | เปิด session Flow (cookie/token ใช้ร่วมทุก lane) + **สร้างห้อง Flow ชื่อตามชื่อสินค้า** (1 ห้อง/งาน) | ห้องเปลี่ยนได้กลางทางถ้าถูก retry จนหมด (สูงสุด 5 ห้อง/งาน) |
| 2 | อัปโหลดรูปสินค้าอ้างอิง | |
| 3 | **Phase 0** — ภาพตัวละคร 1 ใบ (เฉพาะโหมด "ใช้ตัวละครตัวเดียวกัน") | `characterImageUrl` โชว์ได้ |
| 4 | **Phase 1** — ภาพเฟรมแรกของ *ทุก* ฉาก (โหมดไม่ต่อเนื่อง) / *เฉพาะฉาก 1* (โหมดต่อเนื่อง) | `scenes[i].imageUrl` |
| 5 | **Phase 2** — วิดีโอต่อฉาก: ไม่ต่อเนื่อง = เจนขนานได้ / ต่อเนื่อง = extend ทีละ hop จากคลิปก่อนหน้า (สูงสุด 3 ฉาก) | `scenes[i].videoUrl`, `mediaCheckpoints[]` |
| 6 | บันทึกไฟล์ทุกฉากลงเครื่องทันทีที่เสร็จ (ไม่รอจบงาน) | ปิดแอปกลางทางไม่เสียคลิปที่จ่ายแล้ว |
| 7 | >1 ฉาก → รวมด้วย ffmpeg ในเครื่อง → `video-final-*/<order>.mp4` + เขียน `connect-*/<order>.json` (`aiLabel: true`, แคปชั่น) | |

**Prompt ที่ใช้ต่อฉาก** (`shared/prompt.mjs`): บล็อกหัวของแต่ละฉากมี default ตามลำดับ (ฉาก 1 ห้ามพูดชื่อสินค้า → ฉาก 2 พูดแบรนด์ → … → ฉากสุดท้ายปิดการขาย) แก้ได้รายฉากในหน้า Setting Prompt · ตัวแปรที่ใส่ในกล่องได้: `{สินค้า}` `{แบรนด์}` `{หมวดสินค้า}` `{จำนวนวินาที}`

**ค่าที่ UI ต้องแสดงต่อ job**: ชื่อ/รูปสินค้า · orderNumber · โมเดล · จำนวนฉาก+โหมด · สถานะ · progress ต่อฉาก (ภาพ→วิดีโอ) · error (ภาษาไทย) · ปุ่มเดียวสลับตามสถานะ (ยกเลิก / ทำใหม่) · คลิปที่เสร็จล่าสุด (history)

---

## A6. สาย B — Mix-Review

### A6.1 ดึงคลิปรีวิว (`clips`)

2 ทางเข้า:
- **จากหน้าหาสินค้า** — ส่งสินค้าที่เลือกมาเข้าคิวดึงคลิป
- **autosearch** — ใส่คำค้นหลายคำ + ตัวกรอง (ค่าคอม ยอดขาย ราคา คะแนน Mall ของฟรี) → ระบบค้น Shopee เอง สุ่มหน่วงระหว่างคำ · เปิด "AI คิดคำค้นให้" ได้ (ต้องมี key AI ข้อความ)

คิวดึงคลิป: `queued → running → done/failed` มีปุ่ม เริ่ม / เริ่มอัตโนมัติ / ลองใหม่ที่พลาด / ล้างคิว · ระหว่างทางถ้า Shopee ติด captcha → แถบ **halt** (เปิดแท็บ → แก้เอง → ดึงข้อมูลต่อ) ซึ่งโผล่ได้ทั้งหน้านี้และหน้าหาสินค้า

ผลลัพธ์: `reviewClips[]` ต่อสินค้า (จำนวนคลิป, ความยาวรวม, แคปชั่น) — **AI เขียนแคปชั่น+แฮชแท็กใหม่** ได้จากปุ่มเดียว

### A6.2 Merge Clip (`merge`)

รายการ = สินค้าที่มีคลิปรีวิวพร้อม · ☑ เลือก → **เริ่ม** หรือเปิด **เริ่มอัตโนมัติ** (merge ทันทีที่คลิปมาถึง)

ตัวตั้งค่าที่อยู่ในหน้า (ทั้งหมดเก็บใน `settings`, ใช้กับทุกงาน ไม่ผูกกับสินค้า):
- **แผง FX 12 ตัว** (chip เปิด/ปิด) + สวิตช์แม่ + เสียงพากย์ AI (ต้องมี key ทั้ง AI ข้อความ และ TTS) + 🧪 ทดสอบสร้างคลิป
- **กฎ merge** (rail ขวา): กรอบวิดีโอ 3 ชั้น (ไม่มี/เลือกไฟล์/สุ่มจากโฟลเดอร์) · ความยาวสูงสุด · เพลง (ระบบ/เงียบ/คลัง) · Export preset · สลับลำดับ · ลบต้นทางหลัง merge · ตรวจ ffmpeg

สถานะ mergeJob: `queued → running (progress %) → done / failed / cancelled` · ปุ่มในแถว: เปิดไฟล์ / ลองใหม่ / ยกเลิก

ผลลัพธ์: `video-final-*/<order>.mp4` + connect log (`aiLabel: false`) → เข้า Manage Video / dropdown หน้า Post เหมือนสาย A

---

## A7. สาย OUTPUT — Post Video

### A7.1 เตรียมเครื่อง/บัญชี (ทำครั้งเดียว)

| หน้า | ทำอะไร | ข้อมูล |
|---|---|---|
| Manage Device `adb` | สแกนมือถือผ่าน adb · ตั้งชื่อ/อันดับ · ทดสอบเครื่อง · หยุดรับงาน · คำสั่งรวม (ปลุกจอ เปิดแอป ล้างไฟล์ รีสตาร์ท adb) | `devices[]` (name, serial, rank, enabled, free space) |
| Tiktok Account `tiktokAccount` | สแกนบัญชี TikTok จากทุกโปรไฟล์ Chrome · ตรวจ session | `channels[]` — ใช้ทั้ง Showcase (input) และ Post Tiktok Web (output) |

### A7.2 กระจายงาน — Set VDO Device `setDevice`

เลือกปลายทาง (TikTok/Shopee) → วิธีกระจาย (เท่ากัน / ตามอันดับ / ตามพื้นที่ว่าง) → จำนวนต่อเครื่อง → ไม่ซ้ำ → **กระจายงานทั้งหมด** แล้ว **เริ่มคิวโพสต์** · ปรับโควตารายเครื่องด้วย −/+ ก่อนกด

### A7.3 โพสต์

| หน้า | ช่องทาง | โครง |
|---|---|---|
| Post Shopee `postShopee` | มือถือ (adb) | การ์ดเครื่อง (เลือก) → วิดีโอ + แคปชั่น (150 ตัวอักษร) + เว้นระยะ + ขั้นสุดท้าย (หยุดที่หน้าโพสต์ / กดโพสต์เลย) → **ส่งงานโพสต์** / **ทดสอบ 1 เครื่อง** → คิวงานโพสต์ |
| Post Tiktok `postTiktok` | มือถือ (adb) | โครงเดียวกัน + ปักตะกร้าสินค้า |
| Post Tiktok Web `postWeb` | Chrome extension (TikTok Studio) | วิดีโอ + แคปชั่น + ☑ กดโพสต์อัตโนมัติ → **เพิ่มเข้าคิว** → **เริ่ม** |

คิวโพสต์ทุกหน้า: `queued → running → done/failed` · ปุ่ม ยกเลิก / เอาออก / ทำใหม่ · **ป้าย AI** ในแถวมาจาก connect log (สาย A = ติดป้าย AI, สาย B = ไม่ติด) · โพสต์เสร็จ → connect log บันทึกว่าโพสต์ที่ไหนเมื่อไหร่ → Manage Video กรอง "โพสต์แล้ว" ได้

---

## A8. Setting Prompt (`prompt`) — โครงสร้างข้อมูลชุด Prompt

ชุด Prompt (preset) 1 ชุด:

```
{ name, videoModel, imageModel, aspect, sceneCount(=scenes.length), sceneMode,
  textMode, concurrency, characterMode,
  direction: { videoStyle, character, background, speakingStyle, voiceType, speechContentStyle },
  textRulesPrompt, speechRulesPrompt, extraPrompt,            // ชุด prompt วิดีโอ (ว่าง = default)
  imageContentPrompt, imageTextPrompt, imageMandatoryPrompt,  // ชุด prompt ภาพ
  sceneVideoPrompts: ["", "", ...]                            // กล่องต่อฉาก (ว่าง = default ปัจจุบัน)
}
```

**Default ของชุดใหม่ (ปัจจุบัน)**: Veo 3.1 Lite ฟรี 8s · Nano Banana 2 · 9:16 · 2 ฉาก · เพิ่มฉากไม่ต่อเนื่อง · มีข้อความ · 10 คิวพร้อมกัน · ใช้ตัวละครตัวเดียวกัน · Video Style ห้างสรรพสินค้า · Character สาวสวยยิ้มแย้ม

เลย์เอาต์ปัจจุบัน 3 คอลัมน์: **ซ้าย** รายการชุด (+ใหม่) · **กลาง** ฟอร์มตั้งค่า + รายละเอียดคลิป + กล่อง prompt (ชุดภาพ / ชุดวิดีโอ / ต่อฉาก แต่ละกล่องมี badge "Default ปัจจุบัน / กำหนดเอง" + ปุ่ม ↶ กลับ Default) · **ขวา** ตัวอย่าง Prompt ที่แทนค่าแล้วจากสินค้าจริง (🎲 สุ่มสินค้า · เลือกฉาก)

กฎที่ UI ต้องบังคับ:
- โหมดต่อเนื่อง → จำนวนฉากสูงสุด **3** (Flow จำกัด) · โหมดไม่ต่อเนื่อง สูงสุด 10
- ฉาก 2+ ไม่มีข้อความบนภาพเสมอ (ไม่ว่าจะเลือก "มีข้อความ")
- โมเดลที่ใช้ได้ขึ้นกับ tier บัญชี Flow ที่ extension รายงาน (โมเดล "ฟรี" = Ultra x20 เท่านั้น) — ชุดที่บันทึกโมเดลที่ไม่มี ต้อง fallback ให้เห็นชัด
- แก้แล้วยังไม่บันทึก → ปุ่ม "บันทึก *" + ถามก่อนสลับชุด
- ปุ่มตรวจ: **ตรวจ Flow** (ไม่เสียเครดิต, รายงานทีละขั้น: extension → แท็บ → cookie → session → captcha → ห้อง) · **ทดสอบสร้างรูป** (เจนจริง 1 ใบ, เสียเครดิตรูป)

---

## A9. หน้า INPUT — รายละเอียดที่ UI ใหม่ต้องรองรับ

### หาสินค้า (`product`)
- โหมด: **วางลิงก์** (textarea บรรทัดละลิงก์ สูงสุด 3000) / **ค้นหาคำ** (คำ + จำนวนผล 30/60/120)
- ตัวกรองก่อนดึง: ค่าคอม% ยอดขาย ราคาสูงสุด คะแนน ☑ค่าคอมพิเศษ ☑Mall · จำนวนรูปอ้างอิงต่อสินค้า
- ระหว่างดึง: progress + ปุ่มหยุด · ติด captcha → halt modal
- ตาราง: ☑ · รูป · ชื่อ · ราคา · ค่าคอม · ยอดขาย · คะแนน · แหล่ง (SP) · pager
- action ต่อชุดที่เลือก: ดึงค่าคอม · ลบ · ล้างทั้งหมด · **ส่งเข้าคิวเจน** · **ส่งไปดึงคลิปรีวิว**

### ดึงสินค้า Showcase (`showcase`)
- เลือกช่อง TikTok (จาก Tiktok Account) → **ดึง showcase** → ตาราง (☑ · รูป · ชื่อ · ราคา · สต๊อก) · ☑ซ่อนหมดสต๊อก
- action: **ส่งเข้าคิวเจน** (แหล่ง = TTK → ไฟล์ไปโฟลเดอร์ `-TTK` และโพสต์ TikTok เท่านั้น)

---

## A10. สถานะที่ต้องโชว์ตลอดเวลา (chrome ของแอป)

| ที่ | แสดง | มาจาก |
|---|---|---|
| Status bar ล่างซ้าย | Extension เชื่อม/ไม่เชื่อม (เวอร์ชัน) · Google Flow (จำนวนแท็บ) · Shopee (www / affiliate) | `state.ext` |
| chip บนขวา | `queue N/N` + จุดสีกำลังรัน | `state.runner`, `jobs` |
| Log | ทั่วไป / Dev · กรอง · คัดลอก · เต็มจอ · follow — มีทั้ง log รวม (Jobs Queue) และ log เฉพาะหน้า (clips, merge, adb) | `/api/log` + SSE |
| Toast | ผลของทุก action (สำเร็จ/ล้มเหลว ภาษาไทย) | response ของ POST |
| SSE หลุด | ต้องโชว์ว่า bridge ตาย (EventSource reconnect เอง) | `error` event |

---

## A11. ตารางหน้า ↔ API (สำหรับต่อ backend เดิม)

| หน้า | อ่าน | เขียน |
|---|---|---|
| หาสินค้า | `state.products` | `POST /api/scan` `/api/search` `/api/search/items` `/api/products` (ลบ/ล้าง) `/api/products/commission` `/api/shopee/resume` `/api/shopee/probe` |
| Showcase | `GET /api/tiktok/channels` `/api/tiktok/showcase/items` | `POST /api/tiktok/showcase` `/api/tiktok/showcase/send` `/api/tiktok/account` |
| Jobs Queue | `state.jobs` `GET /api/history` `/api/log` | `POST /api/jobs` (สร้าง) `/api/jobs/cancel` `/api/jobs/retry` `/api/jobs/caption` `/api/queue/run` `/api/queue/stop` |
| Setting Prompt | `state.presets` `GET /api/preview` | `POST /api/presets` `/api/presets/active` `/api/flow-check` `/api/test-image` |
| ดึงคลิปรีวิว | `GET /api/clips/jobs` `/api/clips/presets` `/api/clips/seen` | `POST /api/clips/queue` `/start` `/stop` `/retry` `/cancel` `/resume` `/autosearch` `/autosearch/stop` `/ai-keywords` `/ai-search` `/ai-search/stop` `/recaption` `/export` |
| Merge Clip | `state.mergeJobs` `state.settings` `GET /api/merge/jobs` | `POST /api/merge/start` `/stop` `/cancel` `/auto` `/test` `/overlay` `/overlay/folder` `/music/folder` `/api/ffmpeg-check` `/api/settings` |
| Manage Video | `GET /api/library` | `POST /api/library` (ลบ) `/api/open-folder` |
| Post Shopee / Tiktok / Web · Set VDO Device | `GET /api/devices` `/api/library` `/api/tiktok/status` | `POST /api/post` `/api/tiktok/publish` `/api/tiktok/stage` |
| Manage Device | `GET /api/devices` | `POST /api/devices` (scan/reconnect/rank/command/adopt/remove) |
| Tiktok Account | `GET /api/tiktok/channels` | `POST /api/tiktok/account` |
| ตั้งค่า | `state.settings` `state.version` `mediaDir` `dataDir` | `POST /api/settings` `/api/ai/test` `/api/tts/preview` `/api/ffmpeg-check` `/api/flow-check` |

---

## A12. ข้อเสนอสำหรับ UI ใหม่ (จากการอ่าน flow)

1. **จัด nav ตามลำดับงานจริง**: INPUT → PRODUCE (2 สาย) → LIBRARY → POST → SETUP — ตอนนี้ Manage Video / ตั้งค่า / Manage Device ลอยอยู่ปลายรายการ ทั้งที่ Manage Device + Tiktok Account เป็น "setup ครั้งเดียว" ควรอยู่กับตั้งค่า
2. **หน้า Post 3 หน้าใช้โครงเดียวกัน 90%** (เครื่อง → วิดีโอ → แคปชั่น → ระยะ → ส่ง → คิว) ทำเป็น 1 หน้า + แท็บปลายทาง ลดโค้ดและความสับสน
3. **halt captcha** โผล่ได้จาก 2 หน้า (หาสินค้า / ดึงคลิป) — ควรเป็น banner ระดับแอป ไม่ใช่ของหน้าใดหน้าหนึ่ง
4. **Setting Prompt หนักที่สุด** (ฟอร์ม + 6 dropdown + 6 กล่อง prompt + กล่องต่อฉาก + preview) — แยกเป็น 2 ชั้น: "พื้นฐาน" (โมเดล/ฉาก/ทิศทาง) กับ "ขั้นสูง" (กล่อง prompt) โดยกล่องต่อฉากแสดงตาม `scenes.length` และ badge Default/กำหนดเอง ต้องคงไว้
5. **Job card ควรโชว์ phase** (ตัวละคร → ภาพฉาก n/N → วิดีโอฉาก n/N → รวมไฟล์) แทนสถานะคำเดียว เพราะงาน 1 ตัวใช้เวลาหลายนาทีและ error ส่วนใหญ่บอกได้ว่าอยู่ขั้นไหน
6. **ป้าย SP / TTK** ต้องเห็นตั้งแต่หน้าสินค้าจนถึงหน้าโพสต์ เพราะกำหนดว่าไฟล์ไปไหนและโพสต์ที่ไหนได้
7. สิ่งที่ UI เดิมยังบอกไม่ตรง (ค้างแก้) อยู่ในภาคผนวก B ท้ายเอกสาร — เวลารวมโหมดต่อเนื่อง = 8 + 7×(ฉาก−1) ไม่ใช่ ฉาก×8

---

# ส่วน B — Inventory ทุกหน้า ทุกปุ่ม ทุก FX

## B0. โครงแอป

### Sidebar (`NAV_GROUPS`)

| กลุ่ม | หน้า |
|---|---|
| *(ไม่มีหัว — แหล่งสินค้า)* | หาสินค้า · ดึงสินค้า Showcase |
| **VDO AI** | Jobs Queue · Setting Prompt |
| **VDO Mix-Review** | ดึงคลิปรีวิว · Merge Clip |
| **Post Video** | Shopee · Tiktok · Tiktok Web · Set VDO Device · Manage Device · Tiktok Account |
| *(ไม่มีหัว)* | Manage Video · ตั้งค่า |

กลุ่มยุบ/กางได้ (จำใน localStorage)

### Top bar

| ปุ่ม | id | ทำอะไร |
|---|---|---|
| ช่องค้นหา "ค้นหาโปรเจกต์ คลิป หรือเครื่อง" | `#globalSearch` | กรองทั่วแอป |
| chip `queue 0/0` | `#queueChip` | สถานะคิวเจน (จุดสีบอกว่ากำลังรัน) |
| ⚙ (title: ตั้งค่า) | `#settingsBtn` | ไปหน้า **ตั้งค่า** |

### Status bar ล่างซ้าย

GenClip Extension (เวอร์ชัน) · Google Flow (จำนวนแท็บ) · Shopee (www / affiliate) — จุดสีเขียว/แดง ไม่ใช่ปุ่ม

### Modal / overlay ที่ใช้ร่วมกันทุกหน้า

| ชื่อ | ปุ่ม |
|---|---|
| Log เต็มจอ | `#logModeBtnBig` ทั่วไป/Dev · `#logFilter` กรองข้อความ · `#logCopy` คัดลอก · `#logClearBig` ล้าง · `#logFollow` ☑ เลื่อนตามบรรทัดล่าสุด · `#logClose` ✕ |
| ดูวิดีโอ | `#videoClose` ✕ |
| ถามข้อความ (ask) | `#askInput` · `#askOk` ตกลง · `#askCancel` ✕ · `#askCancel2` ยกเลิก |
| ยืนยัน (confirm) | `#confirmOk` ยืนยัน · `#confirmCancel` ยกเลิก |
| Shopee ติด captcha (halt) | `#haltOpenTab` เปิดแท็บ Shopee · `#haltResume` ดึงข้อมูลต่อ · `#haltClose` ปิดไว้ก่อน |
| Pager (ทุกตารางที่มีหลายหน้า) | ‹ · เลขหน้า · › |

---

## B1. หาสินค้า (`product`)

**แถบเลือกวิธีป้อน (segmented)**

| ปุ่ม | ทำอะไร |
|---|---|
| วางลิงค์ | โหมดวางลิงก์ — แสดง `#productUrls` |
| ค้นหาคำ | โหมดคำค้น — แสดง `#searchKeyword` |
| `#intakeGo` ดึงข้อมูลสินค้า | เริ่มสแกน/ค้นหา |

**ฟิลด์**

| ฟิลด์ | id | หมายเหตุ |
|---|---|---|
| ลิงก์สินค้า (textarea) | `#productUrls` | บรรทัดละ 1 ลิงก์ · รับ s.shopee.co.th · สูงสุด 3000 ลิงก์/รอบ |
| คำค้น | `#searchKeyword` | |
| จำนวนผลค้นหา | `#searchLimit` | 30 / 60 / 120 |
| รูปอ้างอิงต่อสินค้า | `#refImages` | จำนวนรูปที่ดึงไปใช้เป็น reference |

**ตัวกรอง (ตั้งค่าการดึงข้อมูล)**

| ฟิลด์ | id |
|---|---|
| ค่าคอมขั้นต่ำ % | `#fCommission` |
| ยอดขาย/เดือนขั้นต่ำ | `#fMonthlySold` |
| ราคาสูงสุด | `#fMaxPrice` |
| คะแนนขั้นต่ำ | `#fMinRating` |
| ☑ เฉพาะสินค้าค่าคอมพิเศษ | `#fOnlyExtraComm` |
| ☑ เฉพาะร้าน Mall | `#fOnlyMall` |
| ล้างเงื่อนไขทั้งหมด | `#filtersReset` |

**ปุ่มจัดการรายการ "สินค้าที่ดึงมา"**

| ปุ่ม | id | ทำอะไร |
|---|---|---|
| เลือกทั้งหมด | `#productSelectAll` | |
| ลบที่เลือก | `#productDelete` | |
| ล้างทั้งหมด | `#productClear` | |
| ดึงค่าคอม | `#productCommission` | ดึง % ค่าคอม affiliate ให้ที่เลือก |
| ดึงข้อมูลต่อ | `#productHaltResume` | หลังแก้ captcha |
| ส่งไปดึงคลิปรีวิว | `#productToClips` | → หน้าดึงคลิปรีวิว |
| ส่งเข้าคิวเจน | `#productToQueue` | → Jobs Queue |
| ☐ ต่อการ์ดสินค้า | (ในแถว) | เลือกรายตัว |

---

## B2. ดึงสินค้า Showcase (`showcase`)

| ปุ่ม/ฟิลด์ | id | ทำอะไร |
|---|---|---|
| ช่อง TikTok (select) | `#showcaseChannel` | เลือกบัญชีที่สแกนไว้ |
| สแกนบัญชี | `#showcaseAddChannel` | หาบัญชีจาก Chrome profile |
| ดึง showcase ของช่องนี้ | `#showcasePull` | |
| ลบช่องนี้ | `#showcaseDeleteChannel` | |
| ☑ ซ่อนสินค้าหมดสต๊อก | `#showcaseHideOos` | |
| เลือกทั้งหมด | `#showcaseSelectAll` | |
| ส่งเข้าคิวเจน | `#showcaseToQueue` | |
| ☐ ต่อรายการ | (ในแถว) | |

---

## B3. Jobs Queue (`dashboard`)

**แถบสถิติบนขวา** — งานเสร็จวันนี้ · ล้มเหลว (ตัวเลข ไม่ใช่ปุ่ม)

**ตัวกรองคิว (pill)** — `QUEUE_FILTERS`: ทั้งหมด · กำลังทำ · รอคิว · ล้มเหลว · เสร็จ + ช่อง `#queueSearch` กรองคิวงาน

**ปุ่มคิว**

| ปุ่ม | id | ทำอะไร |
|---|---|---|
| เริ่ม / หยุด | `#runToggle` | สลับตามสถานะ |
| เริ่มอัตโนมัติ | `#autoRun` | รันทันทีที่มีงานเข้า |
| Retry ที่ล้มเหลว | `#retryFailed` | ทุกงาน failed → queued |
| ล้างงานที่จบแล้ว | `#clearFinished` | |
| ล้างคิว | `#clearQueued` | |
| แคปชั่นโพสต์ | `#queueCaption` | ข้อความ · ถูกบันทึกลง connect log |
| ใส่แคปชั่นให้งานที่แสดงอยู่ | `#queueCaptionApply` | ใส่ให้ทุกงานที่ผ่านตัวกรองตอนนี้ |

**ปุ่มในแถวงาน** (`renderQueue`) — ปุ่มเดียว สลับตามสถานะ: ■ **ยกเลิก** (running/queued) หรือ ↻ **ทำใหม่** (failed/done)

**คลิปที่เจนเสร็จล่าสุด** — รายการ history (คลิกดูวิดีโอ)

**Log การทำงาน** — `#logModeBtn` ทั่วไป/Dev · `#logClear` ล้าง · `#logExpand` ⤢ เต็มจอ

---

## B4. Setting Prompt (`prompt`)

**ชุด Prompt (preset)**

| ปุ่ม | id |
|---|---|
| + ใหม่ | `#presetNew` |
| รายการชุด (คลิกเลือก) | `#presetList` |
| เปลี่ยนชื่อ | `#presetRename` |
| ลบชุด | `#presetDelete` |
| บันทึก | `#presetSave` |
| ตรวจ Flow | `#flowCheck` — ตรวจการเชื่อมต่อทีละขั้น ไม่เสียเครดิต → ผลที่ `#flowCheckSteps` |
| 🧪 ทดสอบสร้างรูป | `#testImage` — เจนรูป 1 ใบจริง → `#testImageShot` |

**ตั้งค่าโมเดล/ฉาก**

| ฟิลด์ | id | ตัวเลือก |
|---|---|---|
| โมเดลวิดีโอ | `#videoModel` | 9 ตัว (ตาราง §B4.1) · label แสดง "· N เครดิต" หรือ "· ฟรี" |
| โมเดลภาพ (เฟรมแรก) | `#imageModel` | NARWHAL = Nano Banana 2 · GEM_PIX_2 = Nano Banana Pro · IMAGEN_3_5 = Imagen 4 |
| อัตราส่วน | `#aspect` | portrait / landscape |
| จำนวนฉาก | `#sceneCount` | ตัวเลข · **ค่าเริ่มต้น 2** · โหมดต่อเนื่องสูงสุด 3 · ไม่ต่อเนื่องสูงสุด 10 |
| วิธีเพิ่มฉาก | `#sceneMode` | `separate` เพิ่มฉากไม่ต่อเนื่อง (ค่าเริ่มต้น) · `extended` เพิ่มฉากแบบต่อเนื่อง |
| ข้อความในวิดีโอ | `#textMode` | `withText` มีข้อความ (AI คิดหัวข้อโฆษณา) (ค่าเริ่มต้น) · `noText` ไม่มีข้อความ (ข้ามขั้นสร้างภาพ) — **มีผลเฉพาะฉากแรก** ฉากต่อเนื่องไม่มีข้อความทุกกรณี |
| จำนวนคิวพร้อมกัน | `#concurrency` | 1–150 · **ค่าเริ่มต้น 10** |

**รายละเอียดคลิป (`#directionGrid`)** — ทุกช่องมี "AI เลือกให้" (ว่าง) และ "✎ กำหนดเอง…"

| ช่อง | ตัวเลือก |
|---|---|
| หน้าตัวละคร (`CHARACTER_MODES`) | สุ่มตัวละคร (ไม่เจนภาพตัวละคร) · ใช้ตัวละครตัวเดียวกัน (เจนภาพตัวละครก่อน) **ค่าเริ่มต้น** |
| Video Style (**ค่าเริ่มต้น ห้างสรรพสินค้า**) | 34: AI เลือกให้ · ถือสินค้า (ไม่พูด) · โรงงานผลิต · ห้างสรรพสินค้า · ถือสินค้าในห้างสรรพสินค้า · โกดัง · ถือสินค้าในโกดัง · เต้น · ทะเล · Summer · สงกรานต์ · ตลาดสำเพ็ง · ของลอย · ใช้งานจริง · โปรโมท · หัวโต · ถือสินค้า · ไลฟ์สด · CGI สินค้ายักษ์ · การ์ตูน 3D · ASMR · Luxury · Vlog · Reaction · นายแบบ · อินฟลูฯ · เนื้อสัมผัส · แกะกล่อง · หน้ากระจก · แฟชั่น · บิวตี้ · รองเท้า · ของใหญ่ · เครื่องมือ |
| Character (**ค่าเริ่มต้น สาวสวยยิ้มแย้ม**) | 15: สาวสวยยิ้มแย้ม · หนุ่มหล่อมั่นใจ · ผู้หญิงวัยกลางคน · ผู้ชายวัยกลางคน · เด็กสาวร่าเริง · เด็กหนุ่มกระตือรือร้น · นักธุรกิจหญิง · นักธุรกิจชาย · แม่บ้านอบอุ่น · พ่อบ้านเท่ๆ · วัยรุ่นหญิงทันสมัย · วัยรุ่นชายทันสมัย · ผู้หญิงสูงวัย · ผู้ชายสูงวัย · อินฟลูเอนเซอร์ |
| Background | 30: ห้องนั่งเล่นสบายๆ แสงธรรมชาติ · สวนหลังบ้าน · ร้านกาแฟน่านั่ง · ห้องนอนอบอุ่น · ระเบียงบ้าน วิวสวย · ครัวสะอาด สว่าง · ออฟฟิศทันสมัย · ริมชายหาด · สวนสาธารณะ · ห้างสรรพสินค้า · ดาดฟ้าวิวเมือง · สตูดิโอถ่ายรูป · ร้านอาหารหรูหรา · ฟิตเนสสมัยใหม่ · ห้องสมุดเงียบสงบ · โฮมออฟฟิศมินิมอล · ห้องรับแขกโมเดิร์น · ห้องทำงานสไตล์ญี่ปุ่น · มุมอ่านหนังสือริมหน้าต่าง · คาเฟ่วินเทจ · ห้องครัวโมเดิร์นลอฟท์ · ห้องนอนมินิมอลสีขาว · ริมสระน้ำรีสอร์ท · หาดทรายขาวน้ำทะเลใส · ภูเขาวิวสวย · ป่าไม้ร่มรื่น · สวนดอกไม้ · โชว์รูมสินค้า · โรงแรมหรู · สปาผ่อนคลาย |
| Speaking Style | 11: ตื่นเต้น · มืออาชีพ · เป็นมิตร · มีพลัง · สงบ · โน้มน้าว · ตลกขบขัน · ให้ข้อมูล · ดราม่า · สบายๆ · แร็พเปอร์ |
| ลักษณะเสียง | 20: ชาย 10 แบบ (วัยรุ่น · หนุ่ม · วัยกลางคน · สูงอายุ · เสียงทุ้ม · เสียงสูง · กระตือรือร้น · เสียงนุ่มสุขุม · พิธีกร · นักพากย์) + หญิง 10 แบบ (วัยรุ่น · สาว · วัยกลางคน · สูงอายุ · เสียงหวาน · เสียงใส · กระตือรือร้น · เสียงนุ่มนวล · พิธีกร · นักพากย์) |
| สไตล์บทพูด | 5: สายบอกโปร · เน้นการตัดสินใจ · เล่าสินค้า · พูดรายละเอียด · พูดอีสาน |

**กล่อง Prompt ที่แก้ได้ (`FLOW_PROMPT_BLOCKS` + กล่องต่อฉาก)** — ทุกกล่องมี badge `Default ปัจจุบัน` / `กำหนดเอง` และปุ่ม **↶ กลับ Default** · ค่าว่างที่บันทึก = ใช้ default ปัจจุบันของระบบ (อัปเดต default แล้วได้ของใหม่เอง) · textarea สูงสุด 5,000 ตัวอักษร

| กลุ่ม | กล่อง | key | หมายเหตุ |
|---|---|---|---|
| Prompt ภาพ | รูปแบบภาพ | `imageContentPrompt` | ระบบเติมคำขึ้นต้น + Background จาก Video Style ให้เองโดยไม่แสดงในกล่อง |
| | Text สำหรับโหมดมีข้อความ | `imageTextPrompt` | ใช้เมื่อ "มีข้อความ" เท่านั้น |
| | ส่วนข้อห้าม | `imageMandatoryPrompt` | |
| Prompt วิดีโอ | 1. ชุดตัวหนังสือ | `textRulesPrompt` | ใช้กับฉาก 1 เท่านั้น |
| | 2. ชุดบทพูด | `speechRulesPrompt` | จำนวนคำคำนวณจากวินาทีของโมเดล |
| | 3. ชุดข้อห้าม | `extraPrompt` | ลบจนว่าง = ไม่ส่งชุดนั้น |
| Prompt วิดีโอต่อฉาก | Prompt วิดีโอฉาก N (· Original / · Extended ครั้งที่ N) | `sceneVideoPrompts[i]` | 1 กล่องต่อฉากตาม `จำนวนฉาก` · แทนเฉพาะ "ส่วนคำสั่งฉาก" ข้อมูลสินค้า/บทพูด/ข้อห้ามยังต่อท้ายให้ · ตัวแปรที่ใช้ได้ `{สินค้า}` `{แบรนด์}` `{หมวดสินค้า}` `{จำนวนวินาที}` |

Default ของกล่องต่อฉาก (บันได): ฉาก 1 ห้ามพูดชื่อสินค้า → ฉาก 2 ต้องพูดแบรนด์ → ฉาก 3 ชื่อสินค้าเต็ม+จุดขาย → 4 วิธีใช้ → 5 ตัวเลือก/เหมาะกับใคร → 6 ความรู้สึกหลังใช้ → 7 สถานการณ์ที่ช่วยได้ → **ฉากสุดท้าย (เมื่อ ≥3 ฉาก) = ฉากปิด CTA** · ฉาก 2+ ขึ้นต้นด้วย `*ห้ามมีข้อความอะไรปรากฎ` · โหมดต่อเนื่องเพิ่มบรรทัด "ต่อเนื่องจากเฟรมสุดท้าย…"

**ตัวอย่าง Prompt (ขวา)** — `#previewReroll` 🎲 สุ่มสินค้า · `#previewScene` เลือกฉากที่พรีวิว · แสดง ข้อมูลสินค้าที่ถูกแทนค่า / Prompt ภาพ / Prompt วิดีโอ

### B4.1 โมเดลวิดีโอทั้ง 9 (`FLOW_VIDEO_MODELS`)

| id | label | family | วินาที | เครดิต | tier | โมเดลตอนต่อฉาก (`extendModel`) |
|---|---|---|---|---|---|---|
| abra_r2v_4s | Omni Flash 4s | r2v | 4 | 7 | ทุก tier | abra_extension |
| abra_r2v_6s | Omni Flash 6s | r2v | 6 | 10 | ทุก tier | abra_extension |
| abra_r2v_8s | Omni Flash 8s | r2v | 8 | 12 | ทุก tier | abra_extension |
| abra_r2v_10s | Omni Flash 10s | r2v | 10 | 15 | ทุก tier | abra_extension |
| veo_3_1_r2v_lite_low_priority ★ค่าเริ่มต้น | Veo 3.1 Lite ฟรี 8s | r2v | 8 | **0** | x20 | veo_3_1_extension_lite_low_priority |
| veo_3_1_r2v_lite | Veo 3.1 Lite 8s | r2v | 8 | 5 | ทุก tier | veo_3_1_extension_lite |
| veo_3_1_i2v_lite_low_priority | Veo 3.1 I2V Lite ฟรี 8s | i2v | 8 | **0** | x20 | veo_3_1_extension_lite_low_priority |
| veo_3_1_i2v_lite | Veo 3.1 I2V Lite 8s | i2v | 8 | 5 | ทุก tier | veo_3_1_extension_lite |
| veo_3_1_i2v_s_fast_portrait_ultra | Veo 3.1 I2V Fast 8s | i2v | 8 | 10 | ทุก tier | veo_3_1_extension_lite |

โมเดลต่อฉากไม่อยู่ในดรอปดาวน์ — ถูกเลือกอัตโนมัติจากโมเดลฉากแรก · ฉากต่อเนื่องยาว **7 วินาที** (วัดจริง) ไม่ใช่ 8

---

## B5. ดึงคลิปรีวิว (`clips`)

**ชุดเงื่อนไข** — `#clipPreset` (select) · `#clipPresetSave` บันทึกชุด · `#clipPresetDelete` ลบชุด · `#clipDeckToggle` ยุบแผง ▲

**ค้นหาอัตโนมัติ (autosearch)**

| ฟิลด์ | id | หมายเหตุ |
|---|---|---|
| คำค้น (textarea) | `#clipKeywords` | บรรทัดละคำ |
| ค่าคอมขั้นต่ำ | `#fMinComm` | |
| ยอดขายขั้นต่ำ | `#fMinSold` | |
| ราคาต่ำสุด / สูงสุด | `#fMinPrice` `#cMaxPrice` | |
| คะแนนขั้นต่ำ | `#cMinRating` | |
| จำนวนคลิปต่อสินค้า | `#fVideoCount` | 1–20 |
| จำกัดต่อคำค้น | `#fMaxPerKw` | **0 = ไม่จำกัด** (ค่าเริ่มต้น) นับหลังกรอง |
| หน่วงระหว่างคำ (นาที) | `#fDelayMin` `#fDelayMax` | สุ่มในช่วง |
| ☑ เฉพาะค่าคอมพิเศษ | `#fExtraComm` | |
| ☑ เฉพาะ Mall | `#fMall` | |
| ☑ มีของฟรี | `#fFreeSample` | |
| ☑ ข้ามสินค้าที่เคยดึงแล้ว | `#fSkipSeen` | |
| ☑ ตัดสินค้าที่ไม่มีคลิปออกเอง | `#fDropNoClip` | |

| ปุ่ม | id | ทำอะไร |
|---|---|---|
| autosearch | `#clipAutosearch` | เริ่ม/หยุดค้นหาอัตโนมัติ |
| AI คิดคำค้นให้ | `#clipAiSwitch` | เปิดให้ AI คิดเรื่อย ๆ ครั้งละ 20 คำ |
| คิดเพิ่ม 20 คำ | `#clipAiOnce` | ครั้งเดียว |
| ล้างคำที่คิดแล้ว | `#clipAiClear` | |
| ล้างรายการที่เคยดึง (N) | `#clipSeenClear` | |
| ดึงข้อมูลต่อ | `#deckHaltResume` | หลัง captcha |

**คิวดึงคลิป**

| ปุ่ม | id |
|---|---|
| เริ่ม | `#clipRun` |
| เริ่มอัตโนมัติ | `#clipAutoStart` |
| ลองใหม่ที่พลาด | `#clipRetry` |
| ล้างคิว | `#clipQueueClear` |
| ดึงข้อมูลต่อ | `#clipHaltResume2` |
| เปิดแท็บยืนยัน / ยืนยันแล้ว ทำต่อ | `#clipHaltOpen` `#clipHaltResume` (แถบ captcha) |
| เขียนแคปชั่นใหม่ | `#clipRecaption` — ให้ AI เขียนแคปชั่น+แฮชแท็ก (ไม่มี key = สร้างจากชื่อสินค้า) |
| คัดลอก | `#clipCopy` |

แถวงาน: ☐ เลือก · สถานะ · จำนวนคลิป · แคปชั่น

**log js** — log เฉพาะหน้านี้

---

## B6. Merge Clip (`merge`) — **หน้า FX**

### B6.1 แถบสินค้าที่พร้อม merge

| ปุ่ม | id |
|---|---|
| เลือกทั้งหมด | `#mergeSelectAll` |
| แถวสินค้า | ☐ เลือก · thumb · ชื่อ · shopid/itemid · จำนวนคลิป+ความยาว · สถานะ+progress bar · **เปิดไฟล์** (data-act=open) · **ลองใหม่** (retry) · **ยกเลิก** (cancel) |
| แคปชั่นโพสต์ | `#mergeCaption` — Shopee ตัดที่ 150 ตัวอักษร |
| เริ่ม (N) | `#mergeStart` |
| เริ่มอัตโนมัติ | `#mergeAutoStart` — merge ทันทีที่คลิปมาถึง (`autoMerge`) |

### B6.2 แผงเอฟเฟกต์ (`#fxDeck`)

| ควบคุม | id | ค่าเริ่มต้น | ทำอะไร |
|---|---|---|---|
| ☑ **เอฟเฟกต์** (สวิตช์แม่ `fancyFx`) | `#mFancyFx` | **เปิด** | ปิด = ปิดทั้งชุด ทุก chip ถูกเมิน |
| ตัวนับ | `#fxCount` | | "เปิด N / 12 · สุ่มด้วย seed ของงาน" — นับเฉพาะที่จะรันจริง |
| เปิดหมด | `#fxAll` | | |
| ปิดหมด | `#fxNone` | | |
| ยุบ ▲ / กาง ▼ | `#fxDeckToggle` | | |
| ☑ **เสียงพากย์ AI** | `#mVoiceover` | **ปิด** | เขียนบทจากคอมเมนต์รีวิว (AI text provider) แล้วพากย์ (TTS provider) — ต้องมี key ทั้ง 2 ขั้น |
| 🧪 ทดสอบสร้างคลิป | `#fxTest` | | เรนเดอร์จริงด้วยค่า fx ปัจจุบัน 1 สินค้า ผ่าน runner เดียวกับงานจริง (ทำเครื่องหมาย test ไม่ขึ้นการ์ดสินค้า ไม่ลบต้นทาง) |
| เปิดไฟล์ | `#fxTestOpen` | | เปิดผลทดสอบ (โผล่เมื่อเสร็จ) |
| `#fxNote` | | | คำเตือน: ข้อความไทยต้องมี Chromium / กล้องเคลื่อนใช้กับภาพนิ่งเท่านั้น |
| `#mVoiceNote` | | | บอก provider ที่ใช้พากย์ หรือ ⚠ ยังไม่มี key |

### B6.3 FX ทั้ง 12 ตัว (`FX_KEYS` / `FX_LABEL`) — chip ใน `#fxList`

ทุกตัวที่ "สุ่ม" ใช้ PRNG mulberry32 seed จาก **orderNumber** ของงาน → รันซ้ำงานเดิมได้ผลตัดเหมือนเดิม

| # | key | ป้ายบน chip | ค่าเริ่มต้น | ทำอะไรจริง (ffmpeg) | เงื่อนไข |
|---|---|---|---|---|---|
| 1 | `rhythm` | จังหวะตัดไม่เท่ากัน | **เปิด** | ความยาวแต่ละช็อตคูณจังหวะ `[1.12, 0.9, 1.05, 0.82, 1.18, 0.95]` วนซ้ำ แล้ว rescale ให้ยอดรวมเท่าเดิม | — |
| 2 | `transition` | ทรานซิชันตอนตัด | **เปิด** | `xfade` 0.35s ระหว่างช็อต สุ่มชนิดจาก 10 แบบ: fade · wipeleft · wiperight · wipeup · wipedown · slideleft · slideright · smoothleft · circleopen · dissolve | ต้องมี >1 ช็อต |
| 3 | `flash` | แฟลชตอนตัด | ปิด | สว่างวาบ 2–3 เฟรมตรงรอยตัด | — |
| 4 | `motions` | กล้องเคลื่อน (Ken Burns) | ปิด | `zoompan` สุ่มจาก 9 แบบ: zoomIn · zoomOut · panLeft · panRight · panUp · panDown · diagonal · punchIn · drift (zoom สูงสุด 1.18×) | **ภาพนิ่งเท่านั้น** — คลิปรีวิวเป็นวิดีโอ จะถูกข้ามต่อช็อตและมีคำเตือนใน `#fxNote` |
| 5 | `frame` | กรอบสีเน้น | ปิด | `drawbox` ขอบสีรอบเฟรม | — |
| 6 | `progress` | แถบความคืบหน้า | **เปิด** | `drawbox` ความกว้างผูกกับ t/duration | — |
| 7 | `intro` | การ์ดเปิด | ปิด | การ์ดข้อความ 2 วินาทีต้นคลิป (`CARD_SECONDS`) เป็น input แรกของ concat | **ต้อง Chromium** (`FX_NEEDS_TEXT`) |
| 8 | `outro` | การ์ดปิด / CTA | ปิด | การ์ดข้อความ 2 วินาทีท้ายคลิป | **ต้อง Chromium** |
| 9 | `textfade` | แคปชั่นเฟดเข้า | ปิด | overlay แคปชั่น + fade alpha เข้า/ออก | **ต้อง Chromium** · ต้องมีแคปชั่น |
| 10 | `kinetic` | แคปชั่นเด้งทีละคำ | ปิด | overlay หลายชั้น เหลื่อมเวลาทีละคำ (`enable=between(t,…)`) | **ต้อง Chromium** · ต้องมีแคปชั่น · ถ้าเปิดทั้ง 9 และ 10 ใช้ kinetic |
| 11 | `templates` | เลย์เอาต์แคปชั่น | **เปิด** | สุ่มเลย์เอาต์การ์ดจาก 6 แบบ: topShadow · bottomBar · centerQuote · card · pill · minimal (ปิด = ใช้ bottomBar เสมอ) | มีผลเมื่อมีการ์ด/แคปชั่น |
| 12 | `introSfx` | เสียงเปิดต้นคลิป | ปิด | สุ่ม 1 ใน 3 เสียงสังเคราะห์: whoosh (sine ตก) · swish (pink noise) · riser (sine ขึ้น) mix ใต้เพลง | — |

**ค่าเริ่มต้น = เปิด 4 ตัว** (rhythm · transition · progress · templates) — เป็นชุดที่ไม่ต้องใช้อะไรภายนอก (ไม่ต้อง key / Chromium / คลังเพลง)

**Chromium** — 4 fx ข้อความ (intro · outro · textfade · kinetic) ใช้ Chromium ของ Electron เรนเดอร์ PNG เพราะ `drawtext` ของ ffmpeg วางสระ/วรรณยุกต์ไทยผิด · ถ้ารันโหมด bridge (ไม่มี Electron) chip 4 ตัวนี้จะถูก **disable** พร้อม tooltip เหตุผล

**ป้าย `overlay` = "กรอบวิดีโอ"** อยู่ใน `FX_LABEL` แต่**ไม่ใช่ chip** — เป็นส่วน "กรอบวิดีโอ" ใน §B6.4 · โผล่ในสรุป fx หลัง merge (`fx: จังหวะตัดไม่เท่ากัน, กรอบวิดีโอ`)

### B6.4 กฎการ merge (rail ขวา)

| ควบคุม | id | ตัวเลือก / ค่าเริ่มต้น |
|---|---|---|
| ตรวจ ffmpeg | `#ffmpegCheck` | ไม่เรนเดอร์ · ผลที่ `#ffmpegCheckSteps` (fold `#ffmpegFold`) |
| **กรอบวิดีโอ** (mode) | `#ovMode` | `none` ไม่มี **ค่าเริ่มต้น** · `manual` ใส่กรอบ (เลือกไฟล์เอง) · `auto` อัตโนมัติ (สุ่มจากโฟลเดอร์) |
| ช่องกรอบ 3 ช่อง (`OV_SLOTS`) — **อิสระต่อกัน ใส่พร้อมกันได้** | `#ovSlots` | **กรอบบน** (ชั้น 3 บนสุด) · **กรอบล่าง** (ชั้น 2) · **กรอบเต็มหน้า** (ชั้น 1 ล่างสุด) |
| — โหมด manual ต่อช่อง | | **เลือกไฟล์ / เปลี่ยน** (data-ov=pick, ผ่าน `#ovFile` PNG) · **ลบ** (clear) |
| — โหมด auto ต่อช่อง | | **เลือกโฟลเดอร์ / เปลี่ยน** (browse) · **ลบ** (clearDir) — สุ่ม 1 ไฟล์ต่อการเรนเดอร์ |
| ความยาวสูงสุด | `#mMaxLen` | "45" หรือ "1:30" · คำใบ้ที่ `#mMaxLenHint` |
| เพลงประกอบ | `#mMusic` | `system` เสียงจากระบบ · `none` เงียบ · `folder` เสียงจากคลัง (เลือกเอง) |
| — ช่องคลังเพลง (เมื่อ folder) | `#mMusicSlot` | **เปิดโฟลเดอร์** · **เลือกโฟลเดอร์ / เปลี่ยน** · **ลบ** |
| Export | `#mExport` | 1080×1920 30fps · 1080×1920 60fps · 720×1280 30fps |
| ☑ สลับลำดับคลิปแบบสุ่ม | `#mShuffle` | |
| ☑ ลบคลิปต้นทางหลัง merge | `#mDeleteSource` | ไม่ลบเมื่อเป็นงานทดสอบ |
| `#mergeNote` | | สรุปการตั้งค่า เช่น "ออก 720×1280 30fps · x264 crf 23 · aac 128k" |

**log หน้านี้** — `#mergeLogClear` ล้าง · `#mergeLogExpand` ⤢ · live

### B6.5 สิ่งที่ merge ทำเสมอ (ไม่มีปุ่ม)

- normalise ทุกคลิปให้ตรง preset (scale+crop 9:16, fps, h264) ก่อน concat — คลิปรีวิวขนาดไม่เท่ากันจึงต่อกันได้
- `loudnorm` ระดับเสียง
- เสียงพากย์ (ถ้าเปิด) ดังกว่าเสียงต้นฉบับ
- เขียน connect log ต่อออเดอร์ · `aiLabel: false` (คลิปรีวิวไม่ใช่ AI)

---

## B7. Manage Video (`manage`)

**ตัวกรอง** — ปลายทาง: Shopee · TikTok · ทั้งหมด | สถานะ: ยังไม่โพสต์ · โพสต์แล้ว

| ปุ่ม | id |
|---|---|
| รีเฟรช | `#libRefresh` |
| เลือกทั้งหมด | `#libSelectAll` |
| ลบที่เลือก | `#libDelete` |
| แถว: ☐ · thumb · ชื่อ · **ดู** (play) · **เปิดโฟลเดอร์** (reveal) · ป้ายว่าโพสต์ไปที่ไหนเมื่อไหร่ | |

---

## B8. Post Video → Shopee (`postShopee`)

**เครื่องที่เชื่อมต่อ** — `#psRefresh` รีเฟรช adb · การ์ดเครื่องคลิกเลือก (data-dev)

**ตั้งค่าการโพสต์**

| ฟิลด์ | id | ตัวเลือก |
|---|---|---|
| วิดีโอ | `#psVideo` | จากคลัง video-final |
| ข้อความใต้คลิป | `#psCaption` | Shopee รับ 150 ตัวอักษร |
| เว้นระยะ | `#psSpacing` | ต่อเนื่อง ไม่เว้น · สุ่ม 8–20 นาที · คงที่ 15 นาที |
| ขั้นสุดท้าย | `#psFinalize` | หยุดที่หน้าโพสต์ · กดโพสต์ให้เลย |

| ปุ่ม | id |
|---|---|
| ส่งงานโพสต์ | `#psSend` |
| ทดสอบ 1 เครื่อง | `#psTestOne` |
| หยุดโพสต์ | `#psStop` |
| ล้างที่จบแล้ว | `#psClear` |

**คิวงานโพสต์** — แถว: **ยกเลิก** (running) / **เอาออก** (queued) · **ทำใหม่** · ป้าย AI ตาม connect log (จาก Flow = ติดป้าย AI · จาก merge = ไม่ติด)

---

## B9. Post Video → Tiktok (`postTiktok`)

โครงเดียวกับ Shopee ทุกปุ่ม (`#ptRefresh` `#ptVideo` `#ptCaption` ใส่ #แฮชแท็กได้ `#ptSpacing` `#ptFinalize` `#ptSend` `#ptTestOne` `#ptStop` `#ptClear`) + ปักตะกร้าสินค้า

> **หมายเหตุ:** ยังไม่ได้รับอนุญาตให้ทดสอบสาย TikTok

---

## B10. Post Video → Tiktok Web (`postWeb`)

| ฟิลด์/ปุ่ม | id |
|---|---|
| วิดีโอ | `#postWebVideo` |
| ข้อความใต้คลิป | `#postWebCaption` |
| ☑ กดโพสต์ให้อัตโนมัติ | `#postWebAutoPost` |
| เพิ่มเข้าคิว | `#postWebAdd` |
| เริ่ม | `#postWebRun` |
| ล้างงานที่จบแล้ว | `#postWebClear` |
| แถวคิว: **ยกเลิก / เอาออก** · **ทำใหม่** · **ลบ** | |

ขับ tiktok.com ใน Chrome ผ่าน extension ไม่ใช้มือถือ

---

## B11. Set VDO Device (`setDevice`)

| ฟิลด์/ปุ่ม | id | ตัวเลือก |
|---|---|---|
| ปลายทาง | `#sdDest` | TikTok · Shopee |
| วิธีกระจาย | `#sdMode` | เท่ากันทุกเครื่อง · ตามอันดับเครื่อง · ตามพื้นที่ว่าง |
| ต่อเครื่อง | `#sdPer` | จำนวน |
| ไม่ซ้ำ | `#sdUnique` | เปิด · ปิด |
| เลือกทั้งหมด / ไม่เลือกเลย | `#sdAll` `#sdNone` | |
| อ่านพื้นที่ว่าง | `#sdSpace` | ถามเครื่องจริง |
| คำนวณใหม่ | `#sdRefresh` | |
| กระจายงานทั้งหมด | `#sdRun` | |
| เริ่มคิวโพสต์ | `#sdStart` | |
| แถวเครื่อง: ☐ · อันดับ · พื้นที่ว่าง · **−** ลดโควตา · **+** เพิ่มโควตา | | |

---

## B12. Manage Device (`adb`)

| ปุ่ม | id |
|---|---|
| ค้นหาชื่อ / serial | `#devSearch` |
| สแกนเครื่อง | `#devScan` |
| ต่อเครื่องที่หลุดใหม่ | `#devReconnect` |
| เรียงอันดับอัตโนมัติ | `#devAutoRank` |

**คำสั่งกับหลายเครื่อง** — ปลุกหน้าจอทั้งหมด · เปิดแอป TikTok · เปิดแอป Shopee · ล้างไฟล์ค้าง · ตรวจสถานะเครื่อง · รีสตาร์ท adb · ถอนการเชื่อมต่อ

**แถวเครื่อง** — ชื่อ (แก้ได้) · serial · อันดับ · 🧪 **ทดสอบเครื่อง** · ▶/⏸ **หยุดรับงาน/รับงาน** · 🗑 **ลบออกจากทะเบียน** · **เพิ่ม** (adopt — เครื่องที่เจอแต่ยังไม่ลงทะเบียน)

**adb log**

---

## B13. Tiktok Account (`tiktokAccount`)

| ปุ่ม | id |
|---|---|
| สแกนใหม่ทุกโปรไฟล์ | `#acctScan` |
| ตรวจ session ทั้งหมด | `#acctVerifyAll` |
| แถวบัญชี: ชื่อ · โปรไฟล์ Chrome · **ตรวจ** (verify) · **เปลี่ยนชื่อ** (rename) · **ลบ** (delete) | |

---

## B14. ตั้งค่า (`settings`)

**AI ที่ระบบเรียกใช้**

| กลุ่ม | ฟิลด์ | id | ตัวเลือก |
|---|---|---|---|
| **AI ข้อความ** (เขียนแคปชั่น / คำค้น / **บทเสียงพากย์**) | ผู้ให้บริการ | `#aiProvider` | OpenAI · Google Gemini · OpenRouter |
| | โมเดล (เว้นว่าง = ค่าเริ่มต้น) | `#aiCaptionModel` | เช่น gpt-4o-mini · ค่าเริ่มต้น: openai=gpt-4o-mini · google=gemini-2.0-flash · openrouter=openai/gpt-4o-mini |
| | API key | `#aiTextKey` + 👁 แสดง/ซ่อน | |
| | ทดสอบ | `#aiTextTest` | ยิงจริงเบา ๆ |
| **เสียงพากย์ (TTS)** | ผู้ให้บริการ | `#ttsProvider` | google · openrouter |
| | เสียง | `#ttsVoice` | google: Zephyr · Puck · Charon · Kore · Aoede · Leda / openrouter: alloy · echo · fable · onyx · nova · shimmer |
| | โมเดล TTS | `#ttsModel` | ค่าเริ่มต้น google=gemini-2.5-flash-preview-tts |
| | API key | `#aiVoiceKey` + 👁 | |
| | ฟังตัวอย่าง | `#ttsPreview` | |
| | ทดสอบ | `#aiVoiceTest` | |
| เก็บ key เจ้าอื่นไว้ด้วย (fold) | `#aiMoreFold` | แถวต่อ provider: key + 👁 + **ทดสอบ** |
| ทดสอบที่ใส่ไว้ | `#aiTestAll` | |
| บันทึก | `#aiSave` | |

> **สำคัญ:** เสียงพากย์ AI ใช้ **2 provider** — "AI ข้อความ" เขียนบท แล้ว "TTS" พากย์ ถ้าใส่ key แค่ฝั่ง TTS จะได้ `ข้ามเสียงพากย์ — ยังไม่ได้ใส่ API key ของ …` ต้องใส่ทั้งสองหรือตั้ง AI ข้อความเป็นเจ้าเดียวกับ TTS

**สถานะระบบ** — `#sysRecheck` ตรวจใหม่ · แสดง: ffmpeg · Google Flow · วิดีโอและรูปที่เจนแล้ว (path) · ฐานข้อมูลแอป (path)

key ถูกเก็บใน `data/genclip.json` แบบ plaintext · state/SSE ส่งออกแค่ว่า "มี/ไม่มี" ไม่ส่งค่า key

---

## ภาคผนวก A — สรุปตัวเลข

| | จำนวน |
|---|---|
| หน้า | 14 + modal 5 ชุด |
| FX chip | 12 |
| ช่องกรอบวิดีโอ | 3 (ซ้อนกันได้) |
| โมเดลวิดีโอ | 9 (+3 โมเดลต่อฉากที่เลือกอัตโนมัติ) |
| โมเดลภาพ | 3 |
| ตัวเลือก direction | Video Style 34 · Character 15 · Background 30 · Speaking Style 11 · ลักษณะเสียง 20 · สไตล์บทพูด 5 · หน้าตัวละคร 2 |
| ทรานซิชัน | 10 แบบ |
| กล้องเคลื่อน | 9 แบบ |
| เลย์เอาต์แคปชั่น | 6 แบบ |
| เสียงเปิด | 3 แบบ |
| เสียง TTS | google 6 · openrouter 6 |

## ภาคผนวก B — สิ่งที่ UI ยังบอกไม่ตรงกับของจริง (ค้างแก้)

1. `web/app.js` คำนวณเวลารวมโหมดต่อเนื่องเป็น `ฉาก × 8` แต่ของจริงคือ 8 + 7×(ฉาก−1) — 2 ฉาก = 15s ไม่ใช่ 16s
2. ป้ายเสียงพากย์ที่ `#mVoiceNote` เขียนว่า "เขียนบท…แล้วพากย์ด้วย google" ทำให้เข้าใจว่าใช้เจ้าเดียว แต่ขั้นเขียนบทใช้ provider ของ "AI ข้อความ" ซึ่งตั้งแยกกัน
