/**
 * @file src/jsonlFramer.js
 * @description Strict LF-only (\n) JSONL stream decoder for `pi --mode rpc`.
 *
 * Per official Pi Coding Agent RPC specification, clients MUST split records ONLY on LF (0x0A)
 * and strip an optional preceding CR (0x0D). Generic line readers like `node:readline` split on
 * Unicode U+2028 / U+2029, which are valid inside JSON strings and would corrupt RPC frames.
 */

export class StrictLfJsonlDecoder {
  constructor(onRecord, onParseError) {
    this.onRecord = onRecord;
    this.onParseError = onParseError;
    this.chunks = [];
    this.totalBytes = 0;
  }

  push(chunk) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
    let start = 0;
    for (let i = 0; i < buf.length; i++) {
      if (buf[i] === 0x0a) {
        const tail = buf.subarray(start, i);
        let lineBuf;
        if (this.chunks.length > 0) {
          this.chunks.push(tail);
          lineBuf = Buffer.concat(this.chunks, this.totalBytes + tail.length);
          this.chunks = [];
          this.totalBytes = 0;
        } else {
          lineBuf = tail;
        }
        // Strip optional trailing CR (0x0D)
        if (lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === 0x0d) {
          lineBuf = lineBuf.subarray(0, lineBuf.length - 1);
        }
        this._emitLine(lineBuf.toString('utf8'));
        start = i + 1;
      }
    }
    if (start < buf.length) {
      const rem = buf.subarray(start);
      this.chunks.push(rem);
      this.totalBytes += rem.length;
    }
  }

  flush() {
    if (this.totalBytes === 0) return;
    let lineBuf = Buffer.concat(this.chunks, this.totalBytes);
    this.chunks = [];
    this.totalBytes = 0;
    if (lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === 0x0d) {
      lineBuf = lineBuf.subarray(0, lineBuf.length - 1);
    }
    this._emitLine(lineBuf.toString('utf8'));
  }

  _emitLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const parsed = JSON.parse(trimmed);
      this.onRecord(parsed);
    } catch (err) {
      if (this.onParseError) {
        this.onParseError(err, trimmed);
      }
    }
  }
}

export function encodeJsonlFrame(obj) {
  return `${JSON.stringify(obj)}\n`;
}
