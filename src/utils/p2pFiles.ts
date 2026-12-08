// Zero-storage Direct Peer-to-Peer File Streaming Engine (WebRTC DataChannel).
// File bytes stream directly between paired devices in 64 KB binary chunks with backpressure,
// protected by WebRTC DTLS plus optional AES-256-GCM end-to-end encryption.
// Servers ONLY forward tiny signaling metadata (never store or touch file contents).

import { FileTransferProgress } from '../types';
import {
  decryptBinaryChunk,
  encryptBinaryChunk,
  isWebCryptoAvailable,
  prepareBinaryAesKey,
} from './crypto';

const CHUNK_SIZE = 64 * 1024; // 64 KB safe SCTP binary frame across desktop & Android WebView
const MAX_BUFFERED_AMOUNT = 2 * 1024 * 1024; // 2 MB pause threshold
const LOW_BUFFERED_THRESHOLD = 512 * 1024; // 512 KB resume threshold
const HANDSHAKE_TIMEOUT_MS = 18_000;
const DISK_STREAM_THRESHOLD = 150 * 1024 * 1024; // Stream directly to disk above 150 MB when supported

const RTC_CONFIG: RTCConfiguration = {
  // Public STUN servers enable direct NAT traversal over the internet;
  // on offline local Wi-Fi, WebRTC still gathers & connects via local host IP candidates automatically.
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
  ],
};

export type RtcSignalPayload =
  | { kind: 'offer'; sdp: RTCSessionDescriptionInit }
  | { kind: 'answer'; sdp: RTCSessionDescriptionInit }
  | { kind: 'ice'; candidate: RTCIceCandidateInit }
  | { kind: 'cancel' }
  | { kind: 'unavailable'; reason?: string };

interface ActiveSession {
  transferId: string;
  fileId: string;
  peerDeviceId: string;
  direction: 'send' | 'receive';
  pc: RTCPeerConnection;
  dc: RTCDataChannel | null;
  pendingIce: RTCIceCandidateInit[];
  remoteDescSet: boolean;
  canceled: boolean;
  finished: boolean;
  timeoutId: ReturnType<typeof setTimeout> | null;
  writableStream?: any;
  androidSaveToken?: string;
}

interface AndroidFileBridge {
  beginSave: (fileName: string) => string;
  writeChunk: (token: string, base64Chunk: string) => boolean;
  finishSave: (token: string) => boolean;
  abortSave: (token: string) => void;
}

function getAndroidFileBridge(): AndroidFileBridge | null {
  if (typeof window === 'undefined') return null;
  const bridge = (window as any).NoteJotterFiles;
  if (
    bridge &&
    typeof bridge.beginSave === 'function' &&
    typeof bridge.writeChunk === 'function' &&
    typeof bridge.finishSave === 'function' &&
    typeof bridge.abortSave === 'function'
  ) {
    return bridge as AndroidFileBridge;
  }
  return null;
}

function bytesToBase64(bytes: Uint8Array): string {
  const SLICE = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += SLICE) {
    const sub = bytes.subarray(i, Math.min(i + SLICE, bytes.length));
    binary += String.fromCharCode.apply(null, Array.from(sub));
  }
  return btoa(binary);
}

export interface P2pFileManagerCallbacks {
  sendSignal: (targetDeviceId: string, transferId: string, signal: RtcSignalPayload) => void;
  sendRequest: (targetDeviceId: string, fileId: string, transferId: string) => void;
  getE2eeSecret: () => { enabled: boolean; key: string };
  onProgress: (progress: FileTransferProgress) => void;
  onNotify?: (message: string, tone: 'success' | 'info') => void;
}

export function isWebRtcSupported(): boolean {
  return typeof window !== 'undefined' && typeof window.RTCPeerConnection !== 'undefined';
}

