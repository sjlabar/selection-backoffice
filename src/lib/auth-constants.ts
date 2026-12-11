export const SESSION_COOKIE = "selection_session";
export const LOGIN_CSRF_COOKIE = "selection_login_csrf";
export const SESSION_TTL_HOURS = 12;
export const LOGIN_LOCK_AFTER = 5;
export const LOGIN_LOCK_MINUTES = 15;

export function cookieSecure(): boolean {
  return process.env.NODE_ENV === "production";
}
