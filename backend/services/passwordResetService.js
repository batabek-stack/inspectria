const crypto = require("crypto");

const LINK_TTL_MINUTES = 30;
const REQUEST_MESSAGE =
  "If an account is registered with this email address, you will receive a password reset link shortly. Please check your inbox and Junk Mail/Spam folder.";

function resetLink(token, publicAppUrl) {
  const url = new URL(publicAppUrl);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (
    url.username || url.password ||
    !(url.protocol === "https:" || (url.protocol === "http:" && local))
  ) {
    throw new Error("Invalid password reset application URL");
  }
  url.search = "";
  url.hash = `reset-password?token=${encodeURIComponent(token)}`;
  return url.toString();
}

function hashToken(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function createPasswordResetLinkHandler({
  db,
  sendPasswordResetLink,
  logEmailEvent,
  now = Date.now,
  randomBytes = crypto.randomBytes,
  schedule = setImmediate,
  publicAppUrl = () => process.env.PUBLIC_APP_URL || "https://www.inspectria.com",
  reportFailure = () => console.error("Password reset link delivery failed."),
}) {
  const attempts = new Map();
  const windowMs = 15 * 60 * 1000;
  let pending = 0;

  async function log(users, status) {
    await Promise.all(users.map((user) =>
      Promise.resolve().then(() => logEmailEvent({
        organizationId: user.organizationId,
        recipientEmail: user.email,
        recipientName: user.username,
        subject: "Inspectria password reset link",
        status,
        emailType: "password_reset",
        ...(status === "failed" ? { errorMessage: "Password reset link delivery failed." } : {}),
      })).catch(() => {})
    ));
  }

  async function deliver(email) {
    const users = await db.many(
      `SELECT u.id, u.organization_id AS "organizationId", o.name AS "organizationName",
              u.email, u.username, u.role
       FROM users u
       LEFT JOIN organizations o ON o.id = u.organization_id
       WHERE LOWER(TRIM(u.email)) = $1
         AND u.active = TRUE AND u.approval_status = 'approved'
         AND COALESCE(o.active, TRUE) = TRUE
       ORDER BY u.id`,
      [email]
    );
    if (users.length === 0) return;

    const accounts = users.map((user) => {
      const token = randomBytes(32).toString("hex");
      return {
        user,
        tokenHash: hashToken(token),
        resetUrl: resetLink(token, publicAppUrl()),
      };
    });
    const expiresAt = new Date(now() + LINK_TTL_MINUTES * 60 * 1000).toISOString();
    const ids = await db.transaction(async (client) => {
      const created = [];
      for (const account of accounts) {
        // Serialize reset requests for the same account without changing the user.
        await client.query("SELECT id FROM users WHERE id = $1 FOR NO KEY UPDATE", [account.user.id]);
        await client.query(
          "UPDATE password_reset_tokens SET used_at = NOW() WHERE user_id = $1 AND used_at IS NULL",
          [account.user.id]
        );
        const result = await client.query(
          `INSERT INTO password_reset_tokens (user_id, token_hash, expires_at)
           VALUES ($1, $2, $3) RETURNING id`,
          [account.user.id, account.tokenHash, expiresAt]
        );
        created.push(result.rows[0].id);
      }
      return created;
    });

    try {
      await sendPasswordResetLink({
        to: email,
        expiresInMinutes: LINK_TTL_MINUTES,
        accounts: accounts.map(({ user, resetUrl }) => ({
          organizationName: user.organizationName ||
            (user.role === "platform_admin" ? "Not required (platform administrator)" : "Inspectria"),
          username: user.username,
          resetUrl,
        })),
      });
      await log(users, "sent");
    } catch (_) {
      try {
        await db.query(
          "UPDATE password_reset_tokens SET used_at = NOW() WHERE id = ANY($1::int[]) AND used_at IS NULL",
          [ids]
        );
      } finally {
        await log(users, "failed");
      }
      throw new Error("Password reset link delivery failed");
    }
  }

  return function requestPasswordResetLink(req, res) {
    const value = req.body?.email;
    const email = typeof value === "string" ? value.trim().toLowerCase() : "";
    if (!email || email.length > 320 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ message: "A valid email address is required" });
    }

    const time = now();
    if (attempts.size >= 10000) {
      for (const [key, entry] of attempts) {
        if (entry.expiresAt <= time) attempts.delete(key);
      }
    }
    const previous = attempts.get(email);
    const entry = previous && previous.expiresAt > time
      ? previous : { count: 0, expiresAt: time + windowMs };
    // Keep the public response identical for unknown, limited, and known accounts.
    if (entry.count < 5 && pending < 64 && (attempts.has(email) || attempts.size < 10000)) {
      entry.count += 1;
      attempts.set(email, entry);
      pending += 1;
      try {
        schedule(async () => {
          try { await deliver(email); } catch (_) { reportFailure(); }
          finally { pending -= 1; }
        });
      } catch (_) {
        pending -= 1;
        reportFailure();
      }
    }
    // Database lookup and SMTP run after this response, not in the response-time path.
    return res.json({ success: true, message: REQUEST_MESSAGE });
  };
}

function createCompletePasswordResetHandler({ db, hashPassword }) {
  return async function completePasswordReset(req, res, next) {
    const { token, password } = req.body || {};
    if (typeof token !== "string" || !token || typeof password !== "string" || !password) {
      return res.status(400).json({ message: "Reset token and new password are required" });
    }
    if (password.length < 6) {
      return res.status(400).json({ message: "Password must be at least 6 characters" });
    }
    try {
      const changed = await db.transaction(async (client) => {
        // Lock the user before reset rows, matching the request/resend lock order.
        const account = await client.query(
          `SELECT u.id
           FROM users u
           JOIN password_reset_tokens pr ON pr.user_id = u.id
           LEFT JOIN organizations o ON o.id = u.organization_id
           WHERE pr.token_hash = $1 AND pr.used_at IS NULL AND pr.expires_at > NOW()
             AND u.active = TRUE AND u.approval_status = 'approved'
             AND COALESCE(o.active, TRUE) = TRUE
           FOR NO KEY UPDATE OF u`,
          [hashToken(token)]
        );
        if (!account.rows[0]) return false;
        const result = await client.query(
          `SELECT pr.id, pr.user_id
           FROM password_reset_tokens pr
           WHERE pr.token_hash = $1 AND pr.used_at IS NULL AND pr.expires_at > NOW()
             AND pr.user_id = $2
           FOR UPDATE OF pr`,
          [hashToken(token), account.rows[0].id]
        );
        const reset = result.rows[0];
        if (!reset) return false;
        await client.query("UPDATE users SET password_hash = $1 WHERE id = $2", [
          await hashPassword(password), reset.user_id,
        ]);
        await client.query(
          "UPDATE password_reset_tokens SET used_at = NOW() WHERE user_id = $1 AND used_at IS NULL",
          [reset.user_id]
        );
        await client.query("DELETE FROM sessions WHERE user_id = $1", [reset.user_id]);
        return true;
      });
      if (!changed) return res.status(400).json({ message: "Reset link is invalid or expired" });
      return res.json({ success: true, message: "Password reset successfully" });
    } catch (_) { return next(new Error("Password could not be reset")); }
  };
}

module.exports = {
  LINK_TTL_MINUTES, REQUEST_MESSAGE, resetLink,
  createPasswordResetLinkHandler, createCompletePasswordResetHandler,
};
