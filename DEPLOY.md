# Triển khai server lên VPS — làm theo thứ tự, copy từng khối

> Mỗi khối lệnh: bôi đen → copy → dán vào cửa sổ SSH → Enter.
> Mẹo dán trong cửa sổ SSH: **chuột phải** (PowerShell / PuTTY) hoặc **Ctrl+Shift+V** (Linux) / **Cmd+V** (Mac).
> Mã truy cập (APP_TOKEN) nằm trong file `TOKEN.local.txt` cùng thư mục (file này không được đưa lên GitHub).

---

## Bước 1 — Đăng nhập VPS

Trên máy tính mở **PowerShell** (Windows) hoặc **Terminal** (Mac), gõ (thay IP của bạn):

```
ssh root@IP-VPS-CUA-BAN
```

Gõ `yes` nếu được hỏi, rồi nhập mật khẩu root (trong email Contabo). Khi gõ mật khẩu màn hình không hiện gì — cứ gõ rồi Enter.

---

## Bước 2 — Kiểm tra VPS

```
docker --version; docker compose version; ss -tlnp | grep -E ':80 |:443 |:8088 '; free -h; df -h /
```

👉 Chụp màn hình / gửi kết quả cho Claude để biết làm Bước 7 theo phương án nào.

---

## Bước 3 — Cài Docker (chỉ làm nếu Bước 2 báo `docker: command not found`)

```
curl -fsSL https://get.docker.com | sh && systemctl enable --now docker
```

---

## Bước 4 — Tải code về VPS

```
cd /opt && git clone https://github.com/sinhtd1503-png/Trolycuochop.git trolycuochop && cd /opt/trolycuochop/server && cp .env.example .env
```

Nếu bị hỏi `Username`: nhập tên GitHub. `Password`: dán **Personal Access Token** của GitHub (không phải mật khẩu).

---

## Bước 5 — Điền API key và mã truy cập

Cách dễ nhất (không cần dùng trình soạn thảo): sửa 2 lệnh dưới đây **trước khi dán**:
- thay `DAN-GEMINI-KEY-VAO-DAY` bằng Gemini API key của bạn (bắt đầu bằng `AIza`)
- thay `DAN-APP-TOKEN-VAO-DAY` bằng mã trong file `TOKEN.local.txt`

```
cd /opt/trolycuochop/server && sed -i "s|^GEMINI_API_KEY=.*|GEMINI_API_KEY=DAN-GEMINI-KEY-VAO-DAY|" .env
```

```
cd /opt/trolycuochop/server && sed -i "s|^APP_TOKEN=.*|APP_TOKEN=DAN-APP-TOKEN-VAO-DAY|" .env
```

Kiểm tra lại (phải thấy key và token của bạn):

```
grep -E "GEMINI_API_KEY|APP_TOKEN|BUDGET_USD" /opt/trolycuochop/server/.env
```

Muốn đổi ngân sách (mặc định 10 USD), ví dụ thành 20 USD:

```
sed -i "s|^BUDGET_USD=.*|BUDGET_USD=20|" /opt/trolycuochop/server/.env
```

---

## Bước 6 — Chạy server

```
cd /opt/trolycuochop/server && docker compose up -d --build
```

Đợi 2–3 phút cho lần đầu, rồi kiểm tra:

```
curl http://127.0.0.1:8088/health
```

✅ Thấy `{"ok":true}` là thành công.
❌ Không thấy → gửi Claude kết quả lệnh này:

```
cd /opt/trolycuochop/server && docker compose logs --tail 50
```

---

## Bước 7 — Bật HTTPS (để app trên điện thoại kết nối được)

Chọn **một** phương án theo kết quả Bước 2. Trong các lệnh dưới, thay `TEN-MIEN` bằng:
- tên miền của bạn đã trỏ về IP VPS (ví dụ `meeting.congty.com`), **hoặc**
- nếu chưa có tên miền: IP VPS đổi dấu chấm thành gạch ngang + `.sslip.io`
  (IP `203.0.113.5` → `203-0-113-5.sslip.io`)

### Phương án A — Bước 2 thấy `nginx` ở cổng 80/443

```
cp /opt/trolycuochop/server/deploy/nginx-meeting.conf /etc/nginx/sites-available/meeting && sed -i "s|meeting.example.com|TEN-MIEN|" /etc/nginx/sites-available/meeting && ln -sf /etc/nginx/sites-available/meeting /etc/nginx/sites-enabled/meeting && nginx -t && systemctl reload nginx
```

