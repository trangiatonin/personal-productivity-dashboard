# Personal Productivity Dashboard

Dashboard cá nhân để quản lý công việc và năng suất. Giao diện ứng dụng hiện bằng tiếng Việt; dự án đang được phát triển theo từng module.

## Công nghệ

- HTML5, CSS3
- Vanilla JavaScript ES6+ theo ES Modules
- LocalStorage để lưu dữ liệu trên trình duyệt; JSON cho bản sao lưu

## Trạng thái

- Đã có: khung giao diện dashboard, điều hướng các khu vực, chuyển giao diện sáng/tối, các lớp lưu trữ/repository và kiểm tra dữ liệu, cùng chức năng tải bản sao lưu JSON.
- Đang phát triển: các module công việc, thói quen, mục tiêu, ghi chú, tài chính, dự án, Pomodoro và phân tích. Các khu vực này chưa có đầy đủ chức năng quản lý dữ liệu.

## Yêu cầu

- Trình duyệt hiện đại có hỗ trợ ES Modules và LocalStorage.
- Node.js phiên bản có hỗ trợ `node:test` để chạy automated tests.
- Static server để phục vụ các file; không mở `index.html` trực tiếp bằng `file://`.

## Chạy dự án

```bash
git clone https://github.com/trangiatonin/personal-productivity-dashboard.git
cd personal-productivity-dashboard
```

Khởi chạy bằng static server. Ví dụ với Python:

```bash
python -m http.server 8000
```

Mở <http://localhost:8000> trong trình duyệt. Có thể dùng bất kỳ static server nào tương đương.

## Automated tests

Từ thư mục gốc, cài dependencies và chạy JavaScript regression tests:

```bash
npm ci
npm run test:js
npm run test:schema:static
npm run test:db:safety
npm run check:syntax
npm run validate:supabase-config
```

Database tests hỗ trợ Windows và Ubuntu 24.04 với Node.js 24 và PostgreSQL 17. Native runner cần `psql` trên `PATH`, kết nối literal loopback qua `PPD_PG_URL`, và quyền tạo/xóa database. Runner tạo hai scratch database riêng cho migration mới và legacy upgrade rồi chỉ xóa database do lượt chạy đó tạo. Không cần Docker cho native tests. Điều kiện và hướng dẫn test Supabase Auth/pgTAP nằm trong [supabase/README.md](supabase/README.md).

## Dữ liệu và sao lưu

Dữ liệu do lớp storage quản lý được lưu trong LocalStorage của trình duyệt, với khóa có tiền tố `ppd:`. Dữ liệu chỉ tồn tại trong phạm vi trình duyệt/profile tương ứng. Chức năng Export hiện có tạo và tải bản sao lưu JSON cho các collection mà repository quản lý; đây là xuất dữ liệu, chưa có chức năng nhập JSON.
