import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { required } from "./config";

export const hash = (token: string) => createHash("sha256").update(token).digest("hex");
export const newToken = () => "gbm_" + randomBytes(32).toString("base64url");

export const hookSchema = z.object({
  webhook_url: z.url().max(2048),
  webhook_key: z
    .string()
    .trim()
    .min(1)
    .max(2048)
    .regex(/^[!-~]+$/),
});
type Hook = z.infer<typeof hookSchema>;

function encryptionKey() {
  return Buffer.from(
    z
      .string()
      .regex(/^[a-f0-9]{64}$/i)
      .parse(required("WEBHOOK_ENCRYPTION_KEY")),
    "hex",
  );
}

function validateHost(hook: Hook) {
  const prefix = "https://api2.cursor.sh/automations/webhook/";
  if (
    !hook.webhook_url.startsWith(prefix) ||
    !z.uuid().safeParse(hook.webhook_url.slice(prefix.length)).success
  ) {
    throw new HTTPException(400, { message: "Use the HTTPS webhook URL from a supported Grok routine." });
  }
}

export function seal(id: string, hook: Hook) {
  const data = hookSchema.parse(hook);
  validateHost(data);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(), iv);
  cipher.setAAD(Buffer.from(id));
  const body = Buffer.concat([cipher.update(JSON.stringify(data)), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64");
}

export function unseal(id: string, ciphertext: string) {
  const bytes = Buffer.from(ciphertext, "base64");
  const cipher = createDecipheriv("aes-256-gcm", encryptionKey(), bytes.subarray(0, 12));
  cipher.setAAD(Buffer.from(id));
  cipher.setAuthTag(bytes.subarray(12, 28));
  const data = Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]);
  const hook = hookSchema.parse(JSON.parse(data.toString()));
  validateHost(hook);
  return hook;
}