```
apt install -y certbot python3-certbot-nginx && certbot --nginx -d TEN-MIEN
```

(certbot hỏi email và đồng ý điều khoản → nhập email, gõ `Y`.)

### Phương án B — Cổng 80/443 còn trống (Bước 2 không hiện dòng `:80` / `:443`)

```
apt install -y caddy && cp /opt/trolycuochop/server/deploy/Caddyfile /etc/caddy/Caddyfile && sed -i "s|meeting.example.com|TEN-MIEN|" /etc/caddy/Caddyfile && systemctl reload caddy
```

### Phương án C — Cổng 80/443 do `caddy` của dự án cũ dùng

Không chạy phương án B (sẽ ghi đè cấu hình cũ). Dùng lệnh này để **thêm** vào cuối:

```
printf '\nTEN-MIEN {\n    request_body {\n        max_size 300MB\n    }\n    reverse_proxy 127.0.0.1:8088\n}\n' >> /etc/caddy/Caddyfile && caddy validate --config /etc/caddy/Caddyfile && systemctl reload caddy
```

### Mở tường lửa (chạy cũng không sao nếu không có tường lửa)

```
ufw allow 80/tcp; ufw allow 443/tcp
```

---

## Bước 8 — Kiểm tra từ điện thoại

Mở trình duyệt trên điện thoại, vào: `https://TEN-MIEN/health` → thấy `{"ok":true}` là xong.

Trong app: **Cài đặt** → Địa chỉ: `https://TEN-MIEN` → Mã truy cập: mã trong `TOKEN.local.txt` → **Lưu & kiểm tra kết nối**.

---

## Lệnh dùng sau này

Xem log:
```
cd /opt/trolycuochop/server && docker compose logs -f --tail 100
```

Cập nhật khi có code mới:
```
cd /opt/trolycuochop && git pull && cd server && docker compose up -d --build
```

Khởi động lại:
```
cd /opt/trolycuochop/server && docker compose restart
```

Sao lưu dữ liệu:
```
cd /opt/trolycuochop/server && tar czf /root/meeting-backup-$(date +%F).tgz data .env && ls -lh /root/meeting-backup-*
```

Tự động sao lưu 3h sáng Chủ nhật hằng tuần:
```
(crontab -l 2>/dev/null; echo '0 3 * * 0 cd /opt/trolycuochop/server && tar czf /root/meeting-backup-$(date +\%F).tgz data .env') | crontab -
```

---
---

# PHẦN 2 — Cài app lên điện thoại

> ✅ Phần 1 (server) đã xong: `https://bienban.13-140-137-147.sslip.io` đang chạy.
> Địa chỉ server đã được gắn sẵn vào app. Mã truy cập sẽ được lưu bí mật trên Expo ở Bước 11.

Các lệnh dưới đây chạy trong **Terminal của VS Code / Codespace** (KHÔNG phải trên VPS):
menu **Terminal → New Terminal**, rồi dán lệnh vào (chuột phải → Paste, hoặc Ctrl+Shift+V).

---

## Bước 9 — Tạo tài khoản Expo (miễn phí)

Mở trình duyệt, vào https://expo.dev/signup → đăng ký → xác nhận email.
Expo là dịch vụ build app trên mây — không cần cài Android Studio hay Xcode.

---

## Bước 10 — Đăng nhập Expo và tạo project

```
cd /workspaces/Trolycuochop/mobile && npx eas-cli@latest login
```

Nhập **email hoặc username** → Enter → nhập **mật khẩu** (màn hình không hiện gì khi gõ) → Enter.
Thấy `Logged in as ...` là thành công.

```
cd /workspaces/Trolycuochop/mobile && npx eas-cli@latest init
```

Khi hỏi `Would you like to create a project for @ten-ban/tro-ly-cuoc-hop?` → nhấn **Enter** (Yes).

---

## Bước 11 — Lưu mã truy cập lên Expo (bí mật, không nằm trong code)

Sửa `DAN-APP-TOKEN-VAO-DAY` thành mã truy cập của bạn (xem file `TOKEN.local.txt`) **trước khi dán**:

```
cd /workspaces/Trolycuochop/mobile && npx eas-cli@latest env:set --name EXPO_PUBLIC_APP_TOKEN --value DAN-APP-TOKEN-VAO-DAY --environment preview --environment production --visibility sensitive --non-interactive
```