export function sanitizeFilename(raw: string): string {
  const base = String(raw || '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[\\/]+/g, '_')
    .replace(/\.\.+/g, '.')
    .replace(/^\.+/, '')
    .trim();
  const safe = base.slice(0, 140);
  return safe || 'shared-file.bin';
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatSpeed(bps: number): string {
  if (!Number.isFinite(bps) || bps <= 0) return '';
  return `${formatFileSize(bps)}/s`;
}

function generateTransferId(): string {
  if (typeof window !== 'undefined' && window.crypto?.getRandomValues) {
    const bytes = new Uint8Array(8);
    window.crypto.getRandomValues(bytes);
    return (
      'tx-' +
      Array.from(bytes)
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('')
    );
  }
  return `tx-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function triggerSafeBlobDownload(chunks: Uint8Array[], fileName: string) {
  // Always use application/octet-stream to prevent inline script execution (HTML/SVG)
  const blob = new Blob(chunks as BlobPart[], { type: 'application/octet-stream' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = sanitizeFilename(fileName);
  a.rel = 'noopener noreferrer';
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  // Keep blob URL alive briefly so mobile browsers / WebViews finish saving
  setTimeout(() => {
    try {
      URL.revokeObjectURL(url);
    } catch {}
  }, 60_000);
}

export class P2pFileManager {
  private localFiles = new Map<string, File>();
  private sessions = new Map<string, ActiveSession>();
  private callbacks: P2pFileManagerCallbacks;

  constructor(callbacks: P2pFileManagerCallbacks) {
    this.callbacks = callbacks;
  }

  public updateCallbacks(callbacks: P2pFileManagerCallbacks) {
    this.callbacks = callbacks;
  }

  public registerLocalFile(fileId: string, file: File) {
    this.localFiles.set(fileId, file);
  }

  public unregisterLocalFile(fileId: string) {
    this.localFiles.delete(fileId);
    for (const [txId, sess] of this.sessions.entries()) {
      if (sess.fileId === fileId && sess.direction === 'send' && !sess.finished) {
        this.cancelTransfer(txId);
      }
    }
  }

  public getLocalFile(fileId: string): File | undefined {
    return this.localFiles.get(fileId);
  }

  public hasLocalFile(fileId: string): boolean {
    return this.localFiles.has(fileId);
  }

  // Receiver calls this when clicking "Download" on a remote peer's offered file
  public async requestDownload(
    fileId: string,
    fileName: string,
    fileSize: number,
    senderDeviceId: string
  ): Promise<string | null> {
    if (!isWebRtcSupported()) {
      this.callbacks.onNotify?.('Peer-to-peer transfers are unsupported in this browser', 'info');
      return null;
    }

    const safeName = sanitizeFilename(fileName);
    const transferId = generateTransferId();

    // Optional direct-to-disk streaming on Android APK (MediaStore Downloads, zero extra permissions)
    // or on Chromium desktop / Electron for huge files (>150 MB)
    const androidBridge = getAndroidFileBridge();
    let androidSaveToken: string | undefined = undefined;
    let writableStream: any = undefined;
    if (androidBridge) {
      try {
        const token = androidBridge.beginSave(safeName);
        if (token) {
          androidSaveToken = token;
        }
      } catch {
        androidSaveToken = undefined;
      }
    } else if (
      fileSize >= DISK_STREAM_THRESHOLD &&
      typeof (window as any).showSaveFilePicker === 'function'
    ) {
      try {
        const handle = await (window as any).showSaveFilePicker({
          suggestedName: safeName,
        });
        writableStream = await handle.createWritable();
      } catch (err: any) {
        if (err?.name === 'AbortError') return null; // user canceled save dialog
        writableStream = undefined;
      }
    }

    const pc = new RTCPeerConnection(RTC_CONFIG);
    const session: ActiveSession = {
      transferId,
      fileId,
      peerDeviceId: senderDeviceId,
      direction: 'receive',
      pc,
      dc: null,
      pendingIce: [],
      remoteDescSet: false,
      canceled: false,
      finished: false,
      timeoutId: null,
      writableStream,
      androidSaveToken,
    };
    this.sessions.set(transferId, session);

    const emit = (patch: Partial<FileTransferProgress>) => {
      this.callbacks.onProgress({
        transferId,
        fileId,
        direction: 'receive',
        status: 'connecting',
        transferredBytes: 0,
        totalBytes: fileSize,
        percent: 0,
        speedBps: 0,
        ...patch,
      });
    };

    emit({ status: 'connecting' });

    session.timeoutId = setTimeout(() => {
      if (!session.finished && !session.canceled && (!session.dc || session.dc.readyState !== 'open')) {
        this.failSession(session, 'Direct P2P blocked by firewall — try same Wi-Fi');
      }
    }, HANDSHAKE_TIMEOUT_MS);

    pc.onicecandidate = (e) => {
      if (e.candidate && !session.canceled && !session.finished) {
        this.callbacks.sendSignal(senderDeviceId, transferId, {
          kind: 'ice',
          candidate: e.candidate.toJSON(),
        });
      }
    };

    pc.onconnectionstatechange = () => {
      if (session.canceled || session.finished) return;
      if (pc.connectionState === 'failed') {
        this.failSession(session, 'Direct P2P blocked by firewall — try same Wi-Fi');
      } else if (pc.connectionState === 'disconnected') {
        // Give ICE 4s to recover transiently before failing
        setTimeout(() => {
          if (!session.canceled && !session.finished && pc.connectionState !== 'connected') {
            this.failSession(session, 'Peer disconnected');
          }
        }, 4000);
      }
    };

    pc.ondatachannel = (event) => {
      const dc = event.channel;
      dc.binaryType = 'arraybuffer';
      session.dc = dc;

      let expectedBytes = fileSize;
      let receivedBytes = 0;
      let isEncrypted = false;
      let aesKey: CryptoKey | null = null;
      let startTime = Date.now();
      let lastEmit = 0;
      const memoryChunks: Uint8Array[] = [];
      let chain = Promise.resolve();

      dc.onopen = () => {
        if (session.timeoutId) {
          clearTimeout(session.timeoutId);
          session.timeoutId = null;
        }
        startTime = Date.now();
        emit({ status: 'transferring' });
      };

      dc.onmessage = (msgEvt) => {
        if (session.canceled || session.finished) return;
        const payload = msgEvt.data;

        chain = chain.then(async () => {
          if (session.canceled || session.finished) return;

          if (typeof payload === 'string') {
            try {
              const ctrl = JSON.parse(payload);
              if (ctrl.kind === 'meta') {
                if (Number.isFinite(ctrl.totalBytes) && ctrl.totalBytes >= 0) {
                  expectedBytes = ctrl.totalBytes;
                }
                isEncrypted = Boolean(ctrl.encrypted);
                if (isEncrypted) {
                  const { key } = this.callbacks.getE2eeSecret();
                  const prepared = await prepareBinaryAesKey(key, ctrl.salt);
                  if (!prepared) {
                    this.failSession(session, 'Missing or wrong E2EE key');
                    return;
                  }
                  aesKey = prepared.key;
                }
                if (expectedBytes === 0) {
                  // Empty 0-byte file completes immediately on 'done'
                  return;
                }
              } else if (ctrl.kind === 'done') {
                if (receivedBytes !== expectedBytes) {
                  this.failSession(session, 'Incomplete transfer');
                  return;
                }
                session.finished = true;
                let savedToAndroidDownloads = false;
                if (session.androidSaveToken && androidBridge) {
                  const ok = androidBridge.finishSave(session.androidSaveToken);
                  session.androidSaveToken = undefined;
                  if (!ok) {
                    session.finished = false;
                    this.failSession(session, 'Could not finish saving file on device');
                    return;
                  }
                  savedToAndroidDownloads = true;
                } else if (session.writableStream) {
                  await session.writableStream.close();
                  session.writableStream = undefined;
                } else {
                  triggerSafeBlobDownload(memoryChunks, safeName);
                  memoryChunks.length = 0;
                }
                const elapsedSec = Math.max((Date.now() - startTime) / 1000, 0.05);
                emit({
                  status: 'done',
                  transferredBytes: expectedBytes,
                  totalBytes: expectedBytes,
                  percent: 100,
                  speedBps: Math.round(expectedBytes / elapsedSec),
                });
                this.callbacks.onNotify?.(
                  savedToAndroidDownloads
                    ? `Saved ${safeName} to Downloads/NoteJotter`
                    : `Saved ${safeName}`,
                  'success'
                );
                this.cleanupSession(transferId);
              }
            } catch {
              this.failSession(session, 'Invalid transfer header');
            }
            return;
          }

          let rawBuf: ArrayBuffer;
          if (payload instanceof ArrayBuffer) {
            rawBuf = payload;
          } else if (payload instanceof Blob) {
            rawBuf = await payload.arrayBuffer();
          } else {
            return;
          }

          let plainBytes: Uint8Array;
          if (isEncrypted) {
            if (!aesKey) {
              this.failSession(session, 'Missing E2EE key');
              return;
            }
            const dec = await decryptBinaryChunk(rawBuf, aesKey);
            if (!dec) {
              this.failSession(session, 'Decryption failed — check E2EE key');
              return;
            }
            plainBytes = dec;
          } else {
            plainBytes = new Uint8Array(rawBuf);
          }

          receivedBytes += plainBytes.byteLength;
          if (receivedBytes > expectedBytes + CHUNK_SIZE) {
            this.failSession(session, 'Unexpected file size mismatch');
            return;
          }

          if (session.androidSaveToken && androidBridge) {
            const wrote = androidBridge.writeChunk(
              session.androidSaveToken,
              bytesToBase64(plainBytes)
            );
            if (!wrote) {
              session.androidSaveToken = undefined;
              this.failSession(session, 'Could not write file to device storage');
              return;
            }
          } else if (session.writableStream) {
            await session.writableStream.write(plainBytes);
          } else {
            memoryChunks.push(plainBytes);
          }

          const now = Date.now();
          if (now - lastEmit >= 100 || receivedBytes >= expectedBytes) {
            lastEmit = now;
            const elapsedSec = Math.max((now - startTime) / 1000, 0.05);
            const percent =
              expectedBytes > 0
                ? Math.min(99, Math.round((receivedBytes / expectedBytes) * 100))
                : 100;
            emit({
              status: 'transferring',
              transferredBytes: receivedBytes,
              totalBytes: expectedBytes,
              percent,
              speedBps: Math.round(receivedBytes / elapsedSec),
            });
          }
        });
      };

      dc.onerror = () => {
        if (!session.canceled && !session.finished) {
          this.failSession(session, 'Data channel error');
        }
      };
    };

    // Tell the sender to initiate the WebRTC offer & DataChannel
    this.callbacks.sendRequest(senderDeviceId, fileId, transferId);
    return transferId;
  }

  // Sender handles an incoming file:request from a paired peer
  public async handleIncomingRequest(
    fileId: string,
    transferId: string,
    requesterDeviceId: string
  ) {
    const file = this.localFiles.get(fileId);
    if (!file) {
      this.callbacks.sendSignal(requesterDeviceId, transferId, {
        kind: 'unavailable',
        reason: 'File is no longer available on sender',
      });
      return;
    }

    if (!isWebRtcSupported()) {
      this.callbacks.sendSignal(requesterDeviceId, transferId, {
        kind: 'unavailable',
        reason: 'Sender browser does not support WebRTC',
      });
      return;
    }

    const pc = new RTCPeerConnection(RTC_CONFIG);
    const dc = pc.createDataChannel('notejotter-file', { ordered: true });
    dc.binaryType = 'arraybuffer';
    dc.bufferedAmountLowThreshold = LOW_BUFFERED_THRESHOLD;

    const session: ActiveSession = {
      transferId,
      fileId,
      peerDeviceId: requesterDeviceId,
      direction: 'send',
      pc,
      dc,
      pendingIce: [],
      remoteDescSet: false,
      canceled: false,
      finished: false,
      timeoutId: null,
    };
    this.sessions.set(transferId, session);

    const emit = (patch: Partial<FileTransferProgress>) => {
      this.callbacks.onProgress({
        transferId,
        fileId,
        direction: 'send',
        status: 'connecting',
        transferredBytes: 0,
        totalBytes: file.size,
        percent: 0,
        speedBps: 0,
        ...patch,
      });
    };

    emit({ status: 'connecting' });

    session.timeoutId = setTimeout(() => {
      if (!session.finished && !session.canceled && dc.readyState !== 'open') {
        this.failSession(session, 'Could not connect directly to peer');
      }
    }, HANDSHAKE_TIMEOUT_MS);

    pc.onicecandidate = (e) => {
      if (e.candidate && !session.canceled && !session.finished) {
        this.callbacks.sendSignal(requesterDeviceId, transferId, {
          kind: 'ice',
          candidate: e.candidate.toJSON(),
        });
      }
    };

    pc.onconnectionstatechange = () => {
      if (session.canceled || session.finished) return;
      if (pc.connectionState === 'failed') {
        this.failSession(session, 'Direct P2P connection failed');
      }
    };

    dc.onopen = async () => {
      if (session.timeoutId) {
        clearTimeout(session.timeoutId);
        session.timeoutId = null;
      }

      try {
        const { enabled, key } = this.callbacks.getE2eeSecret();
        let aesKey: CryptoKey | null = null;
        let salt: string | undefined;
        let encrypted = false;

        if (enabled && key.trim() && isWebCryptoAvailable()) {
          const prepared = await prepareBinaryAesKey(key);
          if (prepared) {
            aesKey = prepared.key;
            salt = prepared.salt;
            encrypted = true;
          }
        }

        dc.send(
          JSON.stringify({
            kind: 'meta',
            totalBytes: file.size,
            encrypted,
            salt,
          })
        );

        const startTime = Date.now();
        let lastEmit = 0;
        let offset = 0;

        while (offset < file.size) {
          if (session.canceled || dc.readyState !== 'open') return;

          if (dc.bufferedAmount > MAX_BUFFERED_AMOUNT) {
            await new Promise<void>((resolve) => {
              const onLow = () => {
                dc.removeEventListener('bufferedamountlow', onLow);
                dc.removeEventListener('close', onClose);
                resolve();
              };
              const onClose = () => {
                dc.removeEventListener('bufferedamountlow', onLow);
                dc.removeEventListener('close', onClose);
                resolve();
              };
              dc.addEventListener('bufferedamountlow', onLow);
              dc.addEventListener('close', onClose);
            });
          }

          if (session.canceled || dc.readyState !== 'open') return;

          const slice = file.slice(offset, Math.min(offset + CHUNK_SIZE, file.size));
          const plainBuf = await slice.arrayBuffer();
          const wireBuf = aesKey ? await encryptBinaryChunk(plainBuf, aesKey) : plainBuf;

          if (session.canceled || dc.readyState !== 'open') return;
          dc.send(wireBuf);

          offset += plainBuf.byteLength;
          const now = Date.now();
          if (now - lastEmit >= 100 || offset >= file.size) {
            lastEmit = now;
            const elapsedSec = Math.max((now - startTime) / 1000, 0.05);
            emit({
              status: 'transferring',
              transferredBytes: offset,
              totalBytes: file.size,
              percent: file.size > 0 ? Math.min(99, Math.round((offset / file.size) * 100)) : 100,
              speedBps: Math.round(offset / elapsedSec),
            });
          }
        }

        // Wait briefly for buffered bytes to flush before sending completion signal
        if (dc.bufferedAmount > LOW_BUFFERED_THRESHOLD && dc.readyState === 'open') {
          await new Promise<void>((resolve) => {
            const onLow = () => {
              dc.removeEventListener('bufferedamountlow', onLow);
              resolve();
            };
            dc.addEventListener('bufferedamountlow', onLow);
            setTimeout(resolve, 2500);
          });
        }

        if (session.canceled || dc.readyState !== 'open') return;
        dc.send(JSON.stringify({ kind: 'done' }));
        session.finished = true;

        const elapsedSec = Math.max((Date.now() - startTime) / 1000, 0.05);
        emit({
          status: 'done',
          transferredBytes: file.size,
          totalBytes: file.size,
          percent: 100,
          speedBps: Math.round(file.size / elapsedSec),
        });

        // Give receiver a moment to finish draining the 'done' packet before closing
        setTimeout(() => this.cleanupSession(transferId), 1500);
      } catch {
        if (!session.canceled && !session.finished) {
          this.failSession(session, 'Failed reading file');
        }
      }
    };

    try {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      this.callbacks.sendSignal(requesterDeviceId, transferId, {
        kind: 'offer',
        sdp: offer,
      });
    } catch {
      this.failSession(session, 'Could not start P2P offer');
    }
  }

  public async handleIncomingSignal(
    transferId: string,
    fromDeviceId: string,
    signal: RtcSignalPayload
  ) {
    const session = this.sessions.get(transferId);
    if (!session || session.peerDeviceId !== fromDeviceId) return;

    if (signal.kind === 'cancel') {
      session.canceled = true;
      this.callbacks.onProgress({
        transferId,
        fileId: session.fileId,
        direction: session.direction,
        status: 'canceled',
        transferredBytes: 0,
        totalBytes: 0,
        percent: 0,
        speedBps: 0,
      });
      this.cleanupSession(transferId);
      return;
    }

    if (signal.kind === 'unavailable') {
      this.failSession(session, signal.reason || 'File unavailable on sender');
      return;
    }

    try {
      if (signal.kind === 'offer' && session.direction === 'receive') {
        await session.pc.setRemoteDescription(new RTCSessionDescription(signal.sdp));
        session.remoteDescSet = true;
        await this.flushPendingIce(session);
        const answer = await session.pc.createAnswer();
        await session.pc.setLocalDescription(answer);
        this.callbacks.sendSignal(fromDeviceId, transferId, {
          kind: 'answer',
          sdp: answer,
        });
      } else if (signal.kind === 'answer' && session.direction === 'send') {
        await session.pc.setRemoteDescription(new RTCSessionDescription(signal.sdp));
        session.remoteDescSet = true;
        await this.flushPendingIce(session);
      } else if (signal.kind === 'ice') {
        if (session.remoteDescSet) {
          await session.pc.addIceCandidate(new RTCIceCandidate(signal.candidate));
        } else {
          session.pendingIce.push(signal.candidate);
        }
      }
    } catch {
      if (!session.canceled && !session.finished) {
        this.failSession(session, 'WebRTC signaling failed');
      }
    }
  }

  private async flushPendingIce(session: ActiveSession) {
    while (session.pendingIce.length > 0) {
      const candidate = session.pendingIce.shift();
      if (!candidate) continue;
      try {
        await session.pc.addIceCandidate(new RTCIceCandidate(candidate));
      } catch {}
    }
  }

  public cancelTransfer(transferId: string) {
    const session = this.sessions.get(transferId);
    if (!session) return;
    session.canceled = true;
    try {
      this.callbacks.sendSignal(session.peerDeviceId, transferId, { kind: 'cancel' });
    } catch {}
    this.callbacks.onProgress({
      transferId,
      fileId: session.fileId,
      direction: session.direction,
      status: 'canceled',
      transferredBytes: 0,
      totalBytes: 0,
      percent: 0,
      speedBps: 0,
    });
    this.cleanupSession(transferId);
  }

  private failSession(session: ActiveSession, reason: string) {
    if (session.finished || session.canceled) return;
    session.finished = true;
    this.callbacks.onProgress({
      transferId: session.transferId,
      fileId: session.fileId,
      direction: session.direction,
      status: 'error',
      transferredBytes: 0,
      totalBytes: 0,
      percent: 0,
      speedBps: 0,
      error: reason,
    });
    this.cleanupSession(session.transferId);
  }

  private cleanupSession(transferId: string) {
    const session = this.sessions.get(transferId);
    if (!session) return;
    this.sessions.delete(transferId);
    if (session.timeoutId) {
      clearTimeout(session.timeoutId);
      session.timeoutId = null;
    }
    if (session.androidSaveToken) {
      const bridge = getAndroidFileBridge();
      try {
        bridge?.abortSave(session.androidSaveToken);
      } catch {}
      session.androidSaveToken = undefined;
    }
    if (session.writableStream) {
      try {
        session.writableStream.abort();
      } catch {}
      session.writableStream = undefined;
    }
    if (session.dc) {
      try {
        session.dc.onopen = null;
        session.dc.onmessage = null;
        session.dc.onerror = null;
        session.dc.close();
      } catch {}
    }
    try {
      session.pc.onicecandidate = null;
      session.pc.onconnectionstatechange = null;
      session.pc.ondatachannel = null;
      session.pc.close();
    } catch {}
  }

  public destroyAllTransfers() {
    for (const txId of Array.from(this.sessions.keys())) {
      this.cleanupSession(txId);
    }
  }

  public clearAll() {
    this.destroyAllTransfers();
    this.localFiles.clear();
  }
}
