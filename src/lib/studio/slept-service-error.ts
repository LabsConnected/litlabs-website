/**
 * Railway's edge answers for a slept service with a 404 whose body is
 * not from the terminal application at all:
 *
 *   {"status":"error","code":404,"message":"Application not found",
 *    "request_id":"..."}
 *
 * That is a service-availability state, not a missing workspace, file,
 * or preview entry. Keeping the classification in one client-safe
 * module lets the API routes, terminal client, Code pane, and Preview
 * pane agree on the plain-language state and never render the raw edge
 * payload to the user.
 */

export const PREVIEW_SERVICE_SLEEPING_CODE = "PREVIEW_SERVICE_SLEEPING" as const;

export const PREVIEW_SERVICE_SLEEPING_MESSAGE =
  "Preview service is asleep right now. Your files are safe. Tap Retry to check again.";

export const TERMINAL_SERVICE_SLEEPING_CODE = "TERMINAL_SERVICE_SLEEPING" as const;

export const TERMINAL_SERVICE_SLEEPING_MESSAGE =
  "Live status service is asleep right now. Chat and your files are safe. Tap Retry to check again.";

export const FILE_SERVICE_SLEEPING_MESSAGE =
  "File service is asleep right now. Your project files are safe. Tap Retry to check again.";

function parsedRecord(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  const candidates = [trimmed];
  const jsonStart = trimmed.indexOf("{");
  if (jsonStart > 0) candidates.push(trimmed.slice(jsonStart));

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Try the next candidate / fall through to substring checks.
    }
  }
  return null;
}

/** True only for Railway's slept-application edge payload. */
export function isSleptServiceText(text: string | null | undefined): boolean {
  if (!text) return false;
  const parsed = parsedRecord(text);
  if (parsed) {
    const message = typeof parsed.message === "string" ? parsed.message : "";
    const code = parsed.code;
    const status = typeof parsed.status === "string" ? parsed.status : "";
    if (
      message.toLowerCase() === "application not found" &&
      (code === 404 || code === "404" || status.toLowerCase() === "error")
    ) {
      return true;
    }
  }

  const lower = text.toLowerCase();
  return (
    lower.includes('"message":"application not found"') ||
    lower.includes('"message": "application not found"') ||
    (lower.includes("application not found") && lower.includes("request_id"))
  );
}

export function isSleptServiceResponse(status: number, text: string | null | undefined): boolean {
  return status === 404 && isSleptServiceText(text);
}

export function isSleptServiceError(error: unknown): boolean {
  if (!error) return false;
  const code = (error as { code?: unknown }).code;
  if (code === PREVIEW_SERVICE_SLEEPING_CODE || code === TERMINAL_SERVICE_SLEEPING_CODE) return true;
  const message = error instanceof Error ? error.message : String(error);
  return message.includes(PREVIEW_SERVICE_SLEEPING_CODE) || message.includes(TERMINAL_SERVICE_SLEEPING_CODE) || isSleptServiceText(message);
}

export function sleptServiceError(
  message = PREVIEW_SERVICE_SLEEPING_MESSAGE,
  code: string = PREVIEW_SERVICE_SLEEPING_CODE,
): Error {
  const error = new Error(message);
  (error as { code?: string }).code = code;
  return error;
}
