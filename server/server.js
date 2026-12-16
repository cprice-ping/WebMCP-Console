// ============================================================
// WebMCP Console API — CIBA auth broker
//
// The Console SPA's ciba_login tool needs a confidential CIBA
// client (client_secret_basic) — the secret can never live in the
// browser. This broker performs the backchannel authorization
// against PingOne and holds auth_req_id server-side; the tab only
// ever sees a random request_id.
//
//   agent → ciba_login { email }
//         → POST /api/auth/start   → broker → POST {as}/cibaAuthorization
//                                    → { auth_req_id, expires_in, interval }
//   PingOne runs the CIBA DaVinci flow → push/email to the person
//   agent → auth_status { request_id }
//         → GET /api/auth/status   → broker polls {as}/token with
//                                    grant_type=urn:openid:params:grant-type:ciba
//                                    → pending | approved | denied | expired
//   approved → one-time POST /api/auth/token → opaque broker session only
//   tools → POST /api/operations/:operation (fixed, validated vocabulary)
//         → broker calls PingOne with the server-side access token
// ============================================================

import express from "express";
import cors from "cors";
import authRouter from "./routes/auth.js";
import operationsRouter from "./routes/operations.js";
import oidcRouter from "./routes/oidc.js";

const app = express();
const PORT = process.env.PORT || 3000;

if (process.env.TRUST_PROXY) {
  const value = process.env.TRUST_PROXY;
  app.set("trust proxy", /^\d+$/.test(value) ? Number(value) : value === "true" ? true : value);
}

const allowedOrigins = (process.env.ALLOWED_ORIGIN || "http://localhost:5173,http://localhost:4173")
  .split(",")
  .map((s) => s.trim());

app.use(
  cors({
    origin: (origin, cb) => {
      // Allow requests with no origin (curl, health checks)
      if (!origin || allowedOrigins.includes(origin)) return cb(null, true);
      cb(new Error(`CORS: origin ${origin} not allowed`));
    },
    methods: ["GET", "POST", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"]
  })
);

app.use(express.json());
app.use("/api/auth", authRouter);
app.use("/api/auth/oidc", oidcRouter);
app.use("/api/operations", operationsRouter);

app.get("/health", (_req, res) => res.json({ ok: true }));

app.listen(PORT, () => {
  console.log(`WebMCP Console API listening on :${PORT}`);
  console.log(`  ALLOWED_ORIGIN: ${allowedOrigins.join(", ")}`);
  console.log(`  PingOne env:    ${process.env.PINGONE_ENVIRONMENT_ID ?? "(not set)"}`);
  console.log(`  CIBA client:    ${process.env.HEADLESS_CLIENT_ID ?? "(not set)"}`);
});
