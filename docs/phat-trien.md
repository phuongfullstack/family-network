# Phát triển

Tài liệu cho người sửa mã và triển khai ứng dụng. Mô tả tính năng cho người dùng xem
[tinh-nang.md](tinh-nang.md).

## Chạy trên máy

Yêu cầu Node.js 22.5 trở lên (máy chủ và kiểm thử dùng `node:sqlite`).

```bash
npm install
npm run dev          # http://127.0.0.1:3000 (chỉ máy này; thêm `-- --host` để mở cho mạng LAN)
npm run server:dev   # máy chủ tài khoản / gia phả dùng chung, cổng 8787 (Vite chuyển /api sang)
npm run typecheck    # TypeScript strict
npm test             # Vitest (cả máy chủ, trên SQLite trong bộ nhớ)
npm run build        # typecheck + build ứng dụng ra dist/
npm run build:all    # cộng máy chủ ra dist-server/; chạy bằng npm start
npm run preview      # xem bản build (có service worker)
npm run test:worker  # Worker + Durable Object trên runtime Cloudflare cục bộ (cần npm run build trước)
```

Không chạy `server:dev` thì app vẫn chạy bình thường với gia phả trên máy (như trên GitHub Pages).
Máy chủ cần Node.js 22.5 trở lên; xem [may-chu.md](may-chu.md).

Service worker chỉ đăng ký ở bản build, nên `npm run dev` không bị cache cũ làm phiền.

## Cấu trúc

| Đường dẫn | Nội dung |
| --- | --- |
| `AppRoot.tsx` | Chọn gia phả để mở (trên máy, trên máy chủ, link chia sẻ), lời mời; `App` được key theo nguồn nên chuyển nguồn là dựng lại sạch |
| `App.tsx` | Khung trang, thanh trên cùng, chuyển trang, nhập/xuất, các thông báo, thanh gia phả chung và đề xuất |
| `hooks/useFamilyTree.ts` | Trạng thái gia phả của một nguồn: nạp/lưu (trình duyệt hoặc máy chủ), thêm/sửa/xoá, hoàn tác, đề xuất chưa gửi, nhắc sao lưu |
| `hooks/useAuth.tsx` | Có máy chủ không, ai đang đăng nhập, hộp thoại đăng nhập; link đăng nhập/đặt lại mật khẩu trong email |
| `components/auth/`, `components/family/` | Đăng nhập, menu tài khoản; bảng quản trị gia phả chung (thành viên, lời mời, link chia sẻ, đề xuất, nhật ký), gửi đề xuất, nhận lời mời |
| `utils/api.ts` | Gọi API máy chủ (header chống CSRF, lỗi có `code`) |
| `utils/remoteTree.ts` | Gia phả trên máy chủ phía app: gửi lần lượt theo phiên bản, nhận thay đổi của người khác, giữ đề xuất đang viết |
| `utils/changes.ts`, `utils/permissions.ts` | Định dạng thay đổi theo từng người (`TreeChanges`), quyền theo vai trò và chi, ẩn thông tin riêng tư cho link chia sẻ — dùng chung cho app và máy chủ |
| `utils/changeDetails.ts` | Diễn giải thay đổi thành chữ (trường cũ → mới) cho đề xuất và nhật ký |
| `server/` | Máy chủ Hono + SQLite: tài khoản, phiên, gia phả, quyền, đề xuất, nhật ký ([may-chu.md](may-chu.md)) |
| `components/` | Giao diện: cây (`ReactFlowFamilyTree`, `FamilyNode`), danh sách, sự kiện, dòng thời gian, thống kê, hồ sơ, form, `DateInput`, `WelcomeScreen` |
| `components/map/` | Bản đồ (Leaflet, tải khi mở tab), chọn tọa độ, form địa điểm, mộ phần/thờ tự, nhà ở |
| `components/ui/` | Khung hộp thoại dùng chung, xác nhận và thông báo |
| `utils/treeOps.ts` | Thêm/sửa/xoá người và địa điểm (hàm thuần), đồng bộ vợ chồng, thủy tổ tự lùi lên |
| `utils/storage.ts` | IndexedDB / localStorage, chuyển dữ liệu cũ, cất bản hỏng, ghi gộp, nhắc sao lưu |
| `utils/schema.ts` | Phiên bản định dạng dữ liệu và các bước nâng cấp |
| `utils/backup.ts` | Tệp sao lưu JSON: tạo, kiểm tra, khôi phục |
| `utils/gedcom.ts` | Nhập/xuất GEDCOM 5.5.1 |
| `utils/dates.ts`, `utils/calculateAge.ts` | Ngày đầy đủ/thiếu, nhập ngày, tuổi, còn sống/đã mất, ngày giỗ của một người |
| `utils/lunarCalendar.ts` | Âm – dương lịch, can chi, ngày giỗ |
| `utils/relationship.ts`, `utils/relationshipPath.ts` | Xưng hô, đường liên hệ, số đời, chọn thủy tổ |
| `utils/kinship.ts`, `hooks/useMe.ts` | Mọi người theo quan hệ với "tôi" (nhóm, số bậc, hai chiều xưng hô); "tôi" lưu trong `localStorage` |
| `utils/familyRoles.ts`, `utils/marriage.ts` | Vai vế tự tính, ngày cưới từng cuộc hôn nhân |
| `utils/layout.ts` | Dựng đồ thị cây (đơn vị vợ chồng) và xếp vị trí kiểu tidy tree (tuyến tính, nghìn người vẫn tức thì) |
| `utils/geo.ts` | Đọc tọa độ, vị trí mộ, link chỉ đường, lộ trình |
| `utils/treeImage.ts` | Ảnh PNG toàn cây, in cây (tải khi dùng) |
| `utils/familyBook.ts`, `utils/print.ts` | Sổ gia phả để in (HTML), in một tài liệu từ khung ẩn |
| `utils/connectors.ts` | Đường nối của cây (một lớp SVG) |
| `utils/pwa.ts`, `pwa/service-worker.js` | Đăng ký service worker, chạy offline, báo bản mới |
| `utils/sampleData.ts`, `utils/sampleBurials.ts` | Gia phả mẫu, mộ phần và nơi thờ mẫu |
| `tests/` | Kiểm thử Vitest cho `utils/` và máy chủ (`server.test.ts`) |

