// Talking to the Scribe server. POSTs are always JSON: the server refuses
// anything else, which keeps other websites from driving it.

export async function api<T = unknown>(
  path: string,
  body?: unknown,
): Promise<T> {
  const options: RequestInit =
    body === undefined
      ? {}
      : {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        };
  return answer<T>(await fetch(path, options));
}

/** Send a file's bytes as they are; the server takes nothing else on this
 * route, which keeps other websites from adding files. */
export async function sendFile<T = unknown>(
  path: string,
  file: File,
): Promise<T> {
  return answer<T>(
    await fetch(path, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-Filename': encodeURIComponent(file.name),
      },
      body: file,
    }),
  );
}

async function answer<T>(response: Response): Promise<T> {
  const data: unknown = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = (data as { error?: string }).error;
    throw new Error(
      message || `Scribe answered with an error (${response.status}).`,
    );
  }
  return data as T;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
