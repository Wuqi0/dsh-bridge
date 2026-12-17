/**
 * Zero-dependency MCP stdio framing supporting both:
 * - Newline-delimited JSON-RPC 2.0 (standard MCP stdio transport)
 * - Content-Length framed JSON-RPC 2.0 (LSP / legacy compatibility)
 */

export function createMessageReader(stream, onMessage, onError = () => {}) {
  let buffer = Buffer.alloc(0);
  let closed = false;

  function processBuffer() {
    while (!closed && buffer.length > 0) {
      let start = 0;
      while (start < buffer.length && (buffer[start] === 0x0d || buffer[start] === 0x0a)) {
        start++;
      }
      if (start > 0) {
        buffer = buffer.subarray(start);
        if (buffer.length === 0) break;
      }

      const headPreview = buffer.subarray(0, Math.min(buffer.length, 64)).toString("ascii");
      if (/^content-length\s*:/i.test(headPreview) || /^content-type\s*:/i.test(headPreview)) {
        const sepIdx = buffer.indexOf("\r\n\r\n");
        const lfSepIdx = sepIdx === -1 ? buffer.indexOf("\n\n") : -1;
        const headerEnd = sepIdx !== -1 ? sepIdx : lfSepIdx;
        const sepLen = sepIdx !== -1 ? 4 : 2;
        if (headerEnd === -1) break;

        const headerText = buffer.subarray(0, headerEnd).toString("ascii");
        const match = headerText.match(/content-length\s*:\s*(\d+)/i);
        if (!match) {
          onError(new Error(`Malformed MCP header without Content-Length: ${headerText}`));
          buffer = buffer.subarray(headerEnd + sepLen);
          continue;
        }
        const contentLength = Number.parseInt(match[1], 10);
        const bodyStart = headerEnd + sepLen;
        if (buffer.length < bodyStart + contentLength) break;

        const bodyBytes = buffer.subarray(bodyStart, bodyStart + contentLength);
        buffer = buffer.subarray(bodyStart + contentLength);
        try {
          const parsed = JSON.parse(bodyBytes.toString("utf8"));
          onMessage(parsed, "content-length");
        } catch (err) {
          onError(err);
        }
        continue;
      }

      const nlIdx = buffer.indexOf(0x0a);
      if (nlIdx === -1) break;
      const lineBuf = buffer.subarray(0, nlIdx);
      buffer = buffer.subarray(nlIdx + 1);
      const line = lineBuf.toString("utf8").trim();
      if (!line) continue;
      try {
        const parsed = JSON.parse(line);
        onMessage(parsed, "ndjson");
      } catch (err) {
        onError(err);
      }
    }
  }

  function onData(chunk) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
    buffer = buffer.length === 0 ? buf : Buffer.concat([buffer, buf]);
    processBuffer();
  }

  stream.on("data", onData);

  return {
    close() {
      closed = true;
      stream.off("data", onData);
    }
  };
}

export function writeMessage(stream, obj, framingMode = "ndjson") {
  const json = JSON.stringify(obj);
  if (framingMode === "content-length") {
    const body = Buffer.from(json, "utf8");
    const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii");
    stream.write(Buffer.concat([header, body]));
    return;
  }
  stream.write(`${json}\n`, "utf8");
}
