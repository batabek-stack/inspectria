import React, { useMemo, useState } from "react";
import { completePasswordReset, requestPasswordResetLink } from "../services/authService";
import { styles } from "../styles/appStyles";
import PasswordInput from "../components/PasswordInput";

export default function ResetPasswordPage() {
  const resetToken = useMemo(() => {
    const query = window.location.hash.split("?")[1] || "";
    return new URLSearchParams(query).get("token") || "";
  }, []);

  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [saving, setSaving] = useState(false);

  const requestLink = async (event: React.FormEvent) => {
    event.preventDefault();
    if (saving) return;
    setError("");
    setMessage("");

    const cleanEmail = email.trim().toLowerCase();
    if (!cleanEmail || cleanEmail.length > 320 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      setError("Please enter a valid email address.");
      return;
    }

    try {
      setSaving(true);
      const result = await requestPasswordResetLink(cleanEmail);
      setEmail(cleanEmail);
      setMessage(result.message);
      window.alert(result.message);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Reset link could not be requested.");
    } finally {
      setSaving(false);
    }
  };

  const submitNewPassword = async (event: React.FormEvent) => {
    event.preventDefault();
    if (saving) return;
    setError("");
    setMessage("");

    if (!resetToken) {
      setError("Reset session is missing or expired.");
      return;
    }
    if (password.length < 6) {
      setError("Password must be at least 6 characters.");
      return;
    }
    if (password !== confirmPassword) {
      setError("Password confirmation does not match.");
      return;
    }

    try {
      setSaving(true);
      await completePasswordReset(resetToken, password);
      setPassword("");
      setConfirmPassword("");
      setMessage("Password reset successfully. Returning to login...");
      window.setTimeout(() => {
        window.location.hash = "login";
      }, 1200);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Password could not be reset.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="login-page" style={styles.page}>
      <div className="login-card" style={{ ...styles.card, maxWidth: 440 }}>
        <div className="login-brand">
          <img src="/inspectra-logo.png" alt="Inspectria" />
        </div>
        <h1 style={{ ...styles.title, textAlign: "center", marginBottom: 18 }}>
          Reset Password
        </h1>

        {error ? <div style={styles.error} role="alert">{error}</div> : null}
        {message ? (
          <div role="status" style={{ ...styles.section, marginTop: 0, marginBottom: 12, background: "#e6f7f5" }}>
            {message}
          </div>
        ) : null}

        {!resetToken ? (
          <form onSubmit={requestLink}>
            <div style={{ marginBottom: 12 }}>
              <label htmlFor="reset-email">Email</label>
              <input
                id="reset-email"
                style={styles.input}
                type="email"
                autoComplete="email"
                maxLength={320}
                value={email}
                required
                onChange={(e) => setEmail(e.target.value)}
              />
            </div>
            <button type="submit" style={styles.button} disabled={saving}>
              {saving ? "Sending..." : "Send Reset Code"}
            </button>
          </form>
        ) : (
          <form onSubmit={submitNewPassword}>
            <div style={{ marginBottom: 12 }}>
              <label htmlFor="reset-new-password">New Password</label>
              <PasswordInput
                id="reset-new-password"
                autoComplete="new-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </div>
            <div style={{ marginBottom: 12 }}>
              <label htmlFor="reset-confirm-password">Confirm Password</label>
              <PasswordInput
                id="reset-confirm-password"
                autoComplete="new-password"
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
              />
            </div>
            <button type="submit" style={styles.button} disabled={saving}>
              {saving ? "Saving..." : "Set New Password"}
            </button>
          </form>
        )}

        <div style={{ marginTop: 16 }}>
          <button
            type="button"
            style={styles.secondaryButton}
            onClick={() => { window.location.hash = "login"; }}
          >
            Back To Login
          </button>
        </div>
      </div>
    </div>
  );
}