Kiểm tra (phải thấy `EXPO_PUBLIC_APP_TOKEN`):

```
cd /workspaces/Trolycuochop/mobile && npx eas-cli@latest env:list preview
```

---

## Bước 12A — Build app ANDROID (file .apk)

```
cd /workspaces/Trolycuochop/mobile && npx eas-cli@latest build --profile preview --platform android
```

Các câu hỏi có thể gặp — trả lời như sau:

| Câu hỏi | Trả lời |
|---|---|
| `What would you like your Android application id to be?` | Enter (giữ `com.trolycuochop.app`) |
| `Generate a new Android Keystore?` | Enter (Yes) |

Build chạy trên máy chủ Expo khoảng **10–20 phút**. Khi xong, Terminal hiện **link** và **mã QR**.
Có thể đóng Terminal trong lúc chờ — xem tiến độ và tải file ở https://expo.dev → project → **Builds**.

### Cài lên điện thoại Android

1. Trên điện thoại, mở link (hoặc quét mã QR bằng Camera) → **Install** → tải file `.apk`.
2. Mở file vừa tải → nếu máy hỏi, bật **Cho phép cài từ nguồn này** → **Cài đặt**.
3. Mở app **Trợ lý cuộc họp** → cho phép **Micro** và **Thông báo** (để ghi âm khi khoá màn hình).

---

## Bước 12B — Build app iPHONE / iPAD (bỏ qua nếu chỉ dùng Android)

Cần tài khoản **Apple Developer** ($99/năm): đăng ký tại https://developer.apple.com/programs/ (duyệt 1–2 ngày).

**12B.1 — Đăng ký iPhone/iPad của bạn** (mỗi thiết bị làm 1 lần):

```
cd /workspaces/Trolycuochop/mobile && npx eas-cli@latest device:create
```

Chọn **Website** → Terminal hiện link + mã QR → mở bằng **Safari trên iPhone/iPad** → cài hồ sơ (Settings → Profile Downloaded → Install).

**12B.2 — Build:**

```
cd /workspaces/Trolycuochop/mobile && npx eas-cli@latest build --profile preview --platform ios
```

| Câu hỏi | Trả lời |
|---|---|
| `Do you want to log in to your Apple account?` | Enter (Yes) → nhập Apple ID, mật khẩu, mã xác thực 2 lớp |
| `Bundle identifier` | Enter (giữ `com.trolycuochop.app`) |
| `Generate a new Apple Distribution Certificate?` | Enter (Yes) |
| `Generate a new Apple Provisioning Profile?` | Enter (Yes) |
| `Select devices for the ad hoc build` | Chọn thiết bị đã đăng ký ở 12B.1 → Enter |

Xong → mở link bằng **Safari trên iPhone/iPad** → **Install**.
Lần đầu mở app: Settings → General → VPN & Device Management → tin cậy nhà phát triển (nếu được hỏi).
iOS 16 trở lên: Settings → Privacy & Security → **Developer Mode** → bật → khởi động lại máy.

---

## Bước 13 — Họp thử (2–3 phút)

1. Mở app → màn hình chính hiện **Ngân sách còn lại $10.00** là đã kết nối server.
   (Nếu báo "Chưa cấu hình máy chủ": vào **⚙︎ Cài đặt**, nhập địa chỉ `https://bienban.13-140-137-147.sslip.io` và mã truy cập → **Lưu & kiểm tra kết nối**.)
2. Bấm **● Bắt đầu ghi âm cuộc họp** → nhập chủ đề, tên người tham dự → **Bắt đầu ghi âm**.
3. Nói thử, ví dụ: *"Tôi là Minh. Hôm nay bàn kế hoạch quý 1. Chị Lan chuẩn bị báo cáo doanh thu, hạn thứ Sáu tuần này."*
4. Bấm **■ Kết thúc & tạo biên bản** → **Kết thúc**.
5. Chờ khoảng 1 phút → biên bản hiện ra, kèm **chi phí cuộc họp** và **ngân sách còn lại**.
6. Bấm **Chia sẻ file Word** để gửi qua Zalo / email.

---

## Xử lý lỗi khi cài app

