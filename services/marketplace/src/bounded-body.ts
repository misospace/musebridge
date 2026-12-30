export async function readBoundedBody(response: Response, maxBytes: number, tooLarge: () => Error): Promise<string> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw tooLarge();
  }
  if (response.body === null) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (value !== undefined) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw tooLarge();
        }
        chunks.push(value);
      }
      if (done) break;
    }
  } finally {
    reader.releaseLock();
  }
  let body = '';
  for (const chunk of chunks) body += decoder.decode(chunk, { stream: true });
  return body + decoder.decode();
}

export async function readBoundedJson(response: Response, maxBytes: number, tooLarge: () => Error): Promise<unknown> {
  return JSON.parse(await readBoundedBody(response, maxBytes, tooLarge));
}
