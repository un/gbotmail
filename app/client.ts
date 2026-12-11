export async function api<T>(path: string, body?: unknown): Promise<T> {
  const response = await fetch(
    "/api/" + path,
    body === undefined
      ? { cache: "no-store" }
      : {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        },
  );
  const result = await response.json().catch(() => null);
  if (!response.ok) {
    if (response.status === 401 && path.startsWith("bots")) location.reload();
    throw new Error(result?.message || result?.error || "Please try again in a moment.");
  }
  return result;
}

export type Bot = {
  id: string;
  name: string;
  username: string | null;
  bot_uuid: string | null;
  setup_id: string | null;
  connected: boolean;
  revoked: boolean;
  failed: boolean;
};

export function failure(error: unknown) {
  return error instanceof Error ? error.message : "Something went wrong. Please try again.";
}
