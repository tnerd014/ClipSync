export type StickyColor = 'yellow' | 'mint' | 'lavender' | 'blue' | 'peach' | 'dark';

export interface ClipItem {
  id: string;
  content: string;
  timestamp: number;
  device: string;
  deviceType: 'desktop' | 'mobile' | 'tablet';
  category?: 'note' | 'code' | 'url' | 'number';
  fileIds?: string[];
  noteId?: string;
}

export interface NoteState {
  id: string;
  content: string;
  color: StickyColor;
  fontSize: 'sm' | 'base' | 'lg';
  updatedAt: number;
  updatedBy: string;
  rev?: number;
  fileIds?: string[];
}

export interface ConnectedDevice {
  deviceId: string;
  deviceName: string;
  deviceType: 'desktop' | 'mobile' | 'tablet';
  isTyping?: boolean;
}

export interface ColorScheme {
  id: StickyColor;
  name: string;
  bgLight: string;
  bgDark: string;
  textLight: string;
  textDark: string;
  borderLight: string;
  borderDark: string;
  headerLight: string;
  headerDark: string;
  accent: string;
}

export interface SharedFileOffer {
  id: string;
  name: string;
  size: number;
  mime: string;
  senderDeviceId: string;
  senderDeviceName: string;
  createdAt: number;
  encrypted: boolean;
  isLocal?: boolean;
  noteId?: string;
  isOffline?: boolean;
  localSourceId?: string;
  localSourceKind?: 'electron' | 'android' | 'memory';
}

export interface FileTransferProgress {
  transferId: string;
  fileId: string;
  direction: 'send' | 'receive';
  status: 'connecting' | 'transferring' | 'done' | 'error' | 'canceled';
  transferredBytes: number;
  totalBytes: number;
  percent: number;
  speedBps: number;
  error?: string;
}

export type ConnectionPhase =
  | 'idle'
  | 'needs-pairing'
  | 'connecting'
  | 'waiting-for-peer'
  | 'connected'
  | 'auth-error'
  | 'blocked-cleartext'
  | 'error';

export interface ConnectionFeedback {
  phase: ConnectionPhase;
  label: string;
  detail?: string;
  targetHost?: string;
  room?: string;
  isSecure?: boolean;
  peerCount?: number;
  updatedAt: number;
}

export interface SavedFileRecord {
  fileId: string;
  name: string;
  mime: string;
  size: number;
  savedAt: number;
  locationLabel: string;
  androidUri?: string;
  electronSavedId?: string;
  objectUrl?: string;
}

export interface SaveLocationInfo {
  mode: 'default' | 'subfolder' | 'custom' | 'browser';
  label: string;
  fullPath?: string;
  isCustom: boolean;
  canChange: boolean;
  presets?: Array<{ id: 'downloads' | 'downloads_notejotter'; label: string }>;
}
