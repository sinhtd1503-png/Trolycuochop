# Trợ lý cuộc họp

Ứng dụng di động (iPhone / iPad / Android) ghi âm cuộc họp → tự động chép lời → tạo **biên bản họp chuyên nghiệp**
(chủ đề, ngày, thành phần, nội dung chia sẻ gom theo chủ đề & người nói, quyết định, bảng hành động STT / Hành động /
Mô tả / PIC / Deadline). Xuất Word (.docx) hoặc văn bản. Báo **chi phí từng cuộc họp** và **ngân sách còn lại**.

```
[App Expo] --upload m4a--> [FastAPI trên VPS Contabo] --ffmpeg cắt đoạn--> [Gemini API]
                                     │  SQLite: cuộc họp, transcript, biên bản, chi phí
```

## Lựa chọn API & chi phí

Một nhà cung cấp duy nhất — **Google Gemini API** — làm cả chép lời, phân biệt người nói và soạn biên bản:

| Bước | Model | Giá (USD / 1M token, 12/2026) |
|---|---|---|
| Chép lời + nhận diện người nói | `gemini-3.5-flash-lite` | audio 0.30 · output 2.50 |
| Soạn biên bản (JSON có cấu trúc) | `gemini-3.8-flash` | input 0.75 · output 3.75 (lên 1.50 / 7.50 từ 01/01/2027) |

Ước tính **1 giờ họp ≈ $0.10–0.15 (~3.000–4.000 ₫)**; từ 2027 ≈ $0.15–0.20.
Audio tính 25 token/giây → 1 giờ = 90.000 token audio ≈ $0.027; phần lớn còn lại là token chữ đầu ra.

Lý do: Whisper (Groq) rẻ hơn ở khâu chép lời nhưng **không phân biệt người nói** — bắt buộc phải có để gom
nội dung theo người chia sẻ. Deepgram/AssemblyAI có phân biệt người nói nhưng đắt hơn (~$0.15–0.30/giờ chỉ riêng
chép lời) và vẫn cần thêm một LLM để soạn biên bản.

Chi phí được tính từ số token **thực tế** Gemini trả về sau mỗi lần gọi (`usage_metadata`), cộng dồn kể cả khi
xử lý lỗi giữa chừng. Bảng giá nằm ở `server/app/config.py`, ghi đè được qua `PRICES_JSON` trong `.env`.
Nên dùng **tài khoản trả phí** (bật billing) — gói miễn phí của Google có thể dùng dữ liệu để huấn luyện.

## 1. Triển khai server lên VPS Contabo

Cần: Docker + Docker Compose trên VPS, một Gemini API key (https://aistudio.google.com/apikey).

```bash
# trên VPS
git clone <repo này> trolycuochop && cd trolycuochop/server
cp .env.example .env
nano .env                       # điền GEMINI_API_KEY, APP_TOKEN (openssl rand -hex 24), BUDGET_USD
docker compose up -d --build
curl http://127.0.0.1:8088/health   # {"ok":true}
```

Server chỉ mở cổng `127.0.0.1:8088` để không đụng dự án cũ. Đưa ra ngoài bằng HTTPS (bắt buộc — iOS chặn HTTP):

- **VPS đã có nginx** (dự án cũ): dùng `server/deploy/nginx-meeting.conf` + `certbot --nginx`.
- **Cổng 80/443 còn trống**: cài Caddy và dùng `server/deploy/Caddyfile` (tự cấp HTTPS).
- **Chưa có tên miền**: dùng `<IP-có-gạch-ngang>.sslip.io`, ví dụ `203-0-113-5.sslip.io`.

Dữ liệu (DB + file ghi âm) nằm ở `server/data/` — nên sao lưu định kỳ.
RAM dùng ~150 MB; xử lý tuần tự từng cuộc họp nên không ảnh hưởng dự án cũ.

## 2. Cài app lên điện thoại / iPad

```bash
cd mobile
npm install
npx eas-cli@latest login
npx eas-cli@latest build --profile preview --platform android   # ra file .apk cài trực tiếp
npx eas-cli@latest build --profile preview --platform ios       # cần Apple Developer ($99/năm), đăng ký UDID thiết bị
```

Mở app → **Cài đặt** → nhập địa chỉ server (`https://...`) và `APP_TOKEN` → *Lưu & kiểm tra kết nối*.

> Expo Go không đủ: app cần quyền ghi âm nền (khoá màn hình vẫn ghi), phải dùng bản build ở trên
> (hoặc `npx expo run:ios` / `run:android` khi phát triển).

## 3. Sử dụng

1. **Bắt đầu ghi âm** → (tuỳ chọn) nhập chủ đề và tên người tham dự → *Bắt đầu*. Có thể tạm dừng, khoá màn hình.
2. **Kết thúc & tạo biên bản** → app tải file lên; mất mạng thì bản ghi được giữ trên máy để tải lại sau.
3. Server chép lời theo đoạn 20 phút, soạn biên bản (1 giờ họp ≈ 2–5 phút xử lý).
4. Xem biên bản, **chia sẻ Word** hoặc văn bản; xem chi phí cuộc họp này + ngân sách còn lại.
   *Soạn lại biên bản* dùng lại transcript (chỉ tốn ~$0.02).

Mẹo chất lượng: đề nghị mọi người **tự giới thiệu tên** ở đầu buổi; đặt máy ở giữa bàn.

## Ngân sách

- Đặt tổng ngân sách trong `.env` (`BUDGET_USD`) hoặc trong app (Cài đặt).
- Hết ngân sách → server từ chối nhận bản ghi mới (bản ghi vẫn nằm trên máy, tăng ngân sách rồi tải lại).
- Xoá cuộc họp không trừ lại chi phí đã tiêu.
- Nên đặt thêm giới hạn chi tiêu ở Google Cloud Billing làm lớp bảo vệ thứ hai.

## API server

Tất cả cần header `Authorization: Bearer <APP_TOKEN>`.

| Method | Path | |
|---|---|---|
| GET/PUT | `/budget` | xem / đặt ngân sách |
| POST | `/meetings` | multipart: `audio`, `title`, `participants`, `meeting_date` |
| GET | `/meetings`, `/meetings/{id}` | danh sách / chi tiết (trạng thái, biên bản, chi phí) |
| POST | `/meetings/{id}/retry` · `/regenerate` | chạy lại khi lỗi · soạn lại biên bản |
| GET | `/meetings/{id}/docx` · `/markdown` | xuất biên bản |
| DELETE | `/meetings/{id}` | xoá |

## Phát triển

```bash
# test server (Gemini giả lập, không tốn tiền; cần ffmpeg)
cd server && docker build -t meeting-api . && \
  docker run --rm -v "$PWD":/srv -w /srv meeting-api sh -c "pip install pytest httpx && pytest -q"
# app
cd mobile && npx tsc --noEmit && npx expo start
```
