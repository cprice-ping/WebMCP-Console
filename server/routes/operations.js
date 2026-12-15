import { Router } from "express";
import { getBrokerSession } from "../session-store.js";
import { executeOperation } from "../lib/pingone-operations.js";

const router = Router();

router.use((req, res, next) => {
  const match = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || "");
  const session = match ? getBrokerSession(match[1].trim()) : null;
  if (!session) {
    return res.status(401).json({ error: "Invalid or expired broker session. Sign in again." });
  }
  req.brokerSession = session;
  return next();
});

router.post("/:operation", async (req, res) => {
  try {
    const data = await executeOperation(
      req.brokerSession,
      req.params.operation,
      req.body && typeof req.body === "object" ? req.body : {}
    );
    return res.json({ data });
  } catch (error) {
    console.warn(`[operations] ${req.params.operation} failed: ${error.message.slice(0, 300)}`);
    return res.status(error.statusCode || 500).json({ error: error.message });
  }
});

export default router;
