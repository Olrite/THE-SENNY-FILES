import { initTheme } from "./common.js";

initTheme();

const form = document.getElementById("admin-login");
const error = document.getElementById("admin-login-error");

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  error.hidden = true;
  const password = document.getElementById("admin-password").value;
  const res = await fetch("/api/admin/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password }),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    error.textContent = body.error || "Could not sign in.";
    error.hidden = false;
    return;
  }
  location.replace("/admin");
});