| Hiện tượng | Cách xử lý |
|---|---|
| `eas: Not logged in` | Làm lại lệnh login ở Bước 10 |
| Build báo lỗi (Failed) | Mở link build trên expo.dev → copy phần log màu đỏ gửi Claude |
| App báo "Sai mã truy cập" | Mã ở Bước 11 khác `APP_TOKEN` trên VPS → chạy lại Bước 11 với mã đúng, rồi build lại; hoặc nhập mã đúng trong ⚙︎ Cài đặt |
| App báo "Network request failed" | Mở `https://bienban.13-140-137-147.sslip.io/health` trên điện thoại; không ra `{"ok":true}` → kiểm tra server (Bước 6) |
| Cuộc họp báo **Lỗi** có chữ `API key` / `quota` / `billing` | Kiểm tra Gemini API key trên VPS (Bước 5) và đã bật Billing → bấm **Thử lại** trong app |
| Tắt màn hình thì ngừng ghi (Android) | Settings → Apps → Trợ lý cuộc họp → Battery → **Unrestricted** (không giới hạn) |

---

## Khi có bản cập nhật app

Chạy lại lệnh build ở Bước 12A (hoặc 12B.2), cài file mới đè lên bản cũ. Dữ liệu không mất (nằm trên server).

---
---

# PHẦN 3 — Bản WEB (iPhone / iPad / máy tính — không cần Apple Developer)

Bản web chạy ngay trên server hiện có, tại địa chỉ **https://bienban.13-140-137-147.sslip.io**.
Có đủ: ghi âm → tạo biên bản → **gửi email (kèm file Word)**, **tải Word**, **in / lưu PDF**, chia sẻ qua Zalo…

---

## Bước 14 — Cập nhật server (chạy trên VPS)

Đăng nhập VPS như Bước 1, rồi:

```
cd /opt/trolycuochop && git pull && cd server && docker compose up -d --build
```

Kiểm tra: mở **https://bienban.13-140-137-147.sslip.io** trên máy tính → thấy trang **Cài đặt / Mã truy cập** là thành công.

Nếu trang báo lỗi `413` khi tải bản ghi dài: dùng nginx thì kiểm tra dòng `client_max_body_size 300M` (Bước 7).

---

## Bước 15 — Bật gửi email (gửi từ Gmail của bạn)

Không làm bước này thì nút **Gửi qua email** sẽ mở ứng dụng Mail của máy (bạn tự đính kèm file Word).
Làm bước này thì server **tự gửi email từ Gmail của bạn, kèm file Word**, tới các địa chỉ bạn nhập.
(Địa chỉ Gmail chỉ lưu trong file `.env` trên VPS — không đưa lên GitHub.)

**15.1 — Tạo "Mật khẩu ứng dụng" Gmail** (đăng nhập đúng tài khoản Gmail dùng để gửi):

1. Vào https://myaccount.google.com/security → bật **Xác minh 2 bước** (nếu chưa bật).
2. Vào https://myaccount.google.com/apppasswords → đặt tên `Bien ban` → **Tạo**.
3. Google hiện mật khẩu 16 ký tự (dạng `abcd efgh ijkl mnop`) → chép lại.

**15.2 — Điền vào server** — sửa 2 chỗ **trước khi dán**:
- `EMAIL-GUI@gmail.com` → địa chỉ Gmail dùng để gửi
- `MATKHAU16KYTU` → mật khẩu vừa tạo (**bỏ hết dấu cách**)

```
cd /opt/trolycuochop/server && sed -i -e "/^SMTP_USER=/d" -e "/^SMTP_PASSWORD=/d" .env && printf "SMTP_USER=%s\nSMTP_PASSWORD=%s\n" "EMAIL-GUI@gmail.com" "MATKHAU16KYTU" >> .env && docker compose up -d
```

Kiểm tra: mở trang web → **⚙︎ Cài đặt** → dòng Email phải hiện **gửi từ** địa chỉ Gmail của bạn.

---

## Bước 16 — Dùng trên iPhone / iPad

1. Mở **Safari** (bắt buộc Safari), vào **https://bienban.13-140-137-147.sslip.io**
2. Dán **mã truy cập** (trong `TOKEN.local.txt`) → **Lưu & kiểm tra kết nối**. Chỉ cần nhập 1 lần.
3. Ghim ra màn hình chính để dùng như app: nút **Chia sẻ ⬆︎** → **Thêm vào MH chính** → **Thêm**.
4. Lần đầu bấm **Bắt đầu ghi âm**: Safari hỏi quyền micro → **Cho phép**.

