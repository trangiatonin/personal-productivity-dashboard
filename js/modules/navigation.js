import { ROUTES } from "../core/router.js";
import { createBackup, downloadBackup } from "../core/export.js";

const ROUTE_CONTENT = Object.freeze({
  "/dashboard": {
    title: "Tổng quan",
    heading: "Một nhịp làm việc rõ ràng hơn.",
    description:
      "Không gian cá nhân của bạn đang được thiết lập. Các công cụ sẽ xuất hiện tại đây khi từng module được hoàn thiện.",
  },
  "/tasks": {
    title: "Công việc",
    heading: "Công việc",
    description: "Module Công việc chưa được triển khai; hiện chưa có danh sách hay thao tác nghiệp vụ.",
  },
  "/habits": {
    title: "Thói quen",
    heading: "Thói quen",
    description: "Module Thói quen chưa được triển khai; hiện chưa có dữ liệu hay thao tác nghiệp vụ.",
  },
  "/goals": {
    title: "Mục tiêu",
    heading: "Mục tiêu",
    description: "Module Mục tiêu chưa được triển khai; hiện chưa có dữ liệu hay thao tác nghiệp vụ.",
  },
  "/notes": {
    title: "Ghi chú",
    heading: "Ghi chú",
    description: "Module Ghi chú chưa được triển khai; hiện chưa có dữ liệu hay thao tác nghiệp vụ.",
  },
  "/finance": {
    title: "Tài chính",
    heading: "Tài chính",
    description: "Module Tài chính chưa được triển khai; hiện chưa có dữ liệu hay thao tác nghiệp vụ.",
  },
  "/projects": {
    title: "Dự án",
    heading: "Dự án",
    description: "Module Dự án chưa được triển khai; hiện chưa có dữ liệu hay thao tác nghiệp vụ.",
  },
  "/settings": {
    title: "Cài đặt",
    heading: "Cài đặt",
    description: "Khu vực Cài đặt chưa được triển khai; tùy chọn giao diện hiện có vẫn hoạt động ở header.",
  },
});

/** Register page-shell handlers and update its title, content, and Sidebar state. */
export function registerNavigationRoutes(router, documentRef = globalThis.document) {
  const title = documentRef?.querySelector("[data-route-title]");
  let heading = documentRef?.querySelector("[data-route-heading]");
  let description = documentRef?.querySelector("[data-route-description]");
  const content = documentRef?.querySelector("[data-route-content]");
  const links = Array.from(documentRef?.querySelectorAll("[data-route-link]") ?? []);
  const defaultContentHtml = content?.innerHTML ?? "";
  let settingsListenerRegistered = false;

  function updateActiveLink(path) {
    for (const link of links) {
      const isActive = link.dataset.routeLink === path;
      link.classList.toggle("nav-item--current", isActive);

      if (isActive) {
        link.setAttribute("aria-current", "page");
      } else {
        link.removeAttribute("aria-current");
      }
    }
  }

  function renderRoute(path) {
    const view = ROUTE_CONTENT[path];
    if (!view) {
      return;
    }

    if (path !== "/settings" && content?.dataset.route === "/settings") {
      content.innerHTML = defaultContentHtml;
      heading = documentRef?.querySelector("[data-route-heading]");
      description = documentRef?.querySelector("[data-route-description]");
    }
    if (title) title.textContent = view.title;
    if (heading) heading.textContent = view.heading;
    if (description) description.textContent = view.description;
    if (content) content.dataset.route = path;
    if (path === "/settings" && content) {
      content.innerHTML = `<div class="data-management">
        <span class="eyebrow-chip">DỮ LIỆU CÁ NHÂN</span>
        <h2>Quản lý dữ liệu</h2>
        <p>Sao lưu toàn bộ dữ liệu Tasks, Habits, Goals, Notes, Finance và Projects thành một tệp JSON.</p>
        <p class="data-management__warning" role="note">Tệp sao lưu bao gồm cả Ghi chú và Tài chính. Hãy lưu trữ tệp ở nơi an toàn.</p>
        <button class="data-management__button" type="button" data-export-json>Xuất dữ liệu JSON</button>
        <p class="data-management__status" data-export-status role="status" aria-live="polite"></p>
      </div>`;
      if (!settingsListenerRegistered) {
        content.addEventListener("click", (event) => {
          const button = event.target?.closest?.("[data-export-json]");
          if (!button || button.disabled) return;
          button.disabled = true;
          const status = content.querySelector("[data-export-status]");
          status.textContent = "Đang tạo tệp sao lưu…";
          status.dataset.state = "pending";
          void (async () => {
            try {
              const backup = await createBackup();
              if (!backup.ok) {
                status.textContent = `Xuất thất bại (${backup.error.collection ?? backup.error.code}). Dữ liệu chưa được tải xuống.`;
                status.dataset.state = "error";
                return;
              }
              const result = downloadBackup(backup.json);
              status.textContent = result.ok
                ? "Trình duyệt đã khởi tạo tải xuống tệp sao lưu."
                : "Không thể khởi tạo tải xuống. Vui lòng thử lại.";
              status.dataset.state = result.ok ? "success" : "error";
            } catch {
              status.textContent = "Không thể tạo tệp sao lưu. Vui lòng thử lại.";
              status.dataset.state = "error";
            } finally {
              button.disabled = false;
            }
          })();
        });
        settingsListenerRegistered = true;
      }
    }
    updateActiveLink(path);
  }

  for (const path of ROUTES) {
    router.registerRoute(path, () => renderRoute(path));
  }

  function renderNotFound(path) {
    if (content?.dataset.route === "/settings") {
      content.innerHTML = defaultContentHtml;
      heading = documentRef?.querySelector("[data-route-heading]");
      description = documentRef?.querySelector("[data-route-description]");
    }
    if (title) title.textContent = "Không tìm thấy trang";
    if (heading) heading.textContent = "Khu vực này chưa tồn tại.";
    if (description) {
      description.textContent = `Không tìm thấy địa chỉ "${path}". Hãy chọn một khu vực từ thanh điều hướng.`;
    }
    if (content) content.dataset.route = "not-found";
    updateActiveLink(null);
  }

  return { renderNotFound };
}
