# GenClip Studio — เวอร์ชัน macOS

โฟลเดอร์ `mac/` คือ**ทุกอย่างที่เป็นของ macOS** โค้ดฝั่ง Windows เดิม
(`build-portable.bat`, `electron.bat`, `watchdog.bat`, `tools/`, `extension/`)
ไม่ถูกแก้แม้แต่บรรทัดเดียว — เปิดบน Windows ต่อได้เหมือนเดิมทุกอย่าง

```
mac/
  extension/               ← Extension เวอร์ชัน Mac (โหลดเข้า Chrome บน Mac)
  build-portable-mac.command   ← ตัวแทนของ build-portable.bat
  run-mac.command              ← ตัวแทนของ electron.bat / watchdog.bat
  get-ffmpeg-mac.command       ← ตัวแทนของ npm run get-ffmpeg
  app/main-mac.js          ← จุดเริ่มโปรแกรมเฉพาะ Mac (ดูหัวข้อ "อะไรที่ต่าง")
  tools/                   ← สคริปต์ build / ไอคอน / ffmpeg ของ Mac
  assets/                  ← ไอคอน .icns ของ .app (สร้างจากโค้ด)
```

> ทำไมเป็น `.command` ไม่ใช่ `.bat` — macOS รัน `.bat` ไม่ได้เลย
> ไฟล์ `.command` คือไฟล์ที่ **ดับเบิลคลิกใน Finder แล้วรันได้ทันที** เหมือน `.bat`
> บน Windows (Finder จะเปิด Terminal ให้เอง)

---

## เริ่มใช้งานครั้งแรกบน Mac

**1. เตรียมเครื่อง** — ต้องมี Node.js 20 ขึ้นไป

```bash
brew install node        # หรือโหลดจาก https://nodejs.org
```

**2. เปิดสิทธิ์รันให้ไฟล์ `.command`** (ทำครั้งเดียว)

Git บน Windows เก็บสิทธิ์รันไม่ได้ ถ้าดับเบิลคลิกแล้วไม่มีอะไรเกิดขึ้น
หรือขึ้นว่า `Permission denied` ให้เปิด Terminal ที่โฟลเดอร์โปรเจกต์แล้วรัน

```bash
chmod +x mac/*.command
```

**3. ลง dependency ของ Mac**

```bash
npm install
```

> ถ้าก๊อป `node_modules` มาจากเครื่อง Windows ให้ลบทิ้งก่อน (`rm -rf node_modules`)
> เพราะข้างในเป็น `electron.exe` ไม่ใช่ `Electron.app` — สคริปต์ทุกตัวใน `mac/`
> ตรวจให้และลบให้เองอยู่แล้ว

**4. ffmpeg** (ไม่บังคับ แต่ถ้าไม่มี งาน merge จะทำไม่ได้)

```bash
./mac/get-ffmpeg-mac.command
# หรือ
brew install ffmpeg
```

**5. รันจาก source เพื่อทดสอบ**

```bash
./mac/run-mac.command          # เปิดเป็นแอป Electron (โหมด app)
./mac/run-mac.command web      # เปิดเป็นเว็บในเบราว์เซอร์
```

**6. build เป็นแอปแจกจ่าย**

```bash
./mac/build-portable-mac.command
```

ได้ `dist/GenClipStudio-mac/` ข้างในมี

```
GenClip Studio.app        ← ดับเบิลคลิกเปิดได้เลย ไม่ต้องลง Node/Electron
extension/                ← โหลดเข้า chrome://extensions
GenClipStudio-Data/       ← ตั้งค่า / API key / คิวงาน
sound                     ← ทางลัดไปโฟลเดอร์เพลง (ใส่ .mp3 เพิ่มได้)
READ-ME-FIRST.txt
```

ก๊อปทั้งโฟลเดอร์ไปเครื่อง Mac อื่นได้เลย ตั้งค่าติดไปด้วย

---

## Extension เวอร์ชัน Mac

`mac/extension/` เป็นชุดของตัวเอง แยกจาก `extension/` ของ Windows

วิธีติดตั้ง (เหมือนกันทุกเบราว์เซอร์ตระกูล Chromium — Chrome / Edge / Brave)

1. เปิด `chrome://extensions`
2. เปิด **Developer mode** มุมขวาบน
3. กด **Load unpacked** แล้วเลือกโฟลเดอร์ `mac/extension`
   (ถ้า build แล้ว ให้เลือก `dist/GenClipStudio-mac/extension` แทน)
4. เปิด GenClip Studio ค้างไว้ แล้ว extension จะหา bridge เจอเอง

**โค้ดข้างในเหมือนฝั่ง Windows ทุกบรรทัด ยกเว้น `src/popup/popup.html`**
บรรทัดเดียว — ข้อความบอกวิธีเปิดโปรแกรม ที่ฝั่ง Windows เขียนว่า `npm run bridge`
ส่วนฝั่ง Mac บอกให้เปิด `GenClip Studio.app`

ที่เหมือนกันทุกบรรทัดเพราะ Chrome extension ไม่มีอะไรผูกกับ OS เลย — ตัวที่ผูกกับ
OS คือแอปที่มันคุยด้วย ไม่ใช่ตัว extension เอง