⚠️ **Khi họp bằng bản web trên iPhone/iPad:**
- Nên **để trang mở suốt buổi họp**: trang tự giữ màn hình luôn sáng, họp dài thì **cắm sạc**, bật **Không làm phiền**.
- Lỡ **chuyển app / khoá máy**: Safari tắt micro. Khi bạn quay lại trang, trang **tự ghi tiếp** (nếu Safari không cho,
  bấm nút **▶ Bật lại micro & ghi tiếp**). Khoảng bị mất được **đánh dấu ⚠ trong biên bản** (thời điểm + thời lượng).
- Bản ghi được **tải lên máy chủ mỗi 5 phút** trong lúc họp → mất mạng, hết pin, đóng nhầm trang chỉ mất tối đa vài giây.
  Mở lại trang → mục **"Chưa tạo biên bản"** → **Tải lên & tạo biên bản**.
- **Cần ghi cả khi khoá máy?** Dùng app **Ghi âm** (Voice Memos) có sẵn của iOS, xong cuộc họp:
  bản ghi → **⋯** → **Lưu vào Tệp** → mở trang web → **⬆︎ Tải file ghi âm lên** → chọn file → **Tải lên & tạo biên bản**.
  (Nhận m4a, mp3, wav, webm, ogg, aac…; tối đa 300 MB ≈ 10 giờ ghi âm của app Ghi âm.)

---

## Bước 17 — Chia sẻ biên bản

Ở màn hình biên bản, phần **Chia sẻ biên bản**:

| Nút | Tác dụng |
|---|---|
| ✉︎ **Gửi qua email** | Nhập email người nhận (nhiều địa chỉ cách nhau dấu phẩy) → server gửi từ Gmail đã cấu hình ở Bước 15, kèm file Word. App nhớ danh sách cho lần sau. |
| ✎ (cạnh chủ đề) | Sửa / bổ sung chủ đề cuộc họp bất cứ lúc nào — file Word, email, bản in đều dùng chủ đề mới. |
| ⬇︎ **Tải Word** | Tải file `.docx` về máy (iPhone: lưu vào app Tệp) |
| ⎙ **In / Lưu PDF** | Mở hộp thoại in → chọn **Lưu dưới dạng PDF** (máy tính) hoặc chụm 2 ngón ra trên bản xem trước → Chia sẻ (iPhone) |
| **Chia sẻ…** | Gửi file Word qua Zalo, Mail, AirDrop… |
| **Sao chép văn bản** | Chép toàn bộ biên bản để dán vào tin nhắn |

Biên bản khi in / tải Word / gửi email **không có thông tin chi phí, ngân sách**, và có dòng
**Copyright © năm SinhTD. All rights reserved.** ở chân trang.

---

## Bước 18 — Quản trị ngân sách

Màn hình chính có 2 thẻ:
- **📋 Cuộc họp** — ghi âm, danh sách và nội dung biên bản (không hiện tiền).
- **💰 Quản trị ngân sách** — ngân sách còn lại, tổng đã chi, chi phí trung bình / giờ họp, **bảng chi phí theo từng
  biên bản** (USD và VND; bấm một dòng để xem chi tiết từng lần gọi AI), và ô **đặt tổng ngân sách**.

---

## Android

Có 2 lựa chọn — dùng cái nào cũng được, dữ liệu chung một server:
- **Bản web** như trên (Chrome → menu ⋮ → **Thêm vào màn hình chính**). Cũng phải giữ màn hình sáng khi họp.
- **App Android** (đã build ở Bước 12A) — ưu điểm: **vẫn ghi âm khi khoá màn hình**.

---
---

# PHẦN 4 — Cập nhật bản sửa lỗi (Gemini 503 & micro iPad bị ngắt)

## Bước 19 — Cập nhật server trên VPS

Đăng nhập VPS (Bước 1), rồi dán:

```
cd /opt/trolycuochop && git pull && cd server && docker compose up -d --build && sleep 5 && curl -s http://127.0.0.1:8088/health
```

✅ Thấy `{"ok":true}` là xong. Dữ liệu cũ giữ nguyên (cơ sở dữ liệu tự nâng cấp).

Trên iPad/iPhone: **đóng hẳn trang web rồi mở lại** (hoặc kéo xuống để tải lại) để nhận giao diện mới —
màn hình chính phải có nút **⬆︎ Tải file ghi âm lên**.

## Bước 20 — Làm lại biên bản họp bị lỗi

