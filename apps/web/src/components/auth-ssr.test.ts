import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import AuthForm from "./AuthForm";
import { ForgotPassword, ResetPassword } from "./ResetPassword";
import AcceptInvite from "./AcceptInvite";

// The auth pages render on the server now: the components must produce real HTML without any browser API,
// in the language the server resolved. These tests run in plain node — no document, no location, no matchMedia.
describe("auth pages render server-side", () => {
  it("login renders its shell content in English", () => {
    const html = renderToStaticMarkup(createElement(AuthForm, { mode: "login" }));
    expect(html).toContain("Welcome back.");
    expect(html).toContain("Sign in");
    expect(html).toContain("OpenUptime");
  });
  it("signup renders its shell content in English", () => {
    const html = renderToStaticMarkup(createElement(AuthForm, { mode: "signup" }));
    expect(html).toContain("Start watching.");
    expect(html).toContain("Create account");
  });
  it("login renders in Chinese when the server locale is zh-CN", () => {
    const html = renderToStaticMarkup(createElement(AuthForm, { mode: "login", lang: "zh-CN" }));
    expect(html).toContain("欢迎回来。");
    expect(html).not.toContain("Welcome back.");
  });
  it("signup renders in Chinese when the server locale is zh-CN", () => {
    const html = renderToStaticMarkup(createElement(AuthForm, { mode: "signup", lang: "zh-CN" }));
    expect(html).toContain("开始监控。");
  });
  it("forgot-password renders server-side", () => {
    const html = renderToStaticMarkup(createElement(ForgotPassword, {}));
    expect(html).toContain("Reset your password");
    expect(html).toContain("Send reset link");
  });
  it("forgot-password renders in Chinese", () => {
    const html = renderToStaticMarkup(createElement(ForgotPassword, { lang: "zh-CN" }));
    expect(html).toContain("重置密码");
  });
  it("reset-password renders its form server-side without the page URL", () => {
    const html = renderToStaticMarkup(createElement(ResetPassword, {}));
    expect(html).toContain("Choose a new password");
    // no token is known on the server: the invalid-link error must not show in the first render
    expect(html).not.toContain("invalid or has expired");
  });
  it("accept-invite renders its loading shell server-side", () => {
    const html = renderToStaticMarkup(createElement(AcceptInvite, { id: "inv-1" }));
    expect(html).toContain("Team invitation");
  });
  it("server-rendered markup contains no client-side search-dependent links", () => {
    const html = renderToStaticMarkup(createElement(AuthForm, { mode: "login" }));
    expect(html).toContain('href="/signup"');
  });
});
