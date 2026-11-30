/**
 * @file src/jsonlFramer.js
 * @description Strict LF-only (\n) JSONL stream decoder for `pi --mode rpc`.
 *
 * Per official Pi Coding Agent RPC specification, clients MUST split records ONLY on LF (0x0A)
 * and strip an optional preceding CR (0x0D). Generic line readers like `node:readline` split on
 * Unicode U+2028 / U+2029, which are valid inside JSON strings and would corrupt RPC frames.
 */

export const DEFAULT_MAX_LINE_BYTES = 4 * 1024 * 1024; // 4 MB

export class StrictLfJsonlDecoder {
  constructor(onRecord, onParseError, opts = {}) {
    this.onRecord = onRecord;
    this.onParseError = onParseError;
    this.maxLineBytes =
      Number.isFinite(Number(opts.maxLineBytes)) && Number(opts.maxLineBytes) > 0
        ? Math.floor(Number(opts.maxLineBytes))
        : DEFAULT_MAX_LINE_BYTES;
    this.chunks = [];
    this.totalBytes = 0;
    this.droppingLine = false;
  }

  push(chunk) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
    let start = 0;
    for (let i = 0; i < buf.length; i++) {
      if (buf[i] === 0x0a) {
        if (this.droppingLine) {
          this.droppingLine = false;
          this.chunks = [];
          this.totalBytes = 0;
          start = i + 1;
          continue;
        }
        const tail = buf.subarray(start, i);
        const lineLen = this.totalBytes + tail.length;
        if (lineLen > this.maxLineBytes) {
          this.chunks = [];
          this.totalBytes = 0;
          if (this.onParseError) {
            this.onParseError(
              new Error(`JSONL line exceeded maxLineBytes limit (${this.maxLineBytes} bytes)`),
              ''
            );
          }
          start = i + 1;
          continue;
        }
        let lineBuf;
        if (this.chunks.length > 0) {
          this.chunks.push(tail);
          lineBuf = Buffer.concat(this.chunks, lineLen);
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
    if (start < buf.length && !this.droppingLine) {
      const rem = buf.subarray(start);
      if (this.totalBytes + rem.length > this.maxLineBytes) {
        this.chunks = [];
        this.totalBytes = 0;
        this.droppingLine = true;
        if (this.onParseError) {
          this.onParseError(
            new Error(`JSONL line exceeded maxLineBytes limit (${this.maxLineBytes} bytes)`),
            ''
          );
        }
      } else {
        this.chunks.push(rem);
        this.totalBytes += rem.length;
      }
    }
  }

  flush() {
    if (this.droppingLine) {
      this.droppingLine = false;
      this.chunks = [];
      this.totalBytes = 0;
      return;
    }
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