Mở cuộc họp bị **Lỗi** → bấm **Thử lại**. File ghi âm vẫn còn trên server nên không cần ghi lại.
(Từ bản này trở đi, khi lỗi giữa chừng, **Thử lại** chỉ làm lại đoạn bị lỗi — các đoạn đã xong được giữ.)

## Bản sửa lỗi này làm gì

| Tình huống | Cách xử lý mới |
|---|---|
| Gemini báo **503 / 429 / 500** (quá tải, giới hạn tốc độ) | Tự thử lại **6 lần**, chờ tăng dần 10s → 20s → 40s → 80s → 160s → 180s. Màn hình biên bản hiện "Gemini đang bận, thử lại sau …" |
| Vẫn lỗi sau 6 lần | Tự chuyển sang **model dự phòng Flash-Lite** (chép lời: `gemini-3.1-flash-lite`, soạn biên bản: `gemini-3.5-flash-lite`) |
| Dự phòng cũng lỗi | Báo **Lỗi**, giữ kết quả các đoạn đã xong ("Đã lưu 1/2 đoạn") — bấm **Thử lại** để làm tiếp đúng đoạn còn thiếu |
| Lỗi không tạm thời (sai API key, hết quota…) | Báo lỗi ngay, không chờ vô ích |
| File ghi âm | Giữ trên server cả khi lỗi; file tạm chỉ xoá khi biên bản tạo thành công |

**Tuỳ chọn** (thêm vào `.env` trên VPS rồi `docker compose up -d`):

```
cd /opt/trolycuochop/server && sed -i "/^CHUNK_MINUTES=/d" .env && echo "CHUNK_MINUTES=15" >> .env && docker compose up -d
```

- `CHUNK_MINUTES=15` — độ dài mỗi đoạn gửi Gemini (mặc định 20). Đoạn ngắn hơn → lỗi một đoạn thì làm lại ít hơn.
- `TRANSCRIBE_FALLBACK_MODEL=` / `MINUTES_FALLBACK_MODEL=` — đổi model dự phòng (để trống = tắt dự phòng).

---
---

# PHẦN 5 — Rà soát & phê duyệt biên bản

## Bước 21 — Cập nhật server trên VPS

Đăng nhập VPS (Bước 1), rồi dán:

```
cd /opt/trolycuochop && git pull && cd server && docker compose up -d --build && sleep 5 && curl -s http://127.0.0.1:8088/health
```

✅ Thấy `{"ok":true}` là xong. Trên iPad/iPhone: đóng hẳn trang web rồi mở lại để nhận giao diện mới.
Các biên bản cũ (tạo trước bản cập nhật này) được coi là **đã phê duyệt**, không cần làm gì.

## Bước 22 — Cách dùng

1. Ghi âm / tải file lên như cũ. AI soạn xong → biên bản ở trạng thái **📝 Chờ rà soát & phê duyệt** (bản nháp).
2. Mở biên bản → màn hình **Rà soát**: sửa trực tiếp chủ đề, người tham dự, tóm tắt, nội dung chia sẻ (mỗi ý một dòng),
   quyết định, bảng hành động (tên, mô tả, PIC, deadline), vấn đề bỏ ngỏ. Nút **+ Thêm…** / **✕** để thêm, xoá dòng.
   - Mọi thay đổi **tự lưu nháp** (dòng "✓ Đã lưu nháp lúc …"). Thoát ra, mở lại vẫn còn.
   - **👁 Xem trước**: xem biên bản đúng như khi in.
   - **↺ Khôi phục bản AI**: bỏ mọi chỉnh sửa, quay về bản AI soạn ban đầu.
   - **Xem bản ghi lời thoại**: đối chiếu khi nghi AI nghe nhầm.
3. Bấm **✓ Phê duyệt biên bản** → biên bản được **lưu chính thức** (dòng trống tự bỏ, hành động đánh số lại,
   PIC/deadline trống ghi "Chưa xác định"). Lúc này mới **gửi email / tải Word / in / chia sẻ** được.
4. Cần sửa sau khi đã duyệt: bấm **Mở lại để chỉnh sửa** → sửa → **Phê duyệt** lại.
   (Trong lúc mở lại, biên bản tạm thời không chia sẻ được.)

> App Android (bản đã cài) chưa có màn hình rà soát: biên bản chờ duyệt sẽ hiện vòng xoay "đang xử lý" và
> không chia sẻ được. Hãy rà soát & phê duyệt trên **bản web** (mở bằng Chrome trên Android cũng được);
> sau khi phê duyệt, app Android chia sẻ file Word bình thường.