## Dữ liệu

`FamilyTreeData` (`types.ts`) gồm `people` (theo id), `places` (khu mộ, nơi thờ), `rootId` (thủy tổ)
và `isSample` cho gia phả mẫu.

- **Ngày** là chuỗi `YYYY-MM-DD`, hoặc `YYYY-MM` / `YYYY` khi chỉ biết một phần; cờ `birthDateApprox`
  / `deathDateApprox` cho ngày ước tính. Luôn đọc ngày qua `utils/dates.ts` (`dateParts`,
  `formatDate`, `isDefinitelyBefore`…), không dùng `new Date(chuỗi)`.
- **Còn sống hay đã mất**: dùng `isDeceased(person)` — tính cả `deathDate`, cờ `deceased`, ngày giỗ
  `deathLunar` và người sinh quá 110 năm. Không kiểm `!!person.deathDate`.
- **Id**: `newId()` (`utils/id.ts`) — thời gian + ký tự ngẫu nhiên, đủ ngắn cho tham chiếu GEDCOM.

### Phiên bản định dạng

Dữ liệu lưu và tệp sao lưu mang `schemaVersion` (hiện là 3). Khi đổi cấu trúc dữ liệu:

1. Tăng `SCHEMA_VERSION` trong `utils/schema.ts`.
2. Thêm bước `MIGRATIONS[phiên bản cũ]` biến dữ liệu cũ thành mới.
3. Thêm kiểm thử trong `tests/storage.test.ts`.

Dữ liệu có `schemaVersion` lớn hơn bản app đang chạy (tab cũ sau khi triển khai bản mới) không bao giờ
bị ghi đè: app báo lỗi và ngừng lưu.

### Lưu trữ

- IndexedDB, cơ sở `gia-pha`, kho `kv`, khóa `familyTreeData` (chuỗi JSON). Không có IndexedDB thì
  dùng `localStorage` cùng khóa.
- Dữ liệu `localStorage` của bản cũ được chép sang IndexedDB, đọc lại khớp mới xoá bản cũ.
- Bản không đọc được được cất ở khóa `familyTreeData.unreadable-<thời điểm>`; không cất được thì
  ngừng lưu.
- "Tôi là ai" (`familyTreeData.me`, và `familyTreeData.me.family.<id>` cho từng gia phả trên máy chủ)
  là tuỳ chọn của từng máy, không nằm trong dữ liệu gia phả.
- Gia phả mở lần trước: `familyTreeData.source` (`family:<id>`; không có là gia phả trên máy).
- Gia phả trên máy chủ không lưu vào IndexedDB: app luôn tải bản mới nhất từ máy chủ.
- Ngày sao lưu gần nhất và lần hoãn nhắc sao lưu nằm ở `localStorage`
  (`familyTreeData.lastBackupAt`, `familyTreeData.backupReminderSnoozedUntil`).

### GEDCOM

Xuất rồi nhập lại không mất dữ liệu (có kiểm thử với toàn bộ gia phả mẫu).

| Dữ liệu | Thẻ |
| --- | --- |
| Tên, giới tính, sinh, mất | `NAME`, `SEX`, `BIRT/DATE`, `DEAT/DATE` (`ABT 1850`, `MAR 1950`…); mất không rõ ngày `1 DEAT Y` |
| Cha mẹ, con nuôi, vợ chồng, ngày cưới | `FAM` với `HUSB`/`WIFE`/`CHIL`, `FAMC` + `PEDI adopted`, `MARR/DATE` |
| Vai vế, ảnh link, tiểu sử | `TITL`, `OBJE/FILE`, `NOTE` |
| Mộ | `BURI` với `DATE` (cải táng), `PLAC` + `MAP`, `NOTE` (vị trí, loại mộ) |
| Nhà ở | `RESI` với `TYPE`, `ADDR`, `PHON`, `PLAC/MAP`, `NOTE`, `REFN`, `_PRIM` |
| Riêng của app | `_LUNAR` (ngày giỗ âm), `_BRANCH` (chi), `_PHOTO` (ảnh tải lên, chia `CONC`), `_WORSHIP`, `_PHON`, `_EMAIL`, `_SOCIAL`, `_CARETAKER` |
| Khu mộ, nơi thờ | bản ghi `0 @L1@ _PLAC` với `NAME`, `TYPE`, `ADDR`, `MAP`, `_CARETAKER`, `NOTE`, `REFN`; mộ và nơi thờ trỏ tới bằng `_PLAC @L1@` |

