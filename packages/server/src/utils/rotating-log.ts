/**
 * サイズベースのログローテーション
 */

import { createWriteStream, statSync, renameSync, unlinkSync, existsSync, type WriteStream } from 'fs';
import { Writable } from 'stream';

export interface RotatingLogOptions {
  /** ローテーション閾値（バイト） */
  maxSize: number;
  /** 保持する世代数 */
  maxFiles: number;
  /** 現行ファイルと各世代の先頭に書く内容 */
  header?: string;
}

const DEFAULT_OPTIONS: RotatingLogOptions = {
  maxSize: 1 * 1024 * 1024, // 1MB
  maxFiles: 3,
};

export class RotatingWriteStream extends Writable {
  private filePath: string;
  private options: RotatingLogOptions;
  private stream: WriteStream;
  private currentSize: number;
  private readonly header: string;

  constructor(filePath: string, options?: Partial<RotatingLogOptions>) {
    super();
    this.filePath = filePath;
    this.options = { ...DEFAULT_OPTIONS, ...options };
    this.header = this.options.header ?? '';
    this.options.maxSize = Math.max(this.options.maxSize, Buffer.byteLength(this.header) + 1);
    this.currentSize = this.getFileSize();
    this.stream = createWriteStream(filePath, { flags: 'a' });
    if (this.currentSize === 0) this.writeHeader();
  }

  _write(chunk: Buffer | string, encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    const data = typeof chunk === 'string' ? Buffer.from(chunk, encoding) : chunk;
    this.writeData(data, 0, callback);
  }

  private writeData(
    data: Buffer,
    offset: number,
    callback: (error?: Error | null) => void,
  ): void {
    if (offset >= data.length) {
      callback();
      return;
    }

    if (this.currentSize >= this.options.maxSize) {
      this.rotate((error) => {
        if (error) callback(error);
        else this.writeData(data, offset, callback);
      });
      return;
    }

    const length = Math.min(this.options.maxSize - this.currentSize, data.length - offset);
    const nextOffset = offset + length;
    this.currentSize += length;
    this.stream.write(data.subarray(offset, nextOffset), (err) => {
      if (err) {
        callback(err);
        return;
      }

      if (this.currentSize >= this.options.maxSize || nextOffset < data.length) {
        this.rotate((error) => {
          if (error) callback(error);
          else this.writeData(data, nextOffset, callback);
        });
      } else {
        callback();
      }
    });
  }

  _final(callback: (error?: Error | null) => void): void {
    this.stream.end(callback);
  }

  private getFileSize(): number {
    try {
      return statSync(this.filePath).size;
    } catch {
      return 0;
    }
  }

  private rotate(callback: (error?: Error | null) => void): void {
    const previousStream = this.stream;
    let completed = false;
    const finish = (error?: Error | null) => {
      if (completed) return;
      completed = true;
      callback(error);
    };

    previousStream.once('error', finish);
    previousStream.once('close', () => {
      if (completed) return;
      try {
        // 最古の世代を削除
        const oldest = `${this.filePath}.${this.options.maxFiles}`;
        if (existsSync(oldest)) {
          try { unlinkSync(oldest); } catch { /* ignore */ }
        }

        // 世代をシフト: .{n} → .{n+1}
        for (let i = this.options.maxFiles - 1; i >= 1; i--) {
          const src = `${this.filePath}.${i}`;
          const dst = `${this.filePath}.${i + 1}`;
          if (existsSync(src)) {
            try { renameSync(src, dst); } catch { /* ignore */ }
          }
        }

        // current → .1
        if (existsSync(this.filePath)) {
          try { renameSync(this.filePath, `${this.filePath}.1`); } catch { /* ignore */ }
        }

        // 新しいストリームを開き、世代ごとのヘッダーを記録する
        this.stream = createWriteStream(this.filePath, { flags: 'w' });
        this.currentSize = 0;
        this.writeHeader((error) => finish(error));
        if (!this.header) finish();
      } catch (error) {
        finish(error as Error);
      }
    });
    previousStream.end();
  }

  private writeHeader(callback?: (error?: Error | null) => void): void {
    if (!this.header) {
      callback?.();
      return;
    }
    const headerBuffer = Buffer.from(this.header);
    this.currentSize += headerBuffer.length;
    this.stream.write(headerBuffer, error => callback?.(error));
  }
}