**ตอน build จะเช็คให้อัตโนมัติ** ว่าสองชุดนี้ยังตรงกันอยู่หรือเปล่า ถ้าแก้
`extension/` ฝั่ง Windows แล้วลืมแก้ฝั่ง Mac (หรือกลับกัน) จะขึ้นเตือนว่า
`mac/extension ต่างจาก extension: <ไฟล์>` — ก๊อปทับให้ตรงกันแล้ว build ใหม่

```bash
# ดูว่าตอนนี้ต่างกันตรงไหนบ้าง (รันได้ทั้งบน Windows และ Mac)
node mac/tools/build-portable-mac.mjs --dry-run
```

---

## อะไรที่ต่างจากฝั่ง Windows (และทำไม)

โค้ดหลักทั้งหมด — `server/`, `shared/`, `web/`, `electron/main.js` — **ใช้ร่วมกัน
ทั้งสองระบบ ไม่มีการก๊อปซ้ำ** ที่แยกออกมาคือเฉพาะส่วนที่ต่างกันจริง ๆ

| เรื่อง | Windows | macOS | เหตุผล |
|---|---|---|---|
| จุดเริ่มโปรแกรม | `electron/main.js` | `mac/app/main-mac.js` → import ตัวเดิม | เอาส่วนที่เป็นของ Mac ไว้ที่เดียว ไม่ต้องไปใส่ `if (darwin)` ในโค้ดเดิม |
| ที่เก็บตั้งค่า | `resources/app/data/` | `GenClipStudio-Data/` ข้าง ๆ .app | .app คือโฟลเดอร์ที่ถูกเซ็นลายเซ็นไว้ เขียนทับข้างในไม่ได้ |
| เมนู | ซ่อนทิ้ง | ใส่กลับให้ | บน Mac เมนูคือที่มาของ Cmd+Q / Cmd+C / Cmd+V ถ้าไม่มี จะคัดลอกอะไรไม่ได้เลย |
| ไอคอน | `.ico` ฝังใน `.exe` | `.icns` ใน bundle | คนละฟอร์แมต คนละวิธีฝัง |
| ffmpeg | zip เดียวจาก gyan.dev | 2 zip แยก + เลือก arm64/x86_64 | Mac ต้องคืนสิทธิ์รันและลบ quarantine ด้วย ไม่งั้นโดน SIGKILL |
| ลายเซ็น | ไม่ต้อง | `codesign --sign -` | Mac ชิป Apple ไม่ยอมรันไฟล์ที่ไม่มีลายเซ็น |
| helper process | ไม่มี | เปลี่ยนชื่อ 4 ตัวให้ตรงกับแอป | Electron หา helper จากชื่อ `CFBundleName` ถ้าไม่ตรงหน้าต่างจะขาวค้าง |

ถ้าอยากรู้ว่า build จะหยิบไฟล์ไหนบ้าง สั่งได้จากทุก OS

```bash
node mac/tools/build-portable-mac.mjs --dry-run
```

รายการไฟล์ไม่ได้พิมพ์ไว้ในสคริปต์ แต่คำนวณจาก `import` จริง ๆ ตั้งแต่
`mac/app/main-mac.js` ลงไป (ใช้ตัวเดียวกับ build ฝั่ง Windows) เพิ่มโมดูลใหม่แล้ว
มันติดไปเองทั้งสองฝั่ง ลบโมดูลทิ้งแล้ว build จะฟ้องว่ามีไฟล์เกิน

---

## เปิดแอปครั้งแรกแล้ว Mac ไม่ยอมให้เปิด

แอปถูกเซ็นแบบ ad-hoc (ไม่ได้จ่ายค่า Developer ID กับ Apple) macOS เลยถามก่อน

- **คลิกขวา** ที่ `GenClip Studio.app` → **Open** → กด **Open** ซ้ำในกล่องที่เด้งมา
- ครั้งต่อไปดับเบิลคลิกได้ตามปกติ
- ถ้าขึ้นว่า "damaged / เสียหาย" (เกิดตอนโหลดผ่านเน็ตมา) ให้รัน

```bash
xattr -dr com.apple.quarantine "/path/to/GenClipStudio-mac"
```

---

## ปัญหาที่เจอบ่อย

| อาการ | สาเหตุ / วิธีแก้ |
|---|---|
| ดับเบิลคลิก `.command` แล้วเงียบ | ยังไม่ได้ `chmod +x mac/*.command` |
| `bad interpreter: /bin/bash^M` | ไฟล์ถูกแปลงเป็น CRLF ตอน clone — `mac/.gitattributes` กันไว้แล้ว ถ้ายังเจอ ให้รัน `sed -i '' 's/\r$//' mac/*.command` |
| `ไม่พบ Electron.app` | `node_modules` เป็นของ Windows — `rm -rf node_modules && npm install` |
| หน้าต่างเปิดมาขาวค้าง | helper app ชื่อไม่ตรง — build ใหม่ (`--verify` จะฟ้องข้อนี้ให้) |
| merge ไม่ผ่าน บอกไม่มี ffmpeg | `./mac/get-ffmpeg-mac.command` หรือ `brew install ffmpeg` |
| เพลงประกอบไม่ดัง | โฟลเดอร์ `sound` ว่าง — ลาก `.mp3` ใส่ทางลัด `sound` ใน `dist/GenClipStudio-mac/` |
| ตั้งค่าหาย หลังลากแอปไป /Applications | ตั้งค่าย้ายไปที่ `~/Library/Application Support/GenClip Studio/data` — ก๊อป `genclip.json` เดิมไปวางทับได้ |