Tệp từ phần mềm khác: ngày `EST/CAL/BEF/AFT` đọc thành ngày ước tính; khoảng (`BET … AND …`) và lịch
khác được giữ trong tiểu sử thay vì đoán; mỗi tên `PLAC` của mộ thành một khu mộ.

## Hiệu năng

App được đo với gia phả 1.500 và 3.000 người (bản build): mở trang Cây ~0,1 giây, lưu một thay đổi
~0,05–0,1 giây. Những điều giữ cho nó nhanh — đừng phá khi sửa:

- Thuật toán trên cây là tuyến tính: dùng `childrenIndex()` (`utils/relationshipPath.ts`) thay vì lọc
  toàn bộ danh sách cho mỗi người; bố cục cây (`utils/layout.ts`) là tidy tree tự viết, không dùng dagre.
  `tests/largeTree.test.ts` kiểm với 6.000 người.
- Cây chỉ dựng thẻ đang trong khung nhìn (`onlyRenderVisibleElements`); mọi node khai báo sẵn
  `width`/`height`, nếu không React Flow vẫn dựng mọi thẻ chưa đo. Khi thu nhỏ dưới 0,45 thẻ chỉ còn
  tên và năm. Đường nối vẽ trong một lớp SVG (`utils/connectors.ts`) nên luôn hiện đủ.
- Cây lớn mở ở mức phóng đọc được quanh thủy tổ, không "vừa khung" (vừa khung = mọi thẻ lọt khung).
- Danh sách và dòng thời gian hiện theo trang (150/200 mục, thêm khi cuộn); các trang được `memo`
  để mở/đóng hộp thoại không vẽ lại cả trang. Ô chọn người trong form là ô tìm theo tên.

## Kiểm thử

- `npm test` chạy Vitest cho mọi hàm trong `utils/` (lịch âm 1900–2099, xưng hô, ngày tháng, GEDCOM,
  lưu trữ và nâng cấp dữ liệu, thao tác trên cây, tọa độ, bố cục cây, quyền, đồng bộ với máy chủ) và
  cho API máy chủ (`tests/server.test.ts`: đăng nhập, quyền theo chi, xung đột, đề xuất, lời mời, link
  chia sẻ — gọi `app.request()` trên SQLite trong bộ nhớ, có đồng hồ giả).
- Giao diện chưa có kiểm thử tự động trong repo. Trước khi phát hành nên tự thử trên trình duyệt:
  màn hình bắt đầu và gia phả mẫu; thêm người với ngày thiếu, đã mất, ngày giỗ âm; xoá rồi hoàn tác;
  sao lưu → khôi phục; xuất → nhập GEDCOM; tải ảnh cây; điện thoại (390 px) và máy tính 1024–1366 px;
  tắt mạng rồi tải lại bản build.

## Triển khai

Có hai cách: chỉ ứng dụng (trang tĩnh, gia phả nằm trong trình duyệt), hoặc ứng dụng kèm máy chủ để cả
họ dùng chung — chạy `npm start` hoặc Docker, xem [may-chu.md](may-chu.md).

`dist/` là trang tĩnh với đường dẫn tương đối (`base: './'`), chạy được ở gốc tên miền hoặc trong thư
mục con, trên bất kỳ static host nào (GitHub Pages, Netlify, Cloudflare Pages…).

- **GitHub Pages**: `.github/workflows/deploy.yml` chạy test, build và triển khai mỗi lần push lên
  `main` (hoặc chạy tay). Cần bật một lần: *Settings → Pages → Source: GitHub Actions*. Địa chỉ dạng
  `https://<tài khoản>.github.io/<repo>/`.
- **CI**: `.github/workflows/ci.yml` chạy typecheck, test và build cho mỗi push/PR.

### Service worker

Plugin `serviceWorker` trong `vite.config.ts` tạo `dist/sw.js` từ `pwa/service-worker.js`, kèm danh
sách mọi tệp của bản build và một mã phiên bản. Trang mở bằng mạng trước (bản mới hiện ngay lần tải
sau), tệp build lấy từ cache; khi có bản mới, app báo và chỉ chuyển khi người dùng bấm *Tải lại*.
Thêm tệp tĩnh mới vào `public/` mà app cần khi offline thì thêm vào `PUBLIC_FILES` trong
`vite.config.ts`.
