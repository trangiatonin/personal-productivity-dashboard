# SEC-01A — Full Repository Security Audit

Ngày audit: 2026-12-29
Repository: trangiatonin/personal-productivity-dashboard
Branch: feature/env-06.1-test-harness
Baseline HEAD: 621ef48a09ab3165857f5940b6177126dbe5d656

## A. Executive Summary

### Verdict

| Gate | Verdict | Căn cứ |
| --- | --- | --- |
| Audit Completion | PASS, có giới hạn môi trường được ghi rõ | Đã xác minh baseline, inventory 66 tracked files, review application, database, CI và test harness; chạy các check khả dụng; scanner/runtime không khả dụng được ghi NOT RUN. |
| Security Quality Gate | FAIL | DB-02 là đường ghi Note sai cấu trúc; DB-01 là rủi ro chu trình task dưới snapshot REPEATABLE READ; DB-03 deadlock availability được ghi nhận trước đây và còn trong SQL hiện tại. |
| Database Quality Gate | FAIL | DB-01/02/03 chưa được xử lý; runtime PostgreSQL 17 và Supabase local không chạy được trong môi trường audit này. |
| Merge Readiness | BLOCKED | Không nên merge thay đổi ứng dụng/schema liên quan cho đến khi các integrity và concurrency finding được xử lý, rồi chạy lại runtime gates. Báo cáo audit riêng có thể được review. |

### Kết quả chính

- [FACT] Branch, HEAD và working tree khớp baseline yêu cầu; branch track origin/feature/env-06.1-test-harness.
- [FACT] Không có production hoặc remote database nào được truy cập. Không có PostgreSQL test connection nào được mở.
- [FACT] Gitleaks 8.30.1 quét working tree và toàn bộ refs local: exit 0, 0 findings. Archive tải từ upstream chính thức và SHA-256 được xác minh.
- [FACT] npm audit toàn bộ lockfile và audit production-only đều exit 0, 0 advisory. npm ci dry-run và dependency tree check đều thành công.
- [FACT] JS tests 8/8, database-safety/evidence unit tests 12/12, schema static assertions 61, syntax checks 40/40 và Supabase config validation đều PASS.
- [FACT] Semgrep CE, PostgreSQL 17, native PostgreSQL runtime và Supabase local runtime không khả dụng. Những phần này là NOT RUN, không thay bằng static analysis.
- [INFERENCE] Database schema hiện không đạt integrity gate vì DB-02. DB-01 và DB-03 tiếp tục là rủi ro về integrity và availability theo điều kiện đã nêu.
- [ASSUMPTION] Không giả định kết quả của bất kỳ production dataset, hosted Supabase project hoặc báo cáo Task 4.5 không truy cập được.

Không sửa application source, migration SQL, dependencies, lockfile, workflow hoặc test. Báo cáo này không phải remediation.

## B. Environment & Git Baseline

| Hạng mục | Kết quả |
| --- | --- |
| Git root | D:/Project/Vibe-Coding/personal-productivity-dashboard |
| Branch | feature/env-06.1-test-harness |
| HEAD | 621ef48a09ab3165857f5940b6177126dbe5d656 |
| Expected HEAD | 621ef48a09ab3165857f5940b6177126dbe5d656 |
| Working tree trước audit | Clean |
| Upstream | origin/feature/env-06.1-test-harness |
| Node.js | v26.14.0 |
| npm | 11.21.3 |
| PostgreSQL client | psql 18.7 tại C:/Program Files/PostgreSQL/18/bin/psql.exe |
| PostgreSQL 17 | Không cài. Windows services PostgreSQL 18 và 19 đang chạy; audit không kết nối đến các service này. |
| Supabase CLI | 3.5.0, từ dependency local đã pin; config validation thành công. CLI báo có 3.8.0 mới hơn, không cập nhật dependency trong nhiệm vụ này. |
| Docker | Client 29.10.1; Docker daemon/API không chạy. |
| Semgrep | Không có executable; Python không cài. |
| Gitleaks | 8.30.1, executable tạm trong TEMP; archive SHA-256 d29144deff3a68aa93ced33dddf84b7fdc26070add4aa0f4513094c8332afc4e khớp checksum trong release chính thức. |
| actionlint | Không có executable; workflow được review thủ công. |

