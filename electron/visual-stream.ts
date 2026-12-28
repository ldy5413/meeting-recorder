// OpenAI-compatible servers send JSON events separated by a blank line.
async function* events(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      pending += decoder.decode(value, { stream: !done });
      const blocks = pending.split(/\r?\n\r?\n/);
      pending = done ? "" : blocks.pop()!;
      for (const block of blocks) {
        const data = block
          .split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart())
          .join("\n");
        if (data) yield data;
      }
      if (done) return;
    }
  } finally {
    // Returning early must also disconnect an upstream that is still generating.
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

// Check fixed intervals, including when a proxy coalesces many tokens. Require
// more identical blocks than there can be pictures sharing the same table.
function repeatsAt(text: string, end: number) {
  const anchor = text.slice(end - 24, end);
  const limit = Math.min(4096, Math.floor(end / 6));
  const window = text.slice(end - 24 - limit, end - 1);
  for (
    let i = window.lastIndexOf(anchor);
    i >= 0;
    i = window.lastIndexOf(anchor, i - 1)
  ) {
    const period = limit - i;
    const copies = period <= 32 ? 128 : Math.max(6, Math.ceil(512 / period));
    if (
      period * copies <= end &&
      text.endsWith(text.slice(end - period, end).repeat(copies), end)
    )
      return true;
    if (!i) break;
  }
  return false;
}

export async function readVisualStream(
  body: ReadableStream<Uint8Array>,
  images: number,
  onContent?: (content: string) => void,
) {
  const message = { content: "", reasoning: "", reasoning_content: "" };
  let usage, finish_reason;
  let frameCount = 0,
    scanned = 0;
  for await (const data of events(body)) {
    if (data.trim() === "[DONE]") break;
    const event = JSON.parse(data);
    if (event.error)
      throw new Error(
        onContent ? "问答流返回服务错误" : "画面识别流返回服务错误",
      );
    if (event.usage) usage = event.usage;
    const choice = event.choices?.[0];
    if (!choice) continue;
    if (choice.finish_reason) finish_reason = choice.finish_reason;
    for (const key of ["content", "reasoning", "reasoning_content"] as const) {
      const part = choice.delta?.[key];
      if (typeof part !== "string" || !part) continue;
      const start = message[key].length;
      const text = (message[key] += part);
      if (key === "content") onContent?.(text);
      for (
        let end = start - (start % 128) + 128;
        end <= text.length;
        end += 128
      ) {
        if (repeatsAt(text, end)) {
          finish_reason = "repetition";
          break;
        }
      }
      if (finish_reason === "repetition") break;
    }
    if (finish_reason === "repetition") break;
    // A new frame beyond the requested count cannot pass batch validation.
    if (images > 1 && message.content.length - scanned >= 128) {
      const keys = /"frameId"\s*:/g;
      keys.lastIndex = scanned;
      while (keys.exec(message.content)) {
        frameCount++;
        scanned = keys.lastIndex;
      }
      scanned = Math.max(scanned, message.content.length - 32);
      if (frameCount > images) {
        finish_reason = "frame_overflow";
        break;
      }
    }
  }
  return {
    choices: [{ message, finish_reason: finish_reason ?? "incomplete" }],
    usage,
  };
}