Gitleaks release provenance: [Gitleaks v8.30.1 upstream release](https://github.com/gitleaks/gitleaks/releases/tag/v8.30.1). Không cài global package và không tải source project lên dịch vụ scan.

## C. Repository Coverage

Git inventory gồm 66 tracked files:

| Phạm vi | Số tracked files | Coverage |
| --- | ---: | --- |
| Root files | 6 | README, AGENTS, package config/lockfile, .gitignore và HTML entry point |
| .github/workflows | 2 | Cả hai workflow CI |
| css | 4 | Toàn bộ CSS; kiểm tra external URL, @import và url() |
| js | 19 | SPA entry, core, repository, storage, validation, router, export, utility và feature modules |
| supabase | 31 | Config, README, 3 migrations và 25 test/evidence files |
| tests | 4 | JS tests và browser test runner |
| Tổng | 66 | Toàn bộ tracked inventory |

Manual review tập trung vào toàn bộ HTML/CSS/JS application, storage/repository/validation/export/router, migrations và functions, RLS/grants, CI workflows, database guards, native runner, local Supabase runner, auth fixtures, concurrency scenarios, evidence generation và architecture POCs.

Gitleaks working-tree target là repository root; filesystem inventory có 1,216 files nếu bỏ .git metadata, gồm 66 tracked files cùng ignored/untracked dependencies/assets/editor file. Gitleaks không xuất counter scanned/skipped ở chế độ output được dùng. History scan dùng toàn bộ refs local; repository có 26 commit objects reachable qua refs tại thời điểm audit.

### Exclusions và lý do

- .git object database không được review như source tree; Gitleaks history scan dùng git log trên toàn bộ local refs.
- node_modules không được line-by-line review vì là generated third-party code; npm audit, npm ls và lockfile dry-run được dùng cho dependency coverage. Gitleaks working-tree scan vẫn target thư mục repository.
- assets và personal-productivity-dashboard.code-workspace là ignored/untracked, không thuộc tracked repository baseline. Không chỉnh sửa các file này.
- Không có deployment/server header config được track. Không thể xác minh HTTP response headers hoặc production CSP.
- Không truy cập hosted Supabase, production DB, GitHub Actions runtime hiện hành hoặc remote refs ngoài local tracking metadata theo giới hạn của nhiệm vụ.
- Không tìm thấy docs/security hoặc báo cáo Task 4.5-R1/R2/R2.2 trong repository/workspace search. R2.1 có README và POC code hiện hành, nhưng không có report riêng.

## D. Automated Scanner Results

| Scanner | Version / rules | Command và phạm vi | Exit | Kết quả |
| --- | --- | --- | ---: | --- |
| Semgrep CE | Không cài; không có ruleset chạy | NOT RUN. Semgrep và Python không có; Docker daemon không chạy nên không có runtime cô lập khả dụng. Không upload source hoặc gọi cloud scan. | N/A | Findings N/A, không được xem là 0 findings. |
| Gitleaks working tree | 8.30.1; built-in default rules | gitleaks dir --redact=100 --no-banner --log-level error --report-format json --report-path=- . | 0 | 0 findings. Tracked files nằm trong scope này. |
| Gitleaks local history/refs | 8.30.1; built-in default rules | gitleaks git --log-opts=--all --redact=100 --no-banner --log-level error --report-format json --report-path=- . | 0 | 0 findings qua toàn bộ refs local. Không có secret value trong output. |
| npm audit all | npm 11.21.3, npm registry cấu hình https://registry.npmjs.org/ | npm.cmd audit --json | 0 | 0 info/low/moderate/high/critical advisories trên dependency graph trong lockfile. |
| npm audit production-only | npm 11.21.3 | npm.cmd audit --omit=dev --json | 0 | 0 advisories. package.json không khai báo dependencies runtime; pg và supabase là devDependencies. |
| Lockfile consistency | npm 11.21.3 | npm.cmd ci --dry-run --ignore-scripts --no-audit --no-fund; npm.cmd ls --all --depth=0 | 0 / 0 | Dry-run và installed top-level tree nhất quán; không chạy install script, không sửa lockfile. |

Gitleaks JSON được xử lý trong memory; không giữ raw report trong repository. Không ghi nhận findings nên không cần phân loại public/anon key, placeholder, fixture hay secret thật. Kết quả scanner không chứng minh hệ thống an toàn tuyệt đối.

## E. Findings Register

Không có CRITICAL hoặc HIGH finding. Các severity dưới đây phản ánh tác động có bằng chứng, không chỉ dựa trên pattern.

### SEC-F001 — Note linked-entity CHECK cho phép NULL bypass

- Severity: MEDIUM
- Confidence: HIGH
- Status: CONFIRMED, source-level. Runtime PostgreSQL trong audit này NOT RUN.
- Component: PostgreSQL collection integrity.
- Location: supabase/migrations/20261208000000_create_productivity_collections.sql:125-133; supabase/migrations/20261208000001_harden_collection_integrity.sql:16-17.
- Redacted evidence: CHECK branch thứ hai dùng linked_entity_type IN (...) khi field có thể NULL. SQL trả UNKNOWN cho biểu thức này; CHECK constraint chấp nhận TRUE hoặc UNKNOWN. Trigger trả NEW khi linked_entity_type IS NULL.
- Attack surface: authenticated INSERT/UPDATE trên public.notes, nếu request giữ RLS ownership hợp lệ.
- Preconditions: user có authenticated session và ghi Note của chính user với linked_entity_type=NULL, linked_entity_id khác NULL.
- Reproduction: POC mô tả payload này tại supabase/tests/architecture-poc-native.mjs:209-212 và architecture-poc-postgrest.mjs:172-173. Các runtime POC không chạy trong audit này.
- Security impact: tạo Note có reference pair không hợp lệ và không được target validation kiểm tra. Đây là data integrity failure; không phải cross-user authorization bypass.
- Recommended remediation: sửa truth table của constraint để chỉ chấp nhận ba trường NULL cùng nhau hoặc bộ reference hợp lệ; áp dụng điều kiện tương đương khi INSERT và UPDATE.
- Regression test: thử đủ tổ hợp NULL/non-NULL của type, ID và id_is_number; bảo đảm pair sai bị reject và kiểm tra SQLSTATE, kể cả qua PostgREST.
- Mapping: DB-02.

### SEC-F002 — Task cycle có thể lọt qua stale REPEATABLE READ snapshot

- Severity: MEDIUM
- Confidence: HIGH
- Status: POTENTIAL. Cơ chế được xác định trong source; runtime POC chưa chạy trên PostgreSQL 17.
- Component: task dependency trigger and concurrency.
- Location: supabase/migrations/20261208000001_harden_collection_integrity.sql:453-490; supabase/migrations/20261208000002_serialize_task_cycles_and_freeze_identity.sql:29-35; supabase/tests/architecture-poc-native.mjs:384-414.
- Redacted evidence: transaction-scoped advisory lock serialize writes theo user, nhưng REPEATABLE READ giữ snapshot cũ qua lúc chờ lock. Sau-statement graph scan dùng transaction snapshot đó; nếu snapshot có trước transaction đối thủ commit, scan có thể không thấy edge mới của đối thủ.
- Attack surface: hai transaction cập nhật các task khác nhau của cùng user qua đường SQL chạy ở REPEATABLE READ.
- Preconditions: hai concurrent writer, transaction thứ hai lấy snapshot trước khi transaction thứ nhất commit, và cả hai cùng thêm hai cạnh tạo cycle.
- Reproduction: POC-03 tạo schedule này cho READ COMMITTED, REPEATABLE READ và SERIALIZABLE. Chạy npm run test:db:poc:native cần PostgreSQL 17 loopback/scratch; NOT RUN vì môi trường thiếu PG17 và PPD_PG_URL.
- Security impact: task dependency graph có thể commit cycle, làm hỏng invariant dữ liệu. Không có bằng chứng đây là đường mặc định của PostgREST trong cấu hình hiện tại.
- Recommended remediation: thiết kế lại isolation/locking/constraint strategy để snapshot stale không thể commit graph sai; xác nhận hành vi trên isolation levels được hỗ trợ.
- Regression test: kiểm tra hai transaction song song ở READ COMMITTED, REPEATABLE READ và SERIALIZABLE; assert trạng thái cuối acyclic hoặc transaction có SQLSTATE serialization/integrity failure.
- Mapping: DB-01.

### SEC-F003 — Note write và target DELETE có lock-order inversion, gây 40P01

- Severity: MEDIUM
- Confidence: HIGH
- Status: CONFIRMED bởi source hiện tại và runtime evidence lịch sử trên cùng migration tree; chưa lặp lại runtime tại HEAD audit.
- Component: polymorphic Note link concurrency.
- Location: supabase/migrations/20261208000001_harden_collection_integrity.sql:24-41, 66-88; supabase/tests/concurrency.test.mjs:540-576.
- Redacted evidence: Note BEFORE trigger lấy advisory lock rồi SELECT target FOR KEY SHARE. Target DELETE đã giữ row lock trước khi chạy BEFORE DELETE trigger lấy advisory lock. Hai request ngược thứ tự có thể chờ nhau.
- Attack surface: authenticated Note INSERT/UPDATE chạy đồng thời với DELETE target tương ứng.
- Preconditions: hai transaction overlap tại đúng đoạn advisory-lock/target-row-lock schedule.
- Reproduction: checked-in supabase/tests/evidence/ENV-06.5.md:38, 47, 63 ghi A1/A2 tái hiện SQLSTATE 40P01 trên native PostgreSQL 17 và Supabase local tại commit a3531b20976d71bc85d0b6c7dd526b6f1162f92f. Migration files của commit đó và HEAD 621ef48a09ab3165857f5940b6177126dbe5d656 byte-identical. Runtime hiện tại không chạy.
- Security impact: một request bị transaction abort, giảm availability. Evidence nêu dữ liệu vẫn nguyên vẹn; không phải authorization bypass hoặc confirmed data corruption.
- Recommended remediation: sắp xếp lock acquisition nhất quán trước khi có row-lock inversion; review thiết kế delete/reference hoặc dùng cơ chế khác để serialize.
- Regression test: giữ A1/A2 fail propagation cho SQLSTATE 40P01; sau remediation, lặp race ở native PG17 và local Supabase, xác nhận không deadlock và final integrity.
- Mapping: DB-03.

### SEC-F004 — POC summary không phản ánh baseline NULL-bypass FAIL

- Severity: LOW
- Confidence: HIGH
- Status: CONFIRMED về reporting semantics; runtime POC chưa chạy lần audit này.
- Component: architecture POC evidence and CI summary.
- Location: supabase/tests/architecture-poc-native.mjs:209-212; supabase/tests/architecture-poc-postgrest.mjs:172-173, 265-266.
- Redacted evidence: POC ghi event baseline_null_match_simple_bypass với classification FAIL nếu baseline trả HTTP 201. Event đó không thêm failure vào failures array; summary cuối chỉ xét failures.length. Vì vậy prototype assertions có thể PASS trong khi baseline event ghi FAIL.
- Attack surface: reviewer đọc top-level POC/CI summary thay vì mở JSONL artifact.
- Preconditions: candidate prototype checks thành công trong khi baseline NULL bypass được chấp nhận.
- Reproduction: logic status được xác định trực tiếp từ source; HTTP runtime không chạy.
- Security impact: summary PASS có thể bị hiểu nhầm thành production schema đã qua kiểm tra baseline. Đây là evidence clarity/false-assurance issue; finding DB-02 vẫn là lỗi integrity gốc.
- Recommended remediation: phát summary riêng cho baseline và prototype; nếu tiêu đề POC được dùng làm security gate thì đưa baseline status vào final verdict, không gộp hai phạm vi.
- Regression test: fixture event baseline FAIL cùng candidate PASS phải tạo summary hiển thị cả hai trạng thái rõ ràng; kiểm tra CI step summary không che event.
- Mapping: DB-02 và POC-05 reporting.

### SEC-F005 — Nested JSON key __proto__ đổi prototype clone và bị mất khi serialize

- Severity: LOW
- Confidence: HIGH
- Status: POTENTIAL. Hành vi clone được tái hiện; hiện không có user-facing Habits editor hoặc import flow.
- Component: Validation Core.
- Location: js/core/validation.js:265-271; tests/validation.test.js:543-568.
- Redacted evidence: inspectJsonValue tạo cloned={} và gán cloned[key]. Với own key __proto__, assignment đổi prototype của clone thay vì tạo own data property.
- Attack surface: validator.validateRecord cho habits.schedule/target, hoặc repository create nếu một same-origin caller truyền JSON object có key __proto__.
- Preconditions: nested JSON do caller cung cấp chứa own __proto__ key.
- Reproduction: chạy Node snippet read-only với habit schedule có __proto__ enumerable: result valid=true, own_proto_key=false, inherited_probe=yes, global_probe=null, serialized schedule={}. Không ghi file hoặc sửa prototype toàn cục.
- Security impact: local nested clone nhận inherited property và key bị rơi khỏi JSON export/storage round-trip. Không có bằng chứng Object.prototype bị sửa; không gọi đây là global prototype pollution.
- Recommended remediation: clone nested object bằng null-prototype object hoặc define own data properties an toàn.
- Regression test: giữ __proto__, constructor và prototype như JSON data; xác nhận không tạo inherited fields và round-trip không mất key.
- Mapping: không trùng DB finding.

### SEC-F006 — Auth deletion test nuốt cleanup failures

- Severity: LOW
- Confidence: HIGH
- Status: CONFIRMED từ test harness source; runtime không chạy trong audit này.
- Component: Supabase Auth deletion test harness.
- Location: supabase/tests/auth-deletion.test.mjs:14-26, 53-56, 97-100.
- Redacted evidence: hai user được tạo tuần tự; helper chỉ trả ID sau khi HTTP status/body parse thành công. Trong finally, lỗi delete User A/B bị catch và bỏ qua. File này không dùng registry/cleanup helper được test trong auth-fixtures.mjs.
- Attack surface: local Auth integration test và môi trường CI local Supabase.
- Preconditions: Auth tạo fixture nhưng response hỏng/mất, hoặc cleanup API của User B thất bại.
- Reproduction: source path cho thấy test có thể kết thúc PASS dù cleanup request thất bại; runtime/injection chưa chạy.
- Security impact: fixture user và các collection records có thể tồn tại sau test; cleanup không được phản ánh vào test result.
- Recommended remediation: register ID ngay khi nhận được; gom cleanup failures và fail suite nếu fixture không được xóa; cân nhắc đối soát fixture theo unique email khi response creation không rõ.
- Regression test: inject lỗi khi tạo user thứ hai, login/delete failure; assert mọi ID biết được được cleanup và suite báo FAIL khi cleanup chưa hoàn tất.
- Mapping: test harness finding, không phải production app vulnerability.

## F. Existing Findings Mapping

| Known finding | Kết quả đối chiếu độc lập |
| --- | --- |
| DB-01 | Map SEC-F002. Trigger hiện có per-user advisory lock và graph scan sau statement; POC-03 thiết kế schedule RR với stale snapshot. Static mechanism high confidence; runtime current HEAD NOT RUN. |
| DB-02 | Map SEC-F001. CHECK ba-valued logic và trigger early return cho NULL xác nhận đường bypass ở source. Runtime current HEAD NOT RUN. |
| DB-03 | Map SEC-F003. Lock order inversion còn trong migrations hiện tại; ENV-06.5 ghi 40P01 A1/A2. Migrations tại commit cũ giống byte-for-byte HEAD hiện tại; chưa lặp runtime. |
| DB-04 | Chỉ thuộc singleton-guard architecture candidate trong architecture-poc-native.mjs:422-525. Candidate serializes unrelated users; không có singleton guard trong production migrations. Không mô tả là lỗi production schema. Runtime NOT RUN. |
| DB-05 | Chỉ thuộc generated-column candidate. PostgREST POC kiểm tra typed generated columns xuất hiện trong SELECT * và thay đổi response keys; production notes table không có generated columns này. Runtime NOT RUN. |
| DB-06 | Migration preflight đếm legacy dangling/unknown Note targets và thêm constraint NOT VALID; không tự sửa dữ liệu. Điều này bảo toàn dữ liệu legacy, còn write mới được kiểm tra bởi trigger/constraint ngoại trừ DB-02. Không có database hiện hành được đọc nên số row thực tế NOT VERIFIED. |

Task 4.5-R1/R2/R2.2 report không tìm thấy. R2.1 được review qua supabase/README.md và hai architecture POC, nhưng report nguyên bản không có. F-01 đến F-15 và Option C Revised: NOT VERIFIED; không suy diễn nội dung.

## G. Runtime Verification

Runtime versions cho lệnh dưới đây: Node v26.14.0, npm 11.21.3.

| Command | Exit | Assertions / kết quả | Database state / cleanup |
| --- | ---: | --- | --- |
| npm.cmd run test:js | 0 | 8 tests PASS, 0 FAIL; gồm export, provider và validation regressions. | Không dùng database. |
| npm.cmd run test:db:safety | 0 | 12 tests PASS, 0 FAIL; target guard, local opt-in, Auth fixture registry, evidence failures và native scratch cleanup unit tests. | Chỉ mock; không tạo database thật. |
| npm.cmd run test:schema:static | 0 | 61 static assertions PASS; 3 migration files theo timestamp; 101 pgTAP assertion calls vẫn tồn tại. | Static-only; không thực thi SQL trên PostgreSQL. |
| npm.cmd run check:syntax | 0 | 40/40 JavaScript files PASS. | Không có DB. |
| npm.cmd run validate:supabase-config | 0 | Supabase CLI 3.5.0; valid=true, complete=true, unknown_values=0, errors=0, warnings=0, remotes=[]. | Config only; không kết nối Supabase. |
| npm.cmd audit --json | 0 | 0 advisories. | Registry metadata; không gửi source code. |
| npm.cmd audit --omit=dev --json | 0 | 0 production advisories. | Registry metadata; không gửi source code. |
| npm.cmd ci --dry-run --ignore-scripts --no-audit --no-fund | 0 | Lockfile dry-run thành công. | Không chạy install scripts và không đổi lockfile. |
| npm.cmd ls --all --depth=0 | 0 | pg 8.23.1 và supabase 3.5.0 khớp top-level manifest. | Không có DB. |
| npm run test:db:native | NOT RUN | PostgreSQL 17 không khả dụng; PPD_PG_URL unset; không mở connection. | Không tạo scratch database. |
| npm run test:db / test:db:sql | NOT RUN | Docker daemon/API không chạy; Supabase local ports 54321/54322 không lắng nghe. | Không start stack, không chạy pgTAP. |
| test:db:auth / test:db:http / test:db:concurrency | NOT RUN | Phụ thuộc local Supabase/PostgreSQL target; không có target đã xác minh. | Không có Auth fixture hoặc row thay đổi. |
| test:db:poc:native / test:db:poc:http | NOT RUN | Cần native PostgreSQL 17 hoặc local Supabase runtime. | Không tạo scratch DB/table/user. |

Không ghi nhận HTTP status hoặc SQLSTATE runtime trong lượt audit này. SQLSTATE 40P01 trong SEC-F003 chỉ là historical evidence từ ENV-06.5, không phải kết quả mới của audit này. Không có final database inventory vì không kết nối database.

## H. False Positives

- Generic DOM-XSS rule trên innerHTML có thể đánh dấu js/modules/navigation.js:78, 87, 136. Nội dung là markup hằng tĩnh; route/path và trạng thái được đưa qua textContent. Không xác nhận DOM XSS.
- localStorage là caller-modifiable và không phải security boundary. Với kiến trúc hiện tại, đó là giới hạn thiết kế single-user local app, không phải authentication bypass.
- Security-definer functions trong migration đầu dùng search_path rỗng và public object qualification; migration tiếp theo chuyển helper phù hợp thành SECURITY INVOKER. Không thấy bằng chứng search_path hijack trong source đã review.
- Gitleaks không phát hiện secret. Không có secret match nào cần phân loại thành public key, fixture hay real credential.
- Semgrep không chạy nên không có Semgrep false-positive register.

## I. Security Architecture Assessment

### Frontend

- SPA hiện có shell, router, theme switch và export UI. Feature modules cho Tasks/Habits/Goals/Notes/Finance/Projects chưa có CRUD/rendering đầy đủ.
- Không thấy eval, Function constructor, script injection, third-party script, remote CSS import hoặc dynamic URL navigation.
- Hash router chấp nhận chuỗi tùy ý làm route nhưng chỉ hiển thị qua textContent; route không được ghép thành HTML hay URL ngoài.
- innerHTML chỉ dựng Settings markup tĩnh và khôi phục initial markup tĩnh. Không thấy user-controlled interpolation tại sink đó.
- Không có import UI/API. Validation mode “import” không tự tạo import functionality.
- JSON export đọc lần lượt sáu collection và tạo file JSON plaintext theo user action. UI có cảnh báo file gồm cả Notes và Finance; backup không mã hóa và không phải snapshot transaction atomic.
- index.html không khai báo CSP meta. Repository không track hosting/server response-header config; CSP, HSTS, X-Content-Type-Options, frame policy và Referrer-Policy thực tế chưa xác minh.

### Application Core & LocalStorage

- Storage service xử lý parse/stringify error, quota và unavailable storage; provider từ chối collection không phải array; repository kiểm tra record object, ID và duplicate strict equality.
- Validation Core giới hạn field, type, timestamp, ID và reference; repository áp dụng reference checks và delete RESTRICT trước khi gọi provider.
- JSON.parse trên LocalStorage không tự đảm bảo schema. getAll kiểm tra array/plain record/ID nhưng không validate lại toàn bộ field schema của mỗi record. LocalStorage không bảo vệ trước same-origin script, browser profile access hoặc DevTools.
- Không có import flow để nhận file không tin cậy. Backup export bao gồm Notes/Finance; quyền truy cập browser/download folder là boundary thực tế.
- SEC-F005 là lỗi clone cho nested JSON; chưa có feature consumer/user form hiện tại để biến nó thành global prototype pollution hoặc XSS.

### Supabase/PostgreSQL

- Sáu business tables bật RLS; authenticated DML policies lọc user_id bằng auth.uid(); migration corrective revoke quyền table broad trước khi grant authenticated và service_role.
- Composite keys/FKs bao gồm user_id, id và id_is_number; ownership và numeric/string identity được giữ riêng. Identity immutability và auth deletion cleanup có trong migration.
- Private helpers được qualify bằng schema và search_path rỗng; trigger functions nhạy cảm không grant execute cho API roles. service_role vẫn là privileged server role theo thiết kế và không được dùng trong frontend.
- Constraint cho Note pair có DB-02. Task graph locking còn DB-01 theo điều kiện RR; Note lock ordering còn DB-03 availability.
- DB-04/DB-05 là kiến trúc candidate POC, không phải production migration. DB-06 là bảo toàn legacy data; chưa đọc actual database state.

### GitHub Actions & Supply Chain

- Hai workflows khai báo contents: read; checkout, setup-node và upload-artifact pin theo full commit SHA.
- Không thấy pull_request_target, untrusted GitHub context được chèn trực tiếp vào shell, workflow input mở rộng quyền, hoặc secret được echo.
- npm ci dùng lockfile; npm audit không thấy advisory. pipefail và step outcomes được đưa vào summary; native cleanup verification có bước riêng.
- Database workflow dùng PostgreSQL local trên loopback và Supabase local stack; service token đặt rỗng. Artifacts gồm synthetic test/evidence logs với retention 14 ngày.
- Workflow được review thủ công; actionlint không khả dụng. Không kiểm tra GitHub runtime hoặc artifact hiện tại.

### Test Harness

- Database URL yêu cầu literal loopback, mode và database name được xác định; native runner dùng unique ppd_ci scratch names, không reuse database có sẵn, và cleanup database đã tạo.
- Local Supabase runner gọi status local, kiểm API/database ports, project ID, database identity, PostgreSQL major và migration history trước tests.
- Auth fixture registry đăng ký user trước login; HTTP harness kiểm counts và report cleanup. Auth deletion test riêng còn cleanup failure swallow tại SEC-F006.
- Concurrency runner ghi PASS/FAIL/INCONCLUSIVE và suite fail khi FAIL hoặc INCONCLUSIVE; evidence unit tests giữ partial/missing data thành NOT RUN/INCONCLUSIVE.
- POC-05 có baseline-vs-candidate status ambiguity tại SEC-F004.

## J. Prioritized Remediation Plan

Đây là khuyến nghị, không được triển khai trong SEC-01A.

1. **P1 — DB-02:** sửa Note pair CHECK/trigger để NULL type không thể bỏ qua validation.
2. **P2 — DB-03:** xử lý lock-order inversion giữa Note reference writes và target DELETE; giữ A1/A2 làm regression gate.
3. **P3 — DB-01:** bảo đảm task acyclicity qua stale REPEATABLE READ snapshots; xác định isolation contract và test trên PG17.
4. **P4 — SEC-F004/SEC-F006:** làm rõ summary baseline/prototype và khiến Auth cleanup failure ảnh hưởng exit status.
5. **P5 — SEC-F005:** clone nested JSON không dùng setter đặc biệt của __proto__; thêm round-trip regression.
6. Sau remediation, chạy native PG17, real pgTAP, Auth deletion, PostgREST/RLS, concurrency và cả native/HTTP architecture POC. Giữ Database Quality Gate FAIL cho đến khi failures không còn.

## K. Recommended Regression Tests

| Finding | Regression test |
| --- | --- |
| SEC-F001 | INSERT và UPDATE Note với từng NULL pair; invalid pair reject; valid typed link hoạt động; kiểm SQLSTATE/HTTP response qua PostgREST. |
| SEC-F002 | Concurrent task graph writes dưới READ COMMITTED, REPEATABLE READ, SERIALIZABLE; kiểm graph cuối luôn acyclic hoặc transaction bị từ chối rõ ràng. |
| SEC-F003 | A1 Note INSERT vs target DELETE và A2 Note UPDATE vs target DELETE lặp nhiều lần trên native PG17 và Supabase local; không có 40P01, final graph/link đúng. |
| SEC-F004 | Baseline event FAIL cùng candidate checks PASS phải thể hiện baseline FAIL trong top-level evidence và CI summary. |
| SEC-F005 | Nested JSON __proto__/constructor/prototype round-trip giữ data key, không tạo inherited probe, không sửa Object.prototype. |
| SEC-F006 | Inject lỗi create/login/delete user thứ hai; mọi fixture ID đã biết được dọn; cleanup failure làm suite FAIL và có evidence redacted. |

## L. Evidence Limitations

- Semgrep CE NOT RUN do không có Python/CLI và Docker daemon. Gitleaks, npm audit và manual source review không thay thế Semgrep.
- Không có PostgreSQL 17. Máy có PostgreSQL 18.7 client và local PostgreSQL 18/19 services; không dùng vì sai major và người dùng yêu cầu PG17.
- Docker client có nhưng daemon/API unavailable; không thể khởi chạy Supabase local hoặc real pgTAP.
- Không truy cập remote database, production, hosted Supabase hoặc GitHub Actions trực tiếp.
- Task 4.5-R1/R2/R2.2, Option C Revised và F-01–F-15 không có nội dung truy cập được; đánh dấu NOT VERIFIED.
- ENV-06.5 là historical evidence ở commit cũ. Migration tree trùng với current HEAD, nhưng không coi đó là runtime run mới tại HEAD 621ef.
- Gitleaks output không cung cấp số file scanned/skipped; inventory filesystem được nêu riêng. Không có Semgrep files/results count vì scanner không chạy.
- Không scanner nào chứng minh hệ thống an toàn tuyệt đối; review không thay thế production deployment/configuration assessment.

## M. Cleanup & Git Status

- Baseline trước audit: clean, đúng branch/HEAD, tracking remote branch.
- Không đổi tracked application source, CSS, test source, workflow, migration, package.json hoặc package-lock.json.
- npm ci chỉ chạy với --dry-run và --ignore-scripts.
- Không kết nối database; không tạo test user, scratch DB/table, artifact hoặc PostgREST schema change.
- Gitleaks raw report không được giữ. Executable/archive tạm trong TEMP được xóa sau khi xác minh checksum và chạy scans.
- Không có raw scanner output hoặc secret trong deliverable.
- Thay đổi duy nhất được tạo trong repository là báo cáo này.

## N. Final Verdict

- **Audit Completion: PASS**, với Semgrep và database runtime được công khai là NOT RUN.
- **Security Quality Gate: FAIL** do SEC-F001, SEC-F002 và SEC-F003; SEC-F004 đến SEC-F006 làm giảm độ tin cậy của POC evidence/cleanup.
- **Database Quality Gate: FAIL**; giữ nguyên mọi known failures, không che giấu bằng static test PASS.
- **Merge Readiness: BLOCKED** cho thay đổi ứng dụng/database cần gate này.

Không áp dụng remediation. Chờ review báo cáo và phê duyệt riêng trước khi bắt đầu sửa lỗi.
